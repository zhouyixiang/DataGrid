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
import { buildWebviewHtml } from './webviewHtml.js';

const MAX_BUFFERED_EXPORT_BATCHES = 4;

export interface TableEditorInitialFilter {
  where?: string;
  orderBy?: string;
}

export class TableEditorPanel {
  private static readonly panels = new Map<string, TableEditorPanel>();

  private readonly panel: vscode.WebviewPanel;
  private readonly rpc: WebviewRpcHost;
  private details: TableDetails | undefined;
  private ddl = '';
  private table: string;
  private panelKey: string;
  private initialFilter: TableEditorInitialFilter | undefined;

  private constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly connectionManager: ConnectionManager,
    private readonly registry: DriverRegistry,
    private readonly connectionId: string,
    private readonly database: string,
    table: string,
    panelKey: string,
    private readonly executionEngine?: ExecutionEngine,
    initialFilter?: TableEditorInitialFilter
  ) {
    this.table = table;
    this.panelKey = panelKey;
    this.initialFilter = initialFilter;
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
    this.panel.webview.html = buildWebviewHtml(this.panel.webview, this.extensionUri, {
      entryScript: 'tableEditor.js',
      title: `${this.database}.${this.table}`,
      bodyClass: 'dg-fullpage',
    });

    this.panel.onDidDispose(() => {
      TableEditorPanel.panels.delete(this.panelKey);
      this.rpc.dispose();
    });
  }

  static notifyStructureChanged(
    connectionId: string,
    database: string,
    newTable: string,
    oldTable?: string
  ): void {
    const lookupKey = `${connectionId}::${database}::${oldTable ?? newTable}`;
    const panel = TableEditorPanel.panels.get(lookupKey);
    if (!panel) {
      return;
    }
    if (oldTable && oldTable !== newTable) {
      TableEditorPanel.panels.delete(lookupKey);
      panel.table = newTable;
      panel.panelKey = `${connectionId}::${database}::${newTable}`;
      panel.panel.title = `${newTable} (${database})`;
      TableEditorPanel.panels.set(panel.panelKey, panel);
    }
    void panel.refreshAndNotifyStructure();
  }

  private async refreshAndNotifyStructure(): Promise<void> {
    try {
      const session = await this.connectionManager.connect(this.connectionId);
      const [details, ddl] = await Promise.all([
        session.getTableDetails(this.database, this.table),
        session.getObjectDDL({ type: 'table', database: this.database, name: this.table }),
      ]);
      this.details = details;
      this.ddl = ddl;
      void this.rpc.notify('table/structureChanged', { details, ddl });
    } catch {
      // Table may have been dropped or connection lost; user can manually refresh
    }
  }

  static open(
    extensionUri: vscode.Uri,
    connectionManager: ConnectionManager,
    registry: DriverRegistry,
    connectionId: string,
    database: string,
    table: string,
    executionEngine?: ExecutionEngine,
    initialFilter?: TableEditorInitialFilter
  ): TableEditorPanel {
    const key = `${connectionId}::${database}::${table}`;
    const existing = TableEditorPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Active);
      if (initialFilter) {
        void existing.rpc.notify('table/applyFilter', initialFilter);
      }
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
      executionEngine,
      initialFilter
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

      const where = this.initialFilter?.where ?? '';
      const orderBy = this.initialFilter?.orderBy ?? '';
      this.initialFilter = undefined;

      const q = driver.dialect.buildSelectQuery({
        database: this.database,
        table: this.table,
        where,
        orderBy,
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
        where,
        orderBy,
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

    this.rpc.handle<{ text: string }, { ok: boolean }>(
      'table/copyText',
      async ({ text }) => {
        await vscode.env.clipboard.writeText(text);
        return { ok: true };
      }
    );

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
            const abortController = new AbortController();
            const res = await vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `Exporting ${this.database}.${this.table}...`,
                cancellable: true,
              },
              async (_progress, token) => {
                const cancelSub = token.onCancellationRequested(() => abortController.abort());
                try {
                  const session = await this.connectionManager.connect(this.connectionId);
                  const whereSql = params.where.trim() ? ` WHERE ${params.where.trim()}` : '';
                  const orderSql = params.orderBy.trim() ? ` ORDER BY ${params.orderBy.trim()}` : '';
                  const fullSql = `SELECT * FROM ${driver.dialect.quoteIdentifier(this.database)}.${driver.dialect.quoteIdentifier(this.table)}${whereSql}${orderSql}`;

                  const queue: CellValue[][][] = [];
                  let done = false;
                  let closedByConsumer = false;
                  let streamErr: Error | undefined;
                  let notifyConsumer: (() => void) | undefined;
                  let notifyProducer: (() => void) | undefined;

                  const wakeConsumer = () => {
                    const fn = notifyConsumer;
                    notifyConsumer = undefined;
                    fn?.();
                  };
                  const wakeProducer = () => {
                    const fn = notifyProducer;
                    notifyProducer = undefined;
                    fn?.();
                  };

                  const push = async (batch: CellValue[][]): Promise<void> => {
                    while (queue.length >= MAX_BUFFERED_EXPORT_BATCHES && !closedByConsumer && !abortController.signal.aborted) {
                      await new Promise<void>((resolve) => {
                        notifyProducer = resolve;
                      });
                    }
                    if (closedByConsumer || abortController.signal.aborted) {
                      return;
                    }
                    queue.push(batch);
                    wakeConsumer();
                  };

                  const streamPromise = session
                    .streamQuery(
                      fullSql,
                      [],
                      500,
                      push,
                      abortController.signal,
                      { binaryPreviewBytes: Infinity }
                    )
                    .then(
                      () => {
                        done = true;
                        wakeConsumer();
                      },
                      (err) => {
                        streamErr = err instanceof Error ? err : new Error(String(err));
                        done = true;
                        wakeConsumer();
                      }
                    );

                  async function* batchGenerator(): AsyncGenerator<CellValue[][]> {
                    try {
                      while (true) {
                        while (queue.length > 0) {
                          const next = queue.shift()!;
                          wakeProducer();
                          yield next;
                        }
                        if (streamErr) throw streamErr;
                        if (done) return;
                        await new Promise<void>((resolve) => {
                          notifyConsumer = resolve;
                        });
                      }
                    } finally {
                      closedByConsumer = true;
                      wakeProducer();
                      if (!done) {
                        abortController.abort();
                      }
                    }
                  }

                  const exportRes = await exportStreamToFile(
                    target.fsPath,
                    params.columns,
                    batchGenerator(),
                    params.options,
                    driver.dialect
                  );
                  await streamPromise;
                  if (streamErr) {
                    throw streamErr;
                  }
                  return exportRes;
                } finally {
                  cancelSub.dispose();
                }
              }
            );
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

    this.rpc.handle<{ where: string }, { totalRowCount: number }>(
      'table/countRows',
      async ({ where }) => {
        const { conn, driver } = this.getDriver();
        const session = await this.connectionManager.connect(this.connectionId);
        const whereSql = where.trim() ? ` WHERE ${where.trim()}` : '';
        const sql = `SELECT COUNT(*) AS total FROM ${driver.dialect.quoteIdentifier(this.database)}.${driver.dialect.quoteIdentifier(this.table)}${whereSql}`;
        const startedAt = new Date().toISOString();
        const start = performance.now();
        try {
          const res = await session.execute(sql);
          const cell = res.rows[0]?.[0];
          const total =
            cell && cell.kind !== 'null' && cell.kind !== 'binary'
              ? Number.parseInt(cell.value, 10)
              : 0;
          const totalRowCount = Number.isFinite(total) ? total : 0;
          this.executionEngine?.recordLog({
            connectionId: conn.id,
            connectionName: conn.name,
            database: this.database,
            sql,
            startedAt,
            durationMs: res.durationMs ?? Math.round((performance.now() - start) * 100) / 100,
            rowCount: 1,
            status: 'ok',
          });
          return { totalRowCount };
        } catch (err) {
          this.executionEngine?.recordLog({
            connectionId: conn.id,
            connectionName: conn.name,
            database: this.database,
            sql,
            startedAt,
            durationMs: Math.round((performance.now() - start) * 100) / 100,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      }
    );

    this.rpc.handle<
      { database: string; table: string; column: string; value: CellValue },
      void
    >('table/openForeignKeyRow', ({ database, table, column, value }) => {
      const { driver } = this.getDriver();
      const where = `${driver.dialect.quoteIdentifier(column)} = ${driver.dialect.formatLiteral(value)}`;
      TableEditorPanel.open(
        this.extensionUri,
        this.connectionManager,
        this.registry,
        this.connectionId,
        database,
        table,
        this.executionEngine,
        { where }
      );
    });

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
}
