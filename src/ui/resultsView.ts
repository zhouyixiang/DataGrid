import * as path from 'node:path';
import * as vscode from 'vscode';
import type {
  ExportFileResult,
  ResultsCopyRequest,
  ResultsExportRequest,
  ResultsStatePayload,
} from '../../shared/protocol.js';
import { commitChangeset, previewChangeset } from '../core/changesetEngine.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import { exportToFile, formatRowsToString } from '../core/dataExporter.js';
import type { ExecutionEngine } from '../core/executionEngine.js';
import { WebviewRpcHost } from '../core/webviewRpc.js';
import type { DriverRegistry } from '../drivers/registry.js';
import type { CellValue, ChangesetPreview, ExportFormat, GridChangeset } from '../../shared/models.js';
import { TableEditorPanel } from './tableEditorPanel.js';
import { buildWebviewHtml } from './webviewHtml.js';

export function exportFileFilters(format: ExportFormat): Record<string, string[]> {
  switch (format) {
    case 'csv':
      return { 'CSV Files': ['csv'], 'All Files': ['*'] };
    case 'tsv':
      return { 'TSV Files': ['tsv', 'txt'], 'All Files': ['*'] };
    case 'sql_insert':
      return { 'SQL Files': ['sql'], 'All Files': ['*'] };
    case 'xlsx':
      return { 'Excel Workbook': ['xlsx'] };
    case 'json':
      return { 'JSON Files': ['json'], 'All Files': ['*'] };
    case 'ndjson':
      return { 'NDJSON Files': ['ndjson', 'jsonl'], 'All Files': ['*'] };
    case 'markdown':
      return { 'Markdown Files': ['md'], 'All Files': ['*'] };
    case 'html':
      return { 'HTML Files': ['html'], 'All Files': ['*'] };
  }
}

export function defaultExtensionForFormat(format: ExportFormat): string {
  switch (format) {
    case 'csv':
      return 'csv';
    case 'tsv':
      return 'tsv';
    case 'sql_insert':
      return 'sql';
    case 'xlsx':
      return 'xlsx';
    case 'json':
      return 'json';
    case 'ndjson':
      return 'ndjson';
    case 'markdown':
      return 'md';
    case 'html':
      return 'html';
  }
}

