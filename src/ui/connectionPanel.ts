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
import { buildWebviewHtml } from './webviewHtml.js';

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
    this.panel.webview.html = buildWebviewHtml(this.panel.webview, extensionUri, {
      entryScript: 'connection.js',
      title,
    });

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

    this.rpc.handle<ConnectionTestRequest, { databases: unknown[]; error?: string }>(
      'connection/listDatabases',
      async (params) => {
        try {
          const databases = await this.connectionManager.listDatabasesForDraft(
            params.connection,
            params.secretUpdates
          );
          return { databases };
        } catch (err) {
          return {
            databases: [],
            error: err instanceof Error ? err.message : String(err),
          };
        }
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
}
