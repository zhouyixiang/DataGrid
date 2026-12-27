import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type {
  BrowseFileRequest,
  BrowseFileResult,
  ConnectionInitialState,
  ConnectionSaveRequest,
  ConnectionSaveResult,
  ConnectionTestRequest,
} from '../../shared/protocol.js';
import type { ConnectionTestResult } from '../../shared/models.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import type { DriverRegistry } from '../drivers/registry.js';
import { WebviewRpcHost } from '../core/webviewRpc.js';

function createNonce(): string {
  return randomBytes(16).toString('base64');
}

export class ConnectionPanel {
  private readonly panel: vscode.WebviewPanel;
  private readonly rpc: WebviewRpcHost;

  private constructor(
    extensionUri: vscode.Uri,
    private readonly connectionManager: ConnectionManager,
    private readonly registry: DriverRegistry,
    private readonly editingConnectionId?: string
  ) {
    const title = editingConnectionId ? 'Edit Connection — DataGrid' : 'New Connection — DataGrid';
    this.panel = vscode.window.createWebviewPanel(
      'datagrid.connectionDialog',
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
    this.panel.webview.html = this.buildHtml(extensionUri, this.panel.webview);

    this.panel.onDidDispose(() => {
      this.rpc.dispose();
    });
  }

  static open(
    extensionUri: vscode.Uri,
    connectionManager: ConnectionManager,
    registry: DriverRegistry,
    editingConnectionId?: string
  ): ConnectionPanel {
    return new ConnectionPanel(extensionUri, connectionManager, registry, editingConnectionId);
  }

  private registerHandlers(): void {
    this.rpc.handle<undefined, ConnectionInitialState>(
      'connection/getInitialState',
      async () => {
        const drivers = this.registry.listDescriptors();
        if (this.editingConnectionId) {
          const connection = this.connectionManager.getConnection(this.editingConnectionId);
          if (connection) {
            const secretFlags = await this.connectionManager.getSecretFlags(connection.id);
            return { mode: 'edit', drivers, connection, secretFlags };
          }
        }
        return {
          mode: 'create',
          drivers,
          secretFlags: {
            hasPassword: false,
            hasSshPassword: false,
            hasSshPassphrase: false,
          },
        };
      }
    );

    this.rpc.handle<ConnectionTestRequest, ConnectionTestResult>(
      'connection/test',
      async (params) => {
        return this.connectionManager.testConnection(params.connection, params.secretUpdates);
      }
    );

    this.rpc.handle<ConnectionSaveRequest, ConnectionSaveResult>(
      'connection/save',
      async (params) => {
        const saved = await this.connectionManager.saveConnection(
          params.connection,
          params.secretUpdates
        );
        void vscode.window.showInformationMessage(`DataGrid: Saved connection "${saved.name}".`);
        this.panel.dispose();
        return { saved };
      }
    );

    this.rpc.handle<BrowseFileRequest, BrowseFileResult>(
      'connection/browseFile',
      async (params) => {
        const selected = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
          openLabel: 'Select',
          title: params.title,
          filters: params.filters,
        });
        return { path: selected?.[0]?.fsPath ?? null };
      }
    );

    this.rpc.handle<undefined, void>('connection/cancel', () => {
      this.panel.dispose();
    });
  }

  private resolveStylesheetUri(extensionUri: vscode.Uri, webview: vscode.Webview): vscode.Uri | undefined {
    const webviewDir = path.join(extensionUri.fsPath, 'dist', 'webview');
    if (!existsSync(webviewDir)) {
      return undefined;
    }
    const files = readdirSync(webviewDir);
    const cssFile = files.find((f) => f === 'style.css') ?? files.find((f) => f.endsWith('.css'));
    if (!cssFile) {
      return undefined;
    }
    return webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview', cssFile));
  }

  private buildHtml(extensionUri: vscode.Uri, webview: vscode.Webview): string {
    const nonce = createNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'connection.js')
    );
    const styleUri = this.resolveStylesheetUri(extensionUri, webview);
    const styleTag = styleUri ? `<link rel="stylesheet" href="${styleUri.toString()}" />` : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; img-src ${webview.cspSource} data:;" />
  <title>DataGrid Connection</title>
  ${styleTag}
</head>
<body>
  <div id="app"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}
