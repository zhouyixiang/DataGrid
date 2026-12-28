import * as vscode from 'vscode';
import type { TableTransferRequest } from '../../shared/models.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import { copyTables } from '../core/tableTransferEngine.js';
import { WebviewRpcHost } from '../core/webviewRpc.js';
import type { DriverRegistry } from '../drivers/registry.js';
import { buildWebviewHtml } from './webviewHtml.js';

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
    this.panel.webview.html = buildWebviewHtml(this.panel.webview, this.extensionUri, {
      entryScript: 'transfer.js',
      title: `Copy Tables — ${init.sourceDatabase}`,
    });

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
}
