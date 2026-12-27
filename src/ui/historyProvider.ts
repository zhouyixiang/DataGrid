import * as vscode from 'vscode';
import type { QueryExecutionLogEntry } from '../../shared/models.js';
import type { QueryHistoryStore } from '../core/queryHistory.js';

export class QueryHistoryProvider implements vscode.TreeDataProvider<QueryExecutionLogEntry> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private readonly sub: { dispose(): void };

  constructor(private readonly historyStore: QueryHistoryStore) {
    this.sub = historyStore.onDidChange(() => {
      this._onDidChangeTreeData.fire();
    });
  }

  getTreeItem(entry: QueryExecutionLogEntry): vscode.TreeItem {
    const oneLine = entry.sql.replace(/\s+/g, ' ').trim();
    const label = oneLine.length > 56 ? `${oneLine.slice(0, 56)}…` : oneLine;
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    item.description = `${entry.connectionName} · ${entry.durationMs}ms`;
    item.iconPath = new vscode.ThemeIcon(
      entry.status === 'ok'
        ? 'check'
        : entry.status === 'cancelled'
          ? 'debug-stop'
          : 'error',
      entry.status === 'ok'
        ? new vscode.ThemeColor('charts.green')
        : entry.status === 'cancelled'
          ? new vscode.ThemeColor('charts.orange')
          : new vscode.ThemeColor('charts.red')
    );
    item.tooltip = new vscode.MarkdownString(
      `**${entry.status.toUpperCase()}** — ${new Date(entry.startedAt).toLocaleString()}\n\n\`\`\`sql\n${entry.sql}\n\`\`\`${entry.error ? `\n\nError: ${entry.error}` : ''}`
    );
    item.command = {
      command: 'datagrid.openHistoryEntry',
      title: 'Open Query in Console',
      arguments: [entry],
    };
    return item;
  }

  getChildren(): QueryExecutionLogEntry[] {
    return this.historyStore.list();
  }

  dispose(): void {
    this.sub.dispose();
    this._onDidChangeTreeData.dispose();
  }
}
