import * as vscode from 'vscode';
import { ConnectionManager } from './core/connectionManager.js';
import { createDefaultDriverRegistry } from './drivers/registry.js';
import { ConnectionPanel } from './ui/connectionPanel.js';
import {
  DatabaseExplorerProvider,
  explorerNodeToObjectRef,
  type ExplorerNode,
} from './ui/explorerProvider.js';
import { StatusBarController } from './ui/statusBar.js';

let activeManager: ConnectionManager | undefined;

async function fetchObjectDDL(
  manager: ConnectionManager,
  node: ExplorerNode | undefined
): Promise<{ name: string; ddl: string } | undefined> {
  if (!node) {
    return undefined;
  }
  const ref = explorerNodeToObjectRef(node);
  if (!ref || !('connectionId' in node)) {
    return undefined;
  }
  const session = await manager.connect(node.connectionId);
  const ddl = await session.getObjectDDL(ref);
  return { name: `${ref.database}.${ref.name}`, ddl };
}

export function activate(context: vscode.ExtensionContext): void {
  const registry = createDefaultDriverRegistry();
  const connectionManager = new ConnectionManager(
    context.globalState,
    context.secrets,
    registry
  );
  activeManager = connectionManager;

  const explorerProvider = new DatabaseExplorerProvider(connectionManager);
  const statusBar = new StatusBarController(connectionManager);

  const treeView = vscode.window.createTreeView('datagrid.explorer', {
    treeDataProvider: explorerProvider,
    showCollapseAll: true,
  });

  context.subscriptions.push(
    treeView,
    explorerProvider,
    statusBar,

    vscode.commands.registerCommand('datagrid.newConnection', () => {
      ConnectionPanel.open(context.extensionUri, connectionManager, registry);
    }),

    vscode.commands.registerCommand('datagrid.editConnection', (node?: ExplorerNode) => {
      const id =
        node?.kind === 'connection'
          ? node.connection.id
          : connectionManager.getActiveConnectionId();
      if (!id) {
        void vscode.window.showInformationMessage('DataGrid: Select a connection to edit.');
        return;
      }
      ConnectionPanel.open(context.extensionUri, connectionManager, registry, id);
    }),

    vscode.commands.registerCommand('datagrid.deleteConnection', async (node?: ExplorerNode) => {
      if (node?.kind !== 'connection') {
        return;
      }
      const confirm = await vscode.window.showWarningMessage(
        `Delete connection "${node.connection.name}"? Stored credentials will be removed.`,
        { modal: true },
        'Delete'
      );
      if (confirm === 'Delete') {
        await connectionManager.deleteConnection(node.connection.id);
      }
    }),

    vscode.commands.registerCommand('datagrid.connect', async (node?: ExplorerNode) => {
      if (node?.kind !== 'connection') {
        return;
      }
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Connecting to ${node.connection.name}...`,
          },
          () => connectionManager.connect(node.connection.id)
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`DataGrid: Failed to connect — ${msg}`);
      }
    }),

    vscode.commands.registerCommand('datagrid.disconnect', async (node?: ExplorerNode) => {
      if (node?.kind !== 'connection') {
        return;
      }
      await connectionManager.disconnect(node.connection.id);
    }),

    vscode.commands.registerCommand('datagrid.refresh', (node?: ExplorerNode) => {
      explorerProvider.refresh(node);
    }),

    vscode.commands.registerCommand('datagrid.showDDL', async (node?: ExplorerNode) => {
      try {
        const result = await fetchObjectDDL(connectionManager, node);
        if (!result) {
          return;
        }
        const doc = await vscode.workspace.openTextDocument({
          language: 'sql',
          content: `-- DDL for ${result.name}\n${result.ddl};\n`,
        });
        await vscode.window.showTextDocument(doc, { preview: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`DataGrid: Failed to load DDL — ${msg}`);
      }
    }),

    vscode.commands.registerCommand('datagrid.copyDDL', async (node?: ExplorerNode) => {
      try {
        const result = await fetchObjectDDL(connectionManager, node);
        if (!result) {
          return;
        }
        await vscode.env.clipboard.writeText(`${result.ddl};`);
        void vscode.window.showInformationMessage(`DataGrid: Copied DDL for ${result.name}.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`DataGrid: Failed to copy DDL — ${msg}`);
      }
    }),

    vscode.commands.registerCommand('datagrid.newQueryConsole', async (node?: ExplorerNode) => {
      const connectionId =
        node?.kind === 'connection'
          ? node.connection.id
          : node && 'connectionId' in node
            ? node.connectionId
            : connectionManager.getActiveConnectionId();
      const connection = connectionId ? connectionManager.getConnection(connectionId) : undefined;
      const database =
        node?.kind === 'database'
          ? node.database
          : node && 'database' in node
            ? node.database
            : connection?.defaultDatabase;

      const header = [
        `-- DataGrid Query Console`,
        connection
          ? `-- Connection: ${connection.name} (${connection.host}:${connection.port})`
          : '-- Connection: (none selected)',
        database ? `-- Database: ${database}` : '-- Database: (default)',
        '',
        database ? `USE \`${database.replace(/`/g, '``')}\`;` : '',
        '',
      ]
        .filter((line, i, arr) => !(line === '' && arr[i - 1] === ''))
        .join('\n');

      const doc = await vscode.workspace.openTextDocument({
        language: 'sql',
        content: header,
      });
      await vscode.window.showTextDocument(doc);
    }),

    vscode.commands.registerCommand('datagrid.selectConnection', async () => {
      const connections = connectionManager.listConnections();
      const items: Array<vscode.QuickPickItem & { id?: string; action?: 'new' }> =
        connections.map((c) => ({
          label: `${connectionManager.isConnected(c.id) ? '$(plug)' : '$(database)'} ${c.name}`,
          description: `${c.host}:${c.port} · ${c.environment.toUpperCase()}${c.ssh.enabled ? ' [SSH]' : ''}`,
          detail: c.defaultDatabase ? `Default DB: ${c.defaultDatabase}` : undefined,
          id: c.id,
        }));

      items.push({
        label: '$(add) New Connection...',
        description: 'Configure a new database connection',
        action: 'new',
      });

      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select active DataGrid connection',
      });
      if (!picked) {
        return;
      }
      if (picked.action === 'new') {
        ConnectionPanel.open(context.extensionUri, connectionManager, registry);
        return;
      }
      if (picked.id) {
        try {
          await connectionManager.connect(picked.id);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          void vscode.window.showErrorMessage(`DataGrid: Failed to connect — ${msg}`);
        }
      }
    })
  );
}

export async function deactivate(): Promise<void> {
  if (activeManager) {
    await activeManager.dispose();
    activeManager = undefined;
  }
}
