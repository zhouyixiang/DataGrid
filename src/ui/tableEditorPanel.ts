import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { CellValue, ChangesetPreview, GridChangeset, TableDetails } from '../../shared/models.js';
import type {
  ExportFileResult,
  ResultsCopyRequest,
  TableExportRequest,
  TableInitialData,
  TableLoadPageRequest,
} from '../../shared/protocol.js';
import { commitChangeset, previewChangeset } from '../core/changesetEngine.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import { exportStreamToFile, exportToFile, formatRowsToString } from '../core/dataExporter.js';
import type { ExecutionEngine } from '../core/executionEngine.js';
import { WebviewRpcHost } from '../core/webviewRpc.js';
import type { DriverRegistry } from '../drivers/registry.js';
import { defaultExtensionForFormat, exportFileFilters } from './resultsView.js';

function createNonce(): string {
  return randomBytes(16).toString('base64');
}

export class TableEditorPanel {
  private static readonly panels = new Map<string, TableEditorPanel>();

  private readonly panel: vscode.WebviewPanel;
  private readonly rpc: WebviewRpcHost;
  private details: TableDetails | undefined;
  private ddl = '';

  private constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly connectionManager: ConnectionManager,
    private readonly registry: DriverRegistry,
    private readonly connectionId: string,
    private readonly database: string,
    private readonly table: string,
    private readonly panelKey: string,
    private readonly executionEngine?: ExecutionEngine
  ) {
    this.panel = vscode.window.createWebviewPanel(
      'datagrid.tableEditor',
      `${table} (${database})`,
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
      TableEditorPanel.panels.delete(this.panelKey);
      this.rpc.dispose();
    });
  }

  static open(
    extensionUri: vscode.Uri,
    connectionManager: ConnectionManager,
    registry: DriverRegistry,
    connectionId: string,
    database: string,
    table: string,
    executionEngine?: ExecutionEngine
  ): TableEditorPanel {
    const key = `${connectionId}::${database}::${table}`;
    const existing = TableEditorPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Active);
      return existing;
    }
    const created = new TableEditorPanel(
      extensionUri,
      connectionManager,
      registry,
      connectionId,
      database,
      table,
      key,
      executionEngine
    );
    TableEditorPanel.panels.set(key, created);
    return created;
  }

  private getDriver() {
    const conn = this.connectionManager.getConnection(this.connectionId);
    if (!conn) {
      throw new Error('Connection no longer exists.');
    }
    return { conn, driver: this.registry.get(conn.driver) };
  }

  private async ensureDetails(): Promise<TableDetails> {
    if (!this.details) {
      const session = await this.connectionManager.connect(this.connectionId);
      this.details = await session.getTableDetails(this.database, this.table);
    }
    return this.details;
  }

  private registerHandlers(): void {
    this.rpc.handle<undefined, TableInitialData>('table/getInitialData', async () => {
      const { conn, driver } = this.getDriver();
      const session = await this.connectionManager.connect(this.connectionId);
      const pageSize =
        vscode.workspace.getConfiguration('datagrid').get<number>('defaultPageSize', 500) || 500;

      const [details, ddl] = await Promise.all([
        session.getTableDetails(this.database, this.table),
        session.getObjectDDL({ type: 'table', database: this.database, name: this.table }),
      ]);
      this.details = details;
      this.ddl = ddl;

      const q = driver.dialect.buildSelectQuery({
        database: this.database,
        table: this.table,
        limit: pageSize,
        offset: 0,
      });
      const page = await session.execute(q.sql, q.params);

      return {
        connectionId: conn.id,
        connectionName: conn.name,
        readOnly: conn.readOnly,
        details,
        ddl,
        pageSize,
        page,
        pageIndex: 0,
        where: '',
        orderBy: '',
      };
    });

    this.rpc.handle<TableLoadPageRequest, { page: unknown }>(
      'table/loadPage',
      async (params) => {
        const { driver } = this.getDriver();
        const session = await this.connectionManager.connect(this.connectionId);
        const q = driver.dialect.buildSelectQuery({
          database: this.database,
          table: this.table,
          where: params.where,
          orderBy: params.orderBy,
          limit: params.limit,
          offset: params.offset,
        });
        const page = await session.execute(q.sql, q.params);
        return { page };
      }
    );

    this.rpc.handle<undefined, { details: TableDetails; ddl: string }>(
      'table/refreshStructure',
      async () => {
        const session = await this.connectionManager.connect(this.connectionId);
        const [details, ddl] = await Promise.all([
          session.getTableDetails(this.database, this.table),
          session.getObjectDDL({ type: 'table', database: this.database, name: this.table }),
        ]);
        this.details = details;
        this.ddl = ddl;
        return { details, ddl };
      }
    );

    this.rpc.handle<{ changeset: GridChangeset }, ChangesetPreview>(
      'table/previewChanges',
      async ({ changeset }) => {
        const { driver } = this.getDriver();
        const details = await this.ensureDetails();
        return previewChangeset(driver, details, changeset);
      }
    );

    this.rpc.handle<
      { changeset: GridChangeset },
      { ok: boolean; executedStatements: number; affectedRows: number }
    >('table/submitChanges', async ({ changeset }) => {
      const { conn, driver } = this.getDriver();
      const session = await this.connectionManager.connect(this.connectionId);
      const details = await this.ensureDetails();
      const res = await commitChangeset(
        driver,
        session,
        details,
        changeset,
        conn.readOnly,
        (event) => {
          this.executionEngine?.recordLog({
            connectionId: conn.id,
            connectionName: conn.name,
            database: this.database,
            sql: event.previewSql,
            startedAt: event.startedAt,
            durationMs: event.durationMs,
            affectedRows: event.affectedRows,
            status: event.status,
            error: event.error,
          });
        }
      );
      return { ok: true, ...res };
    });

    this.rpc.handle<ResultsCopyRequest, { ok: boolean; bytes: number }>(
      'table/copyFormatted',
      async (params) => {
        const { driver } = this.getDriver();
        const text = formatRowsToString(params.columns, params.rows, params.options, driver.dialect);
        await vscode.env.clipboard.writeText(text);
        return { ok: true, bytes: Buffer.byteLength(text, 'utf8') };
      }
    );

    this.rpc.handle<TableExportRequest, ExportFileResult>(
      'table/exportToFile',
      async (params) => {
        const { driver } = this.getDriver();
        const ext = defaultExtensionForFormat(params.options.format);
        const target = await vscode.window.showSaveDialog({
          title: `Export ${this.database}.${this.table}`,
          defaultUri: vscode.Uri.file(`${this.table}.${ext}`),
          filters: exportFileFilters(params.options.format),
        });
        if (!target) {
          return { ok: false, cancelled: true };
        }

        try {
          if (params.scope === 'all') {
            const session = await this.connectionManager.connect(this.connectionId);
            const whereSql = params.where.trim() ? ` WHERE ${params.where.trim()}` : '';
            const orderSql = params.orderBy.trim() ? ` ORDER BY ${params.orderBy.trim()}` : '';
            const fullSql = `SELECT * FROM ${driver.dialect.quoteIdentifier(this.database)}.${driver.dialect.quoteIdentifier(this.table)}${whereSql}${orderSql}`;

            const queue: CellValue[][][] = [];
            let done = false;
            let streamErr: Error | undefined;
            let notify: (() => void) | undefined;

            const push = (batch: CellValue[][]) => {
              queue.push(batch);
              notify?.();
              notify = undefined;
            };

            const streamPromise = session
              .streamQuery(fullSql, [], 500, async (batch) => {
                push(batch);
              })
              .then(
                () => {
                  done = true;
                  notify?.();
                },
                (err) => {
                  streamErr = err instanceof Error ? err : new Error(String(err));
                  done = true;
                  notify?.();
                }
              );

            async function* batchGenerator(): AsyncGenerator<CellValue[][]> {
              while (true) {
                while (queue.length > 0) {
                  yield queue.shift()!;
                }
                if (streamErr) throw streamErr;
                if (done) return;
                await new Promise<void>((resolve) => {
                  notify = resolve;
                });
              }
            }

            const res = await exportStreamToFile(
              target.fsPath,
              params.columns,
              batchGenerator(),
              params.options,
              driver.dialect
            );
            await streamPromise;
            void vscode.window.showInformationMessage(
              `DataGrid: Exported ${res.rowCount} rows to ${path.basename(target.fsPath)}.`
            );
            return { ok: true, filePath: target.fsPath, rowCount: res.rowCount };
          }

          const res = await exportToFile(
            target.fsPath,
            params.columns,
            params.rows,
            params.options,
            driver.dialect
          );
          void vscode.window.showInformationMessage(
            `DataGrid: Exported ${res.rowCount} rows to ${path.basename(target.fsPath)}.`
          );
          return { ok: true, filePath: target.fsPath, rowCount: res.rowCount };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          void vscode.window.showErrorMessage(`DataGrid: Export failed — ${msg}`);
          return { ok: false, error: msg };
        }
      }
    );

    this.rpc.handle<{ database: string; table: string }, void>(
      'table/openForeignKeyTarget',
      ({ database, table }) => {
        TableEditorPanel.open(
          this.extensionUri,
          this.connectionManager,
          this.registry,
          this.connectionId,
          database,
          table,
          this.executionEngine
        );
      }
    );

    this.rpc.handle<undefined, void>('table/openDdlInConsole', async () => {
      const doc = await vscode.workspace.openTextDocument({
        language: 'sql',
        content: `-- DDL for ${this.database}.${this.table}\n${this.ddl};\n`,
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    });

    this.rpc.handle<undefined, void>('table/copyDdl', async () => {
      await vscode.env.clipboard.writeText(`${this.ddl};`);
      void vscode.window.showInformationMessage(
        `DataGrid: Copied DDL for ${this.database}.${this.table}.`
      );
    });

    this.rpc.handle<undefined, void>('table/openDesigner', async () => {
      await vscode.commands.executeCommand('datagrid.modifyTable', {
        kind: 'table',
        connectionId: this.connectionId,
        table: { database: this.database, name: this.table },
      });
    });
  }

  private resolveStylesheetUri(webview: vscode.Webview): vscode.Uri | undefined {
    const webviewDir = path.join(this.extensionUri.fsPath, 'dist', 'webview');
    if (!existsSync(webviewDir)) {
      return undefined;
    }
    const files = readdirSync(webviewDir);
    const cssFile = files.find((f) => f === 'style.css') ?? files.find((f) => f.endsWith('.css'));
    if (!cssFile) {
      return undefined;
    }
    return webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', cssFile));
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = createNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'tableEditor.js')
    );
    const styleUri = this.resolveStylesheetUri(webview);
    const styleTag = styleUri ? `<link rel="stylesheet" href="${styleUri.toString()}" />` : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource}; img-src ${webview.cspSource} data:;" />
  <title>${this.database}.${this.table}</title>
  ${styleTag}
</head>
<body class="dg-fullpage">
  <div id="app"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}
