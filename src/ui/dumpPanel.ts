import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { MysqldumpOptions, MysqlImportOptions } from '../../shared/models.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import {
  buildMysqldumpArgs,
  buildMysqlImportArgs,
  detectBinary,
  formatCommandPreview,
  runMysqldump,
  runMysqlImport,
} from '../core/nativeTools.js';
import { WebviewRpcHost } from '../core/webviewRpc.js';

function createNonce(): string {
  return randomBytes(16).toString('base64');
}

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
    this.panel.webview.html = this.buildHtml(this.panel.webview);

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
        const binary = (await this.getBinary('export')) ?? 'mysqldump';
        const endpoint =
          this.connectionManager.getTunnelEndpoint(this.opts.connectionId) ?? {
            host: conn.host,
            port: conn.port,
          };
        const args = buildMysqldumpArgs(conn, endpoint, exportOptions);
        return { preview: formatCommandPreview(binary, args) };
      }
    );

    this.rpc.handle<{ importOptions: MysqlImportOptions }, { preview: string }>(
      'dump/previewImport',
      async ({ importOptions }) => {
        const conn = this.connectionManager.getConnection(this.opts.connectionId);
        if (!conn) return { preview: '' };
        const binary = (await this.getBinary('import')) ?? 'mysql';
        const endpoint =
          this.connectionManager.getTunnelEndpoint(this.opts.connectionId) ?? {
            host: conn.host,
            port: conn.port,
          };
        const args = buildMysqlImportArgs(conn, endpoint, importOptions);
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
        this.abortController = new AbortController();
        try {
          return await this.connectionManager.withResolvedEndpoint(
            this.opts.connectionId,
            async (endpoint, config, secrets) => {
              const args = buildMysqldumpArgs(config, endpoint, exportOptions);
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
        this.abortController = new AbortController();
        try {
          return await this.connectionManager.withResolvedEndpoint(
            this.opts.connectionId,
            async (endpoint, config, secrets) => {
              const args = buildMysqlImportArgs(config, endpoint, importOptions);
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

  private resolveStylesheetUri(webview: vscode.Webview): vscode.Uri | undefined {
    const webviewDir = path.join(this.extensionUri.fsPath, 'dist', 'webview');
    if (!existsSync(webviewDir)) return undefined;
    const files = readdirSync(webviewDir);
    const cssFile = files.find((f) => f === 'style.css') ?? files.find((f) => f.endsWith('.css'));
    return cssFile
      ? webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', cssFile))
      : undefined;
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = createNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'dump.js')
    );
    const styleUri = this.resolveStylesheetUri(webview);
    const styleTag = styleUri ? `<link rel="stylesheet" href="${styleUri.toString()}" />` : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource}; img-src ${webview.cspSource} data:;" />
  <title>DataGrid Dump / Import</title>
  ${styleTag}
</head>
<body>
  <div id="app"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}
