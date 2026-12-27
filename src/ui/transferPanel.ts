import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { TableTransferRequest } from '../../shared/models.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import { copyTables } from '../core/tableTransferEngine.js';
import { WebviewRpcHost } from '../core/webviewRpc.js';
import type { DriverRegistry } from '../drivers/registry.js';

function createNonce(): string {
  return randomBytes(16).toString('base64');
}

export interface TransferInitialOptions {
  sourceConnectionId: string;
  sourceDatabase: string;
  preselectedTables: string[];
}

export class TransferPanel {
  private readonly panel: vscode.WebviewPanel;
  private readonly rpc: WebviewRpcHost;
  private abortController: AbortController | undefined;

  private constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly connectionManager: ConnectionManager,
    private readonly registry: DriverRegistry,
    private readonly init: TransferInitialOptions
  ) {
    this.panel = vscode.window.createWebviewPanel(
      'datagrid.transfer',
      `Copy Tables — ${init.sourceDatabase}`,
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
    registry: DriverRegistry,
    init: TransferInitialOptions
  ): TransferPanel {
    return new TransferPanel(extensionUri, connectionManager, registry, init);
  }

  private registerHandlers(): void {
    this.rpc.handle('transfer/getInitialState', async () => {
      const connections = this.connectionManager.listConnections();
      const srcSession = await this.connectionManager.connect(this.init.sourceConnectionId);
      const tables = await srcSession.listTables(this.init.sourceDatabase);
      return {
        connections,
        sourceConnectionId: this.init.sourceConnectionId,
        sourceDatabase: this.init.sourceDatabase,
        availableTables: tables.map((t) => t.name),
        preselectedTables:
          this.init.preselectedTables.length > 0
            ? this.init.preselectedTables
            : tables.map((t) => t.name),
      };
    });

    this.rpc.handle<{ connectionId: string }, { databases: string[] }>(
      'transfer/listDatabases',
      async ({ connectionId }) => {
        const session = await this.connectionManager.connect(connectionId);
        const dbs = await session.listDatabases();
        return { databases: dbs.map((d) => d.name) };
      }
    );

    this.rpc.handle<TableTransferRequest, { ok: boolean; totalRowsCopied: number; tablesProcessed: number }>(
      'transfer/start',
      async (req) => {
        this.abortController = new AbortController();
        try {
          const res = await copyTables(
            this.connectionManager,
            this.registry,
            req,
            (progress) => {
              this.rpc.notify('transfer/progress', progress);
            },
            this.abortController.signal
          );
          void vscode.window.showInformationMessage(
            `DataGrid: Copied ${res.tablesProcessed} table(s) (${res.totalRowsCopied.toLocaleString()} rows).`
          );
          return { ok: true, ...res };
        } finally {
          this.abortController = undefined;
        }
      }
    );

    this.rpc.handle('transfer/cancel', () => {
      this.abortController?.abort();
    });

    this.rpc.handle('transfer/close', () => {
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
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'transfer.js')
    );
    const styleUri = this.resolveStylesheetUri(webview);
    const styleTag = styleUri ? `<link rel="stylesheet" href="${styleUri.toString()}" />` : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource}; img-src ${webview.cspSource} data:;" />
  <title>Copy Tables — DataGrid</title>
  ${styleTag}
</head>
<body>
  <div id="app"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}
