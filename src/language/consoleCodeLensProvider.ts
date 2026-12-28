import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.js';
import type { ConsoleManager } from '../core/consoleManager.js';
import type { DriverRegistry } from '../drivers/registry.js';

export class SqlConsoleCodeLensProvider implements vscode.CodeLensProvider {
  private readonly _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;
  private readonly subs: Array<{ dispose(): void }> = [];

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly consoleManager: ConsoleManager,
    private readonly registry: DriverRegistry
  ) {
    this.subs.push(
      connectionManager.onDidChange(() => this._onDidChangeCodeLenses.fire()),
      consoleManager.onDidChange(() => this._onDidChangeCodeLenses.fire())
    );
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const lenses: vscode.CodeLens[] = [];
    const topRange = new vscode.Range(0, 0, 0, 0);
    const binding = this.consoleManager.resolveBinding(document.uri.toString());
    const conn = binding ? this.connectionManager.getConnection(binding.connectionId) : undefined;

    lenses.push(
      new vscode.CodeLens(topRange, {
        title: '$(play) Run',
        tooltip: 'Run statement at cursor or selection (Ctrl+Enter)',
        command: 'datagrid.runStatement',
      }),
      new vscode.CodeLens(topRange, {
        title: '$(run-all) Run All',
        tooltip: 'Run all statements (Ctrl+Shift+Enter)',
        command: 'datagrid.runAll',
      }),
      new vscode.CodeLens(topRange, {
        title: conn ? `$(plug) ${conn.name}` : '$(plug) Select Connection',
        tooltip: 'Switch connection bound to this SQL console',
        command: 'datagrid.selectConsoleConnection',
      }),
      new vscode.CodeLens(topRange, {
        title: binding?.database ? `$(database) ${binding.database}` : '$(database) Select DB',
        tooltip: 'Switch active database for this SQL console',
        command: 'datagrid.selectConsoleDatabase',
      }),
      new vscode.CodeLens(topRange, {
        title:
          binding?.txMode === 'manual'
            ? binding.inTransaction
              ? '$(sync) TX: Manual*'
              : '$(sync) TX: Manual'
            : '$(sync) TX: Auto',
        tooltip: 'Toggle Auto-Commit vs Manual transaction mode',
        command: 'datagrid.toggleTransactionMode',
      }),
      (() => {
        const defaultLimit =
          vscode.workspace.getConfiguration('datagrid').get<number>('consoleDefaultLimit', 500) ??
          500;
        const effectiveLimit =
          binding?.rowLimit !== undefined ? binding.rowLimit : defaultLimit;
        return new vscode.CodeLens(topRange, {
          title: effectiveLimit > 0 ? `$(layers) Page: ${effectiveLimit}` : '$(layers) Page: All',
          tooltip:
            'Set page size for automatic pagination on SELECT queries without an explicit LIMIT',
          command: 'datagrid.setConsoleLimit',
        });
      })()
    );

    const driver = this.registry.get(conn?.driver ?? 'mysql');
    const spans = driver.dialect.splitStatements(document.getText());
    if (spans.length > 1) {
      for (const span of spans) {
        const startPos = document.positionAt(span.startOffset);
        if (startPos.line === 0) continue;
        lenses.push(
          new vscode.CodeLens(new vscode.Range(startPos.line, 0, startPos.line, 0), {
            title: '$(play) Run Statement',
            command: 'datagrid.runStatementAtOffset',
            arguments: [document.uri.toString(), span.startOffset],
          })
        );
      }
    }

    return lenses;
  }

  dispose(): void {
    for (const sub of this.subs) {
      sub.dispose();
    }
    this._onDidChangeCodeLenses.dispose();
  }
}
