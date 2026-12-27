import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.js';
import type { ConsoleManager } from '../core/consoleManager.js';

export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly consoleManager?: ConsoleManager
  ) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = 'datagrid.selectConnection';
    this.item.tooltip = 'Click to switch or create a DataGrid connection';
    this.subscriptions.push(connectionManager.onDidChange(() => this.update()));
    if (consoleManager) {
      this.subscriptions.push(consoleManager.onDidChange(() => this.update()));
    }
    this.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => this.update()));
    this.update();
    this.item.show();
  }

  update(): void {
    const editor = vscode.window.activeTextEditor;
    const isSql = editor?.document.languageId === 'sql';
    const binding =
      isSql && editor && this.consoleManager
        ? this.consoleManager.resolveBinding(editor.document.uri.toString())
        : undefined;

    const targetId = binding?.connectionId ?? this.connectionManager.getActiveConnectionId();
    const active = targetId ? this.connectionManager.getConnection(targetId) : undefined;

    if (!active) {
      this.item.text = '$(database) DataGrid: No Connection';
      this.item.backgroundColor = undefined;
      return;
    }

    const connected = this.connectionManager.isConnected(active.id);
    const statusIcon = connected ? '$(plug)' : '$(database)';
    const envLabel = active.environment.toUpperCase();
    const sshSuffix = active.ssh.enabled ? ' [SSH]' : '';
    const dbPart = binding?.database ? ` / ${binding.database}` : '';
    const txPart = binding
      ? binding.txMode === 'manual'
        ? binding.inTransaction
          ? ' · TX*'
          : ' · Manual TX'
        : ''
      : '';

    this.item.text = `${statusIcon} DataGrid: ${active.name}${dbPart} (${envLabel})${sshSuffix}${txPart}`;

    if (active.environment === 'prod') {
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      this.item.backgroundColor = undefined;
    }
  }

  dispose(): void {
    for (const sub of this.subscriptions) {
      sub.dispose();
    }
    this.item.dispose();
  }
}
