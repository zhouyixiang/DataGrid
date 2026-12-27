import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type {
  ExportFileResult,
  ResultsCopyRequest,
  ResultsExportRequest,
  ResultsStatePayload,
} from '../../shared/protocol.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import { exportToFile, formatRowsToString } from '../core/dataExporter.js';
import type { ExecutionEngine } from '../core/executionEngine.js';
import { WebviewRpcHost } from '../core/webviewRpc.js';
import type { DriverRegistry } from '../drivers/registry.js';
import type { ExportFormat } from '../../shared/models.js';

function createNonce(): string {
  return randomBytes(16).toString('base64');
}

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
    webviewView.webview.html = this.buildHtml(webviewView.webview);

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
    panel.webview.html = this.buildHtml(panel.webview);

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

    rpc.handle<undefined, void>('results/clearLogs', () => {
      this.engine.clearLogs();
    });

    rpc.handle<{ tabId: string }, void>('results/popOutTab', ({ tabId }) => {
      this.openPopoutPanel(tabId);
    });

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
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'results.js')
    );
    const styleUri = this.resolveStylesheetUri(webview);
    const styleTag = styleUri ? `<link rel="stylesheet" href="${styleUri.toString()}" />` : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource}; img-src ${webview.cspSource} data:;" />
  <title>DataGrid Results</title>
  ${styleTag}
</head>
<body class="dg-fullpage">
  <div id="app"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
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
