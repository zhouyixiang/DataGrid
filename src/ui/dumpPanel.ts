import * as path from 'node:path';
import * as vscode from 'vscode';
import type { MysqldumpOptions, MysqlImportOptions } from '../../shared/models.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import {
  buildMysqldumpArgs,
  buildMysqlImportArgs,
  detectBinary,
  detectDumpFlavor,
  formatCommandPreview,
  runMysqldump,
  runMysqlImport,
} from '../core/nativeTools.js';
import { WebviewRpcHost } from '../core/webviewRpc.js';
import { buildWebviewHtml } from './webviewHtml.js';

export interface DumpPanelOptions {
  mode: 'export' | 'import';
  connectionId: string;
  database: string;
  preselectedTables?: string[];
}

export class DumpPanel {
  private readonly panel: vscode.WebviewPanel;
  private readonly rpc: WebviewRpcHost;
  private abortController: AbortController | undefined;

  private constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly connectionManager: ConnectionManager,
    private readonly opts: DumpPanelOptions
  ) {
    const title =
      opts.mode === 'export'
        ? `mysqldump Export — ${opts.database}`
        : `mysql Import — ${opts.database}`;

    this.panel = vscode.window.createWebviewPanel(
      'datagrid.dump',
      title,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
      }
    );

    this.rpc = new WebviewRpcHost(this.panel.webview);
    this.registerHandlers();
    this.panel.webview.html = buildWebviewHtml(this.panel.webview, this.extensionUri, {
      entryScript: 'dump.js',
      title,
    });

    this.panel.onDidDispose(() => {
      this.abortController?.abort();
      this.rpc.dispose();
    });
  }

  static open(
    extensionUri: vscode.Uri,
    connectionManager: ConnectionManager,
    opts: DumpPanelOptions
  ): DumpPanel {
    return new DumpPanel(extensionUri, connectionManager, opts);
  }

  private async getBinary(kind: 'export' | 'import'): Promise<string | null> {
    const cfg = vscode.workspace.getConfiguration('datagrid.mysql');
    if (kind === 'export') {
      return detectBinary(cfg.get<string>('mysqldumpPath', ''), 'mysqldump');
    }
    return detectBinary(cfg.get<string>('mysqlClientPath', ''), 'mysql');
  }

  private registerHandlers(): void {
    this.rpc.handle('dump/getInitialState', async () => {
      const conn = this.connectionManager.getConnection(this.opts.connectionId);
      const binary = await this.getBinary(this.opts.mode);
      let tables: string[] = [];
      if (this.opts.mode === 'export') {
        const session = await this.connectionManager.connect(this.opts.connectionId);
        tables = (await session.listTables(this.opts.database)).map((t) => t.name);
      }
      return {
        mode: this.opts.mode,
        connectionName: conn?.name ?? 'Unknown',
        sshEnabled: Boolean(conn?.ssh.enabled),
        database: this.opts.database,
        binaryPath: binary,
        availableTables: tables,
        preselectedTables: this.opts.preselectedTables ?? [],
      };
    });

    this.rpc.handle<{ exportOptions: MysqldumpOptions }, { preview: string }>(
      'dump/previewExport',
      async ({ exportOptions }) => {
        const conn = this.connectionManager.getConnection(this.opts.connectionId);
        if (!conn) return { preview: '' };
        const detected = await this.getBinary('export');
        const binary = detected ?? 'mysqldump';
        const flavor = detected ? await detectDumpFlavor(detected) : 'mysql';
        const endpoint =
          this.connectionManager.getTunnelEndpoint(this.opts.connectionId) ?? {
            host: conn.host,
            port: conn.port,
          };
        const args = buildMysqldumpArgs(conn, endpoint, exportOptions, flavor);
        return { preview: formatCommandPreview(binary, args) };
      }
    );

    this.rpc.handle<{ importOptions: MysqlImportOptions }, { preview: string }>(
      'dump/previewImport',
      async ({ importOptions }) => {
        const conn = this.connectionManager.getConnection(this.opts.connectionId);
        if (!conn) return { preview: '' };
        const detected = await this.getBinary('import');
        const binary = detected ?? 'mysql';
        const flavor = detected ? await detectDumpFlavor(detected) : 'mysql';
        const endpoint =
          this.connectionManager.getTunnelEndpoint(this.opts.connectionId) ?? {
            host: conn.host,
            port: conn.port,
          };
        const args = buildMysqlImportArgs(conn, endpoint, importOptions, flavor);
        return { preview: formatCommandPreview(binary, args) };
      }
    );

    this.rpc.handle<{ gzip: boolean }, { path: string | null }>(
      'dump/pickExportFile',
      async ({ gzip }) => {
        const ext = gzip ? 'sql.gz' : 'sql';
        const target = await vscode.window.showSaveDialog({
          title: 'Save SQL Dump',
          defaultUri: vscode.Uri.file(`${this.opts.database}.${ext}`),
          filters: gzip
            ? { 'Gzipped SQL Dump': ['gz'] }
            : { 'SQL Dump': ['sql'], 'All Files': ['*'] },
        });
        return { path: target?.fsPath ?? null };
      }
    );

    this.rpc.handle<undefined, { path: string | null }>('dump/pickImportFile', async () => {
      const target = await vscode.window.showOpenDialog({
        title: 'Select SQL Dump File to Import',
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: { 'SQL Dump': ['sql', 'gz'], 'All Files': ['*'] },
      });
      return { path: target?.[0]?.fsPath ?? null };
    });

    this.rpc.handle<
      { exportOptions: MysqldumpOptions; outputPath: string },
      { outputPath: string; bytesWritten: number }
    >(
      'dump/runExport',
      async ({ exportOptions, outputPath }) => {
        const binary = await this.getBinary('export');
        if (!binary) {
          throw new Error(
            'mysqldump binary not found. Install MySQL client tools or set datagrid.mysql.mysqldumpPath.'
          );
        }
        const flavor = await detectDumpFlavor(binary);
        this.abortController = new AbortController();
        try {
          return await this.connectionManager.withResolvedEndpoint(
            this.opts.connectionId,
            async (endpoint, config, secrets) => {
              const args = buildMysqldumpArgs(config, endpoint, exportOptions, flavor);
              const res = await runMysqldump(
                binary,
                args,
                secrets.password ?? '',
                outputPath,
                exportOptions.gzip,
                (line) => this.rpc.notify('dump/log', line),
                this.abortController?.signal
              );
              void vscode.window.showInformationMessage(
                `DataGrid: Exported dump to ${path.basename(res.outputPath)}.`
              );
              return res;
            }
          );
        } finally {
          this.abortController = undefined;
        }
      }
    );

    this.rpc.handle<
      { importOptions: MysqlImportOptions; inputPath: string },
      { bytesRead: number; totalBytes: number }
    >(
      'dump/runImport',
      async ({ importOptions, inputPath }) => {
        const binary = await this.getBinary('import');
        if (!binary) {
          throw new Error(
            'mysql CLI binary not found. Install MySQL client tools or set datagrid.mysql.mysqlClientPath.'
          );
        }
        const conn = this.connectionManager.getConnection(this.opts.connectionId);
        if (conn?.readOnly) {
          throw new Error('Target connection is Read-Only. Import is blocked.');
        }
        const flavor = await detectDumpFlavor(binary);
        this.abortController = new AbortController();
        try {
          return await this.connectionManager.withResolvedEndpoint(
            this.opts.connectionId,
            async (endpoint, config, secrets) => {
              const args = buildMysqlImportArgs(config, endpoint, importOptions, flavor);
              const res = await runMysqlImport(
                binary,
                args,
                secrets.password ?? '',
                inputPath,
                (bytesRead, totalBytes) =>
                  this.rpc.notify('dump/progress', { bytesRead, totalBytes }),
                (line) => this.rpc.notify('dump/log', line),
                this.abortController?.signal
              );
              void vscode.window.showInformationMessage(
                `DataGrid: Imported ${path.basename(inputPath)} into ${importOptions.database}.`
              );
              return res;
            }
          );
        } finally {
          this.abortController = undefined;
        }
      }
    );

    this.rpc.handle('dump/cancel', () => {
      this.abortController?.abort();
    });

    this.rpc.handle('dump/close', () => {
      this.panel.dispose();
    });
  }
}