export class ResultsViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private viewRpc: WebviewRpcHost | undefined;
  private readonly subscription: { dispose(): void };
  private readonly popoutRpcs = new Set<WebviewRpcHost>();

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly engine: ExecutionEngine,
    private readonly connectionManager: ConnectionManager,
    private readonly registry: DriverRegistry
  ) {
    this.subscription = engine.onDidChange(() => {
      this.broadcastState();
    });
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview')],
    };

    this.viewRpc?.dispose();
    const rpc = new WebviewRpcHost(webviewView.webview);
    this.viewRpc = rpc;
    this.attachHandlers(rpc);
    webviewView.webview.html = buildWebviewHtml(webviewView.webview, this.extensionUri, {
      entryScript: 'results.js',
      title: 'DataGrid Results',
      bodyClass: 'dg-fullpage',
    });

    webviewView.onDidDispose(() => {
      if (this.viewRpc === rpc) {
        this.viewRpc.dispose();
        this.viewRpc = undefined;
        this.view = undefined;
      }
    });
  }

  async reveal(): Promise<void> {
    if (this.view) {
      this.view.show(true);
      return;
    }
    await vscode.commands.executeCommand('datagrid.resultsView.focus');
  }

  openPopoutPanel(tabId: string): void {
    const tab = this.engine.getTab(tabId);
    if (!tab) {
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'datagrid.resultsPopout',
      `Result: ${tab.title}`,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview')],
      }
    );

    const rpc = new WebviewRpcHost(panel.webview);
    this.popoutRpcs.add(rpc);
    this.attachHandlers(rpc, tabId);
    panel.webview.html = buildWebviewHtml(panel.webview, this.extensionUri, {
      entryScript: 'results.js',
      title: `Result: ${tab.title}`,
      bodyClass: 'dg-fullpage',
    });

    panel.onDidDispose(() => {
      this.popoutRpcs.delete(rpc);
      rpc.dispose();
    });
  }

  private getDialectForTab(tabId?: string) {
    const tab = tabId ? this.engine.getTab(tabId) : undefined;
    const conn = tab ? this.connectionManager.getConnection(tab.connectionId) : undefined;
    return this.registry.get(conn?.driver ?? 'mysql').dialect;
  }

  private broadcastState(): void {
    const state = this.engine.getState();
    this.viewRpc?.notify('results/stateChanged', state);
    for (const rpc of this.popoutRpcs) {
      rpc.notify('results/stateChanged', state);
    }
  }

  private attachHandlers(rpc: WebviewRpcHost, popoutTabId?: string): void {
    rpc.handle<undefined, ResultsStatePayload>('results/getState', () => ({
      ...this.engine.getState(),
      popoutTabId,
    }));

    rpc.handle<{ tabId: string }, void>('results/setActiveTab', ({ tabId }) => {
      this.engine.setActiveTab(tabId);
    });

    rpc.handle<{ tabId: string }, void>('results/closeTab', ({ tabId }) => {
      this.engine.closeTab(tabId);
    });

    rpc.handle<{ tabId: string }, void>('results/togglePin', ({ tabId }) => {
      this.engine.togglePin(tabId);
    });

    rpc.handle<{ tabId: string }, void>('results/cancelQuery', async ({ tabId }) => {
      await this.engine.cancelTab(tabId);
    });

    rpc.handle<
      {
        tabId: string;
        pageIndex: number;
        pageSize?: number;
        sortColumn?: string | null;
        sortDirection?: 'asc' | 'desc' | null;
      },
      void
    >('results/loadPage', async ({ tabId, pageIndex, pageSize, sortColumn, sortDirection }) => {
      await this.engine.loadTabPage(tabId, pageIndex, pageSize, sortColumn, sortDirection);
    });

    rpc.handle<{ tabId: string }, { totalRowCount: number }>(
      'results/countRows',
      async ({ tabId }) => {
        const totalRowCount = await this.engine.countTabRows(tabId);
        return { totalRowCount };
      }
    );

    rpc.handle<{ tabId: string; changeset: GridChangeset }, ChangesetPreview>(
      'results/previewChanges',
      ({ tabId, changeset }) => {
        const tab = this.engine.getTab(tabId);
        if (!tab?.editableTable?.canEdit) {
          throw new Error(tab?.editableTable?.reason ?? 'This result set is not editable.');
        }
        const conn = this.connectionManager.getConnection(tab.connectionId);
        if (!conn) throw new Error('Connection no longer exists.');
        const driver = this.registry.get(conn.driver);
        return previewChangeset(driver, tab.editableTable.details, changeset);
      }
    );

    rpc.handle<
      { tabId: string; changeset: GridChangeset },
      { ok: boolean; executedStatements: number; affectedRows: number }
    >('results/submitChanges', async ({ tabId, changeset }) => {
      const tab = this.engine.getTab(tabId);
      if (!tab?.editableTable?.canEdit) {
        throw new Error(tab?.editableTable?.reason ?? 'This result set is not editable.');
      }
      const conn = this.connectionManager.getConnection(tab.connectionId);
      if (!conn) throw new Error('Connection no longer exists.');
      const driver = this.registry.get(conn.driver);
      const session = await this.connectionManager.connect(tab.connectionId);
      const res = await commitChangeset(
        driver,
        session,
        tab.editableTable.details,
        changeset,
        conn.readOnly,
        (event) => {
          this.engine.recordLog({
            connectionId: conn.id,
            connectionName: conn.name,
            database: tab.editableTable!.database,
            sql: event.previewSql,
            startedAt: event.startedAt,
            durationMs: event.durationMs,
            affectedRows: event.affectedRows,
            status: event.status,
            error: event.error,
          });
        }
      );
      if (tab.paginated) {
        await this.engine.loadTabPage(tab.id, tab.pageIndex ?? 0, tab.pageSize);
      } else {
        await this.engine.executeStatements(
          {
            connectionId: tab.connectionId,
            database: tab.database,
            txMode: 'auto',
            inTransaction: false,
          },
          [tab.sql],
          tab.pageSize ?? 500
        );
      }
      return { ok: true, ...res };
    });

    rpc.handle<
      {
        connectionId: string;
        database: string;
        table: string;
        column: string;
        value: CellValue;
      },
      void
    >('results/openForeignKeyRow', ({ connectionId, database, table, column, value }) => {
      const conn = this.connectionManager.getConnection(connectionId);
      if (!conn) throw new Error('Connection no longer exists.');
      const driver = this.registry.get(conn.driver);
      const where = `${driver.dialect.quoteIdentifier(column)} = ${driver.dialect.formatLiteral(value)}`;
      TableEditorPanel.open(
        this.extensionUri,
        this.connectionManager,
        this.registry,
        connectionId,
        database,
        table,
        this.engine,
        { where }
      );
    });

    rpc.handle<undefined, void>('results/clearLogs', () => {
      this.engine.clearLogs();
    });

    rpc.handle<{ tabId: string }, void>('results/popOutTab', ({ tabId }) => {
      this.openPopoutPanel(tabId);
    });

    rpc.handle<{ text: string }, { ok: boolean }>(
      'results/copyText',
      async ({ text }) => {
        await vscode.env.clipboard.writeText(text);
        return { ok: true };
      }
    );

    rpc.handle<ResultsCopyRequest, { ok: boolean; bytes: number }>(
      'results/copyFormatted',
      async (params) => {
        const dialect = this.getDialectForTab(this.engine.getState().activeTabId);
        const text = formatRowsToString(params.columns, params.rows, params.options, dialect);
        await vscode.env.clipboard.writeText(text);
        return { ok: true, bytes: Buffer.byteLength(text, 'utf8') };
      }
    );

    rpc.handle<ResultsExportRequest, ExportFileResult>(
      'results/exportToFile',
      async (params) => {
        const ext = defaultExtensionForFormat(params.options.format);
        const safeName = (params.options.tableName || 'results').replace(/[^\w.-]+/g, '_');
        const target = await vscode.window.showSaveDialog({
          title: 'Export Query Results',
          defaultUri: vscode.Uri.file(`${safeName}.${ext}`),
          filters: exportFileFilters(params.options.format),
        });
        if (!target) {
          return { ok: false, cancelled: true };
        }
        try {
          const dialect = this.getDialectForTab(params.tabId);
          const res = await exportToFile(
            target.fsPath,
            params.columns,
            params.rows,
            params.options,
            dialect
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
  }

  dispose(): void {
    this.subscription.dispose();
    this.viewRpc?.dispose();
    for (const rpc of this.popoutRpcs) {
      rpc.dispose();
    }
    this.popoutRpcs.clear();
  }
}
