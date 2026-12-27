import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.js';

export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly subscription: { dispose(): void };

  constructor(private readonly connectionManager: ConnectionManager) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = 'datagrid.selectConnection';
    this.item.tooltip = 'Click to switch or create a DataGrid connection';
    this.subscription = connectionManager.onDidChange(() => this.update());
    this.update();
    this.item.show();
  }

  update(): void {
    const activeId = this.connectionManager.getActiveConnectionId();
    const active = activeId ? this.connectionManager.getConnection(activeId) : undefined;

    if (!active) {
      this.item.text = '$(database) DataGrid: No Connection';
      this.item.backgroundColor = undefined;
      return;
    }

    const connected = this.connectionManager.isConnected(active.id);
    const statusIcon = connected ? '$(plug)' : '$(database)';
    const envLabel = active.environment.toUpperCase();
    const sshSuffix = active.ssh.enabled ? ' [SSH]' : '';
    this.item.text = `${statusIcon} DataGrid: ${active.name} (${envLabel})${sshSuffix}`;

    if (active.environment === 'prod') {
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      this.item.backgroundColor = undefined;
    }
  }

  dispose(): void {
    this.subscription.dispose();
    this.item.dispose();
  }
}
