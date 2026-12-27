import * as vscode from 'vscode';
import type { ConnectionConfig } from '../../shared/models.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import type { ConsoleFileEntry, ConsoleManager } from '../core/consoleManager.js';

export type ConsoleTreeNode =
  | { kind: 'connection'; connection: ConnectionConfig; count: number }
  | { kind: 'console'; entry: ConsoleFileEntry };

export class QueryConsolesProvider implements vscode.TreeDataProvider<ConsoleTreeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private readonly subs: Array<{ dispose(): void }> = [];

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly consoleManager: ConsoleManager
  ) {
    this.subs.push(
      connectionManager.onDidChange(() => this._onDidChangeTreeData.fire()),
      consoleManager.onDidChange(() => this._onDidChangeTreeData.fire())
    );
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(node: ConsoleTreeNode): vscode.TreeItem {
    if (node.kind === 'connection') {
      const item = new vscode.TreeItem(
        node.connection.name,
        vscode.TreeItemCollapsibleState.Expanded
      );
      item.contextValue = 'consoleConnection';
      item.description = `${node.count} console${node.count === 1 ? '' : 's'}`;
      item.iconPath = new vscode.ThemeIcon('database');
      return item;
    }

    const item = new vscode.TreeItem(
      node.entry.fileName,
      vscode.TreeItemCollapsibleState.None
    );
    item.contextValue = 'consoleFile';
    item.description = node.entry.database ?? '';
    item.iconPath = new vscode.ThemeIcon('file-code');
    item.resourceUri = vscode.Uri.file(node.entry.filePath);
    item.command = {
      command: 'vscode.open',
      title: 'Open Query Console',
      arguments: [vscode.Uri.file(node.entry.filePath)],
    };
    return item;
  }

  async getChildren(element?: ConsoleTreeNode): Promise<ConsoleTreeNode[]> {
    if (!element) {
      const conns = this.connectionManager.listConnections();
      return Promise.all(
        conns.map(async (connection) => ({
          kind: 'connection' as const,
          connection,
          count: (await this.consoleManager.listConsoles(connection.id)).length,
        }))
      );
    }

    if (element.kind === 'connection') {
      const entries = await this.consoleManager.listConsoles(element.connection.id);
      return entries.map((entry) => ({ kind: 'console', entry }));
    }

    return [];
  }

  dispose(): void {
    for (const sub of this.subs) {
      sub.dispose();
    }
    this._onDidChangeTreeData.dispose();
  }
}
