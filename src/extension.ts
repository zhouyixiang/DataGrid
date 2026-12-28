import * as path from 'node:path';
import * as vscode from 'vscode';
import { ConnectionManager } from './core/connectionManager.js';
import { ConsoleManager, findStatementAtOffset } from './core/consoleManager.js';
import {
  detectDangerousStatement,
  ExecutionEngine,
  isMutatingStatement,
} from './core/executionEngine.js';
import { MetadataCache } from './core/metadataCache.js';
import { QueryHistoryStore } from './core/queryHistory.js';
import { createDefaultDriverRegistry } from './drivers/registry.js';
import { SqlCompletionProvider } from './language/completionProvider.js';
import { SqlConsoleCodeLensProvider } from './language/consoleCodeLensProvider.js';
import { formatMySql } from './language/sqlFormatter.js';
import { SqlHoverProvider } from './language/hoverProvider.js';
import { ConnectionPanel } from './ui/connectionPanel.js';
import { QueryConsolesProvider, type ConsoleTreeNode } from './ui/consolesProvider.js';
import { DatabaseDialogPanel } from './ui/databaseDialogPanel.js';
import { DumpPanel } from './ui/dumpPanel.js';
import {
  DatabaseExplorerProvider,
  explorerNodeToObjectRef,
  type ExplorerNode,
} from './ui/explorerProvider.js';
import { QueryHistoryProvider } from './ui/historyProvider.js';
import { ResultsViewProvider } from './ui/resultsView.js';
import { StatusBarController } from './ui/statusBar.js';
import { TableDesignerPanel } from './ui/tableDesignerPanel.js';
import { TableEditorPanel } from './ui/tableEditorPanel.js';
import { TransferPanel } from './ui/transferPanel.js';
import type { QueryExecutionLogEntry } from '../shared/models.js';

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

function flashExecutedRange(editor: vscode.TextEditor, range: vscode.Range): void {
  const decoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: 'rgba(14, 99, 156, 0.28)',
    isWholeLine: false,
  });
  editor.setDecorations(decoration, [range]);
  setTimeout(() => decoration.dispose(), 280);
}

async function confirmAndRunStatements(
  connectionManager: ConnectionManager,
  consoleManager: ConsoleManager,
  engine: ExecutionEngine,
  resultsView: ResultsViewProvider,
  editor: vscode.TextEditor,
  statements: string[]
): Promise<void> {
  const uri = editor.document.uri.toString();
  const binding = consoleManager.resolveBinding(uri);
  if (!binding) {
    void vscode.window.showWarningMessage(
      'DataGrid: No database connection selected. Create or select a connection first.'
    );
    return;
  }
  const conn = connectionManager.getConnection(binding.connectionId);
  if (!conn) {
    void vscode.window.showWarningMessage('DataGrid: Bound connection no longer exists.');
    return;
  }

  for (const stmt of statements) {
    if (conn.readOnly && isMutatingStatement(stmt)) {
      void vscode.window.showErrorMessage(
        `DataGrid: Connection "${conn.name}" is Read-Only. Mutating statements are blocked.`
      );
      return;
    }
    const danger = detectDangerousStatement(stmt);
    if (danger.dangerous) {
      const envTag = conn.environment === 'prod' ? ' [PRODUCTION]' : '';
      const choice = await vscode.window.showWarningMessage(
        `DataGrid${envTag}: ${danger.reason} Execute on "${conn.name}"?`,
        { modal: true },
        'Execute'
      );
      if (choice !== 'Execute') {
        return;
      }
    }
  }

  if (binding.txMode === 'manual' && !binding.inTransaction) {
    const session = await connectionManager.connect(binding.connectionId);
    await session.beginTransaction();
    consoleManager.update(uri, { inTransaction: true });
  }

  const defaultLimit =
    vscode.workspace.getConfiguration('datagrid').get<number>('consoleDefaultLimit', 500) ?? 500;
  await resultsView.reveal();
  await engine.executeStatements(binding, statements, defaultLimit);
}

export function activate(context: vscode.ExtensionContext): void {
  const registry = createDefaultDriverRegistry();
  const connectionManager = new ConnectionManager(
    context.globalState,
    context.secrets,
    registry
  );
  activeManager = connectionManager;

  const historyStore = new QueryHistoryStore(context.globalState);
  const metadataCache = new MetadataCache(connectionManager);
  const consolesRootDir = path.join(context.globalStorageUri.fsPath, 'consoles');
  const consoleManager = new ConsoleManager(connectionManager, consolesRootDir, context.globalState);
  const executionEngine = new ExecutionEngine(
    connectionManager,
    historyStore,
    metadataCache,
    registry
  );

  const explorerProvider = new DatabaseExplorerProvider(connectionManager);
  const consolesProvider = new QueryConsolesProvider(connectionManager, consoleManager);
  const historyProvider = new QueryHistoryProvider(historyStore);
  const resultsView = new ResultsViewProvider(
    context.extensionUri,
    executionEngine,
    connectionManager,
    registry
  );
  const statusBar = new StatusBarController(connectionManager, consoleManager);

  const treeView = vscode.window.createTreeView('datagrid.explorer', {
    treeDataProvider: explorerProvider,
    showCollapseAll: true,
  });

  const consolesTreeView = vscode.window.createTreeView('datagrid.consoles', {
    treeDataProvider: consolesProvider,
    showCollapseAll: true,
  });

  const historyTreeView = vscode.window.createTreeView('datagrid.history', {
    treeDataProvider: historyProvider,
  });

  const completionProvider = new SqlCompletionProvider(consoleManager, metadataCache);
  const hoverProvider = new SqlHoverProvider(consoleManager, metadataCache);
  const codeLensProvider = new SqlConsoleCodeLensProvider(
    connectionManager,
    consoleManager,
    registry
  );

  context.subscriptions.push(
    treeView,
    consolesTreeView,
    historyTreeView,
    metadataCache,
    explorerProvider,
    consolesProvider,
    historyProvider,
    codeLensProvider,
    resultsView,
    statusBar,
    vscode.languages.registerCompletionItemProvider(
      { language: 'sql' },
      completionProvider,
      '.',
      ' '
    ),
    vscode.languages.registerHoverProvider({ language: 'sql' }, hoverProvider),
    vscode.languages.registerCodeLensProvider({ language: 'sql' }, codeLensProvider),
    vscode.languages.registerDocumentFormattingEditProvider(
      { language: 'sql' },
      {
        provideDocumentFormattingEdits(document, options) {
          const full = new vscode.Range(
            document.positionAt(0),
            document.positionAt(document.getText().length)
          );
          const formatted = formatMySql(document.getText(), {
            indentSize: options.insertSpaces ? options.tabSize : 2,
          });
          return formatted === document.getText()
            ? []
            : [vscode.TextEdit.replace(full, formatted)];
        },
      }
    ),
    vscode.languages.registerDocumentRangeFormattingEditProvider(
      { language: 'sql' },
      {
        provideDocumentRangeFormattingEdits(document, range, options) {
          const text = document.getText(range);
          const formatted = formatMySql(text, {
            indentSize: options.insertSpaces ? options.tabSize : 2,
          });
          return formatted === text ? [] : [vscode.TextEdit.replace(range, formatted)];
        },
      }
    ),
    vscode.window.registerWebviewViewProvider('datagrid.resultsView', resultsView, {
      webviewOptions: { retainContextWhenHidden: true },
    }),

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
      if (!node) {
        metadataCache.invalidate();
      } else if (node.kind === 'connection') {
        metadataCache.invalidate(node.connection.id);
      } else if (node.kind === 'database') {
        metadataCache.invalidate(node.connectionId, node.database);
      } else if (node.kind === 'table') {
        metadataCache.invalidate(node.connectionId, node.table.database, node.table.name);
      }
      explorerProvider.refresh(node);
    }),

    vscode.commands.registerCommand('datagrid.copyTables', (node?: ExplorerNode) => {
      if (node?.kind === 'database') {
        TransferPanel.open(context.extensionUri, connectionManager, registry, {
          sourceConnectionId: node.connectionId,
          sourceDatabase: node.database,
          preselectedTables: [],
        });
      } else if (node?.kind === 'table') {
        TransferPanel.open(context.extensionUri, connectionManager, registry, {
          sourceConnectionId: node.connectionId,
          sourceDatabase: node.table.database,
          preselectedTables: [node.table.name],
        });
      }
    }),

    vscode.commands.registerCommand('datagrid.exportDump', (node?: ExplorerNode) => {
      if (node?.kind === 'database') {
        DumpPanel.open(context.extensionUri, connectionManager, {
          mode: 'export',
          connectionId: node.connectionId,
          database: node.database,
        });
      } else if (node?.kind === 'table') {
        DumpPanel.open(context.extensionUri, connectionManager, {
          mode: 'export',
          connectionId: node.connectionId,
          database: node.table.database,
          preselectedTables: [node.table.name],
        });
      }
    }),

    vscode.commands.registerCommand('datagrid.importDump', (node?: ExplorerNode) => {
      if (node?.kind === 'database') {
        DumpPanel.open(context.extensionUri, connectionManager, {
          mode: 'import',
          connectionId: node.connectionId,
          database: node.database,
        });
      }
    }),

    vscode.commands.registerCommand('datagrid.goToObject', async () => {
      const activeId = connectionManager.getActiveConnectionId();
      if (!activeId) {
        void vscode.window.showInformationMessage('DataGrid: Connect to a database first.');
        return;
      }
      const conn = connectionManager.getConnection(activeId);
      const cached = metadataCache.listCachedObjects(activeId);
      let objects = cached;
      if (objects.length === 0 && conn?.defaultDatabase) {
        await connectionManager.connect(activeId);
        const [tables, views, routines] = await Promise.all([
          metadataCache.getTables(activeId, conn.defaultDatabase),
          metadataCache.getViews(activeId, conn.defaultDatabase),
          metadataCache.getRoutines(activeId, conn.defaultDatabase),
        ]);
        objects = [
          ...tables.map((t) => ({ kind: 'table' as const, database: conn.defaultDatabase!, name: t.name })),
          ...views.map((v) => ({ kind: 'view' as const, database: conn.defaultDatabase!, name: v.name })),
          ...routines.map((r) => ({ kind: r.type, database: conn.defaultDatabase!, name: r.name })),
        ];
      }

      const picked = await vscode.window.showQuickPick(
        objects.map((o) => ({
          label: `$(${o.kind === 'table' ? 'table' : o.kind === 'view' ? 'eye' : 'symbol-method'}) ${o.name}`,
          description: `${o.database} · ${o.kind}`,
          obj: o,
        })),
        { placeHolder: 'Go to Table / View / Routine' }
      );
      if (!picked) return;
      if (picked.obj.kind === 'table') {
        TableEditorPanel.open(
          context.extensionUri,
          connectionManager,
          registry,
          activeId,
          picked.obj.database,
          picked.obj.name,
          executionEngine
        );
      } else {
        const session = await connectionManager.connect(activeId);
        const ddl = await session.getObjectDDL({
          type: picked.obj.kind,
          database: picked.obj.database,
          name: picked.obj.name,
        });
        const doc = await vscode.workspace.openTextDocument({
          language: 'sql',
          content: `-- DDL for ${picked.obj.database}.${picked.obj.name}\n${ddl};\n`,
        });
        await vscode.window.showTextDocument(doc, { preview: true });
      }
    }),

    vscode.commands.registerCommand('datagrid.clearHistory', async () => {
      await historyStore.clear();
    }),

    vscode.commands.registerCommand(
      'datagrid.openHistoryEntry',
      async (entry?: QueryExecutionLogEntry) => {
        if (!entry) return;
        const doc = await vscode.workspace.openTextDocument({
          language: 'sql',
          content: `${entry.sql};\n`,
        });
        consoleManager.bind(doc.uri.toString(), {
          connectionId: entry.connectionId,
          database: entry.database,
          txMode: 'auto',
          inTransaction: false,
        });
        await vscode.window.showTextDocument(doc);
      }
    ),

    vscode.commands.registerCommand('datagrid.createDatabase', (node?: ExplorerNode) => {
      const connectionId =
        node?.kind === 'connection'
          ? node.connection.id
          : connectionManager.getActiveConnectionId();
      if (!connectionId) {
        void vscode.window.showWarningMessage('DataGrid: Connect to a server first.');
        return;
      }
      DatabaseDialogPanel.open(context.extensionUri, connectionManager, registry, metadataCache, {
        mode: 'create',
        connectionId,
        onChanged: () => explorerProvider.refresh(),
        executionEngine,
      });
    }),

    vscode.commands.registerCommand('datagrid.modifyDatabase', (node?: ExplorerNode) => {
      if (node?.kind !== 'database') return;
      DatabaseDialogPanel.open(context.extensionUri, connectionManager, registry, metadataCache, {
        mode: 'edit',
        connectionId: node.connectionId,
        database: node.database,
        onChanged: () => explorerProvider.refresh(),
        executionEngine,
      });
    }),

    vscode.commands.registerCommand('datagrid.dropDatabase', async (node?: ExplorerNode) => {
      if (node?.kind !== 'database') return;
      const conn = connectionManager.getConnection(node.connectionId);
      if (!conn) return;
      if (conn.readOnly) {
        void vscode.window.showErrorMessage(`DataGrid: Connection "${conn.name}" is Read-Only.`);
        return;
      }
      const envTag = conn.environment === 'prod' ? ' [PRODUCTION]' : '';
      const choice = await vscode.window.showWarningMessage(
        `DataGrid${envTag}: Permanently DROP database "${node.database}" and ALL its tables on "${conn.name}"?`,
        { modal: true },
        'Drop Database'
      );
      if (choice !== 'Drop Database') return;
      const sql = registry.get(conn.driver).dialect.buildDropDatabaseSql(node.database);
      const startedAt = new Date().toISOString();
      const start = performance.now();
      try {
        const session = await connectionManager.connect(node.connectionId);
        const res = await session.execute(sql);
        executionEngine.recordLog({
          connectionId: conn.id,
          connectionName: conn.name,
          database: node.database,
          sql,
          startedAt,
          durationMs: res.durationMs ?? Math.round((performance.now() - start) * 100) / 100,
          affectedRows: res.affectedRows,
          status: 'ok',
        });
        metadataCache.invalidate(node.connectionId);
        explorerProvider.refresh();
        void vscode.window.showInformationMessage(`DataGrid: Dropped database "${node.database}".`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        executionEngine.recordLog({
          connectionId: conn.id,
          connectionName: conn.name,
          database: node.database,
          sql,
          startedAt,
          durationMs: Math.round((performance.now() - start) * 100) / 100,
          status: 'error',
          error: message,
        });
        void vscode.window.showErrorMessage(`DataGrid: Failed to drop database — ${message}`);
      }
    }),

    vscode.commands.registerCommand('datagrid.createTable', (node?: ExplorerNode) => {
      const connectionId =
        node && 'connectionId' in node ? node.connectionId : undefined;
      const database = node && 'database' in node ? node.database : undefined;
      if (!connectionId || !database) return;
      TableDesignerPanel.open(context.extensionUri, connectionManager, registry, metadataCache, {
        mode: 'create',
        connectionId,
        database,
        onChanged: () => explorerProvider.refresh(),
        executionEngine,
      });
    }),

    vscode.commands.registerCommand('datagrid.modifyTable', (node?: ExplorerNode) => {
      if (node?.kind !== 'table') return;
      TableDesignerPanel.open(context.extensionUri, connectionManager, registry, metadataCache, {
        mode: 'edit',
        connectionId: node.connectionId,
        database: node.table.database,
        table: node.table.name,
        onChanged: (db, newTable, oldTable) => {
          explorerProvider.refresh();
          TableEditorPanel.notifyStructureChanged(node.connectionId, db, newTable, oldTable);
        },
        executionEngine,
      });
    }),

    vscode.commands.registerCommand('datagrid.truncateTable', async (node?: ExplorerNode) => {
      if (node?.kind !== 'table') return;
      const conn = connectionManager.getConnection(node.connectionId);
      if (!conn) return;
      if (conn.readOnly) {
        void vscode.window.showErrorMessage(`DataGrid: Connection "${conn.name}" is Read-Only.`);
        return;
      }
      const envTag = conn.environment === 'prod' ? ' [PRODUCTION]' : '';
      const choice = await vscode.window.showWarningMessage(
        `DataGrid${envTag}: TRUNCATE table "${node.table.database}.${node.table.name}" (removes all rows)?`,
        { modal: true },
        'Truncate'
      );
      if (choice !== 'Truncate') return;
      const sql = registry
        .get(conn.driver)
        .dialect.buildTruncateTableSql(node.table.database, node.table.name);
      const startedAt = new Date().toISOString();
      const start = performance.now();
      try {
        const session = await connectionManager.connect(node.connectionId);
        const res = await session.execute(sql);
        executionEngine.recordLog({
          connectionId: conn.id,
          connectionName: conn.name,
          database: node.table.database,
          sql,
          startedAt,
          durationMs: res.durationMs ?? Math.round((performance.now() - start) * 100) / 100,
          affectedRows: res.affectedRows,
          status: 'ok',
        });
        void vscode.window.showInformationMessage(
          `DataGrid: Truncated "${node.table.database}.${node.table.name}".`
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        executionEngine.recordLog({
          connectionId: conn.id,
          connectionName: conn.name,
          database: node.table.database,
          sql,
          startedAt,
          durationMs: Math.round((performance.now() - start) * 100) / 100,
          status: 'error',
          error: message,
        });
        void vscode.window.showErrorMessage(`DataGrid: Failed to truncate table — ${message}`);
      }
    }),

    vscode.commands.registerCommand('datagrid.dropTable', async (node?: ExplorerNode) => {
      if (node?.kind !== 'table') return;
      const conn = connectionManager.getConnection(node.connectionId);
      if (!conn) return;
      if (conn.readOnly) {
        void vscode.window.showErrorMessage(`DataGrid: Connection "${conn.name}" is Read-Only.`);
        return;
      }
      const envTag = conn.environment === 'prod' ? ' [PRODUCTION]' : '';
      const choice = await vscode.window.showWarningMessage(
        `DataGrid${envTag}: Permanently DROP table "${node.table.database}.${node.table.name}"?`,
        { modal: true },
        'Drop Table'
      );
      if (choice !== 'Drop Table') return;
      const sql = registry
        .get(conn.driver)
        .dialect.buildDropTableSql(node.table.database, node.table.name);
      const startedAt = new Date().toISOString();
      const start = performance.now();
      try {
        const session = await connectionManager.connect(node.connectionId);
        const res = await session.execute(sql);
        executionEngine.recordLog({
          connectionId: conn.id,
          connectionName: conn.name,
          database: node.table.database,
          sql,
          startedAt,
          durationMs: res.durationMs ?? Math.round((performance.now() - start) * 100) / 100,
          affectedRows: res.affectedRows,
          status: 'ok',
        });
        metadataCache.invalidate(node.connectionId, node.table.database);
        explorerProvider.refresh();
        void vscode.window.showInformationMessage(
          `DataGrid: Dropped table "${node.table.database}.${node.table.name}".`
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        executionEngine.recordLog({
          connectionId: conn.id,
          connectionName: conn.name,
          database: node.table.database,
          sql,
          startedAt,
          durationMs: Math.round((performance.now() - start) * 100) / 100,
          status: 'error',
          error: message,
        });
        void vscode.window.showErrorMessage(`DataGrid: Failed to drop table — ${message}`);
      }
    }),

    vscode.commands.registerCommand('datagrid.openTable', (node?: ExplorerNode) => {
      if (node?.kind !== 'table') {
        return;
      }
      TableEditorPanel.open(
        context.extensionUri,
        connectionManager,
        registry,
        node.connectionId,
        node.table.database,
        node.table.name,
        executionEngine
      );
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

    vscode.commands.registerCommand(
      'datagrid.newQueryConsole',
      async (node?: ExplorerNode | ConsoleTreeNode) => {
        const connectionId =
          node && 'kind' in node && node.kind === 'connection'
            ? node.connection.id
            : node && 'connectionId' in node
              ? node.connectionId
              : connectionManager.getActiveConnectionId();
        if (!connectionId) {
          void vscode.window.showWarningMessage(
            'DataGrid: Create or select a connection before opening a query console.'
          );
          return;
        }
        const connection = connectionManager.getConnection(connectionId);
        const database =
          node && 'kind' in node && node.kind === 'database'
            ? node.database
            : node && 'database' in node
              ? node.database
              : connection?.defaultDatabase;

        const filePath = await consoleManager.createConsole(connectionId, database);
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
        await vscode.window.showTextDocument(doc);
      }
    ),

    vscode.commands.registerCommand('datagrid.openDefaultConsole', async (node?: ExplorerNode) => {
      const connectionId =
        node?.kind === 'connection'
          ? node.connection.id
          : node && 'connectionId' in node
            ? node.connectionId
            : connectionManager.getActiveConnectionId();
      if (!connectionId) return;
      const database =
        node?.kind === 'database'
          ? node.database
          : node && 'database' in node
            ? node.database
            : undefined;
      const filePath = await consoleManager.openOrCreateDefaultConsole(connectionId, database);
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      await vscode.window.showTextDocument(doc);
    }),

    vscode.commands.registerCommand('datagrid.renameConsole', async (node?: ConsoleTreeNode) => {
      if (node?.kind !== 'console') return;
      const next = await vscode.window.showInputBox({
        prompt: 'Rename query console',
        value: node.entry.fileName,
      });
      if (!next?.trim() || next.trim() === node.entry.fileName) return;
      await consoleManager.renameConsole(node.entry.filePath, next.trim());
    }),

    vscode.commands.registerCommand('datagrid.deleteConsole', async (node?: ConsoleTreeNode) => {
      if (node?.kind !== 'console') return;
      const confirm = await vscode.window.showWarningMessage(
        `Delete query console "${node.entry.fileName}"?`,
        { modal: true },
        'Delete'
      );
      if (confirm === 'Delete') {
        await consoleManager.deleteConsole(node.entry.filePath);
      }
    }),

    vscode.commands.registerCommand(
      'datagrid.runStatementAtOffset',
      async (uriStr: string, offset: number) => {
        const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriStr);
        if (!doc) return;
        const editor = await vscode.window.showTextDocument(doc);
        const binding = consoleManager.resolveBinding(uriStr);
        if (!binding) return;
        const conn = connectionManager.getConnection(binding.connectionId);
        const dialect = registry.get(conn?.driver ?? 'mysql').dialect;
        const span = findStatementAtOffset(dialect, doc.getText(), offset);
        if (!span) return;
        await confirmAndRunStatements(
          connectionManager,
          consoleManager,
          executionEngine,
          resultsView,
          editor,
          [span.sql]
        );
      }
    ),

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
          const editor = vscode.window.activeTextEditor;
          if (editor?.document.languageId === 'sql') {
            const conn = connectionManager.getConnection(picked.id);
            consoleManager.bind(editor.document.uri.toString(), {
              connectionId: picked.id,
              database: conn?.defaultDatabase,
              txMode: 'auto',
              inTransaction: false,
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          void vscode.window.showErrorMessage(`DataGrid: Failed to connect — ${msg}`);
        }
      }
    }),

    vscode.commands.registerCommand('datagrid.selectConsoleConnection', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const connections = connectionManager.listConnections();
      const picked = await vscode.window.showQuickPick(
        connections.map((c) => ({
          label: c.name,
          description: `${c.host}:${c.port} · ${c.environment.toUpperCase()}`,
          id: c.id,
          defaultDatabase: c.defaultDatabase,
        })),
        { placeHolder: 'Bind this SQL console to a connection' }
      );
      if (picked) {
        consoleManager.bind(editor.document.uri.toString(), {
          connectionId: picked.id,
          database: picked.defaultDatabase,
          txMode: 'auto',
          inTransaction: false,
        });
      }
    }),

    vscode.commands.registerCommand('datagrid.selectConsoleDatabase', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const binding = consoleManager.resolveBinding(editor.document.uri.toString());
      if (!binding) {
        void vscode.window.showWarningMessage('DataGrid: Select a connection first.');
        return;
      }
      try {
        const session = await connectionManager.connect(binding.connectionId);
        const databases = await session.listDatabases();
        const picked = await vscode.window.showQuickPick(
          databases.map((d) => ({
            label: d.name,
            description: d.isSystem ? 'system' : undefined,
          })),
          { placeHolder: 'Select active database for this console' }
        );
        if (picked) {
          consoleManager.update(editor.document.uri.toString(), { database: picked.label });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`DataGrid: Failed to list databases — ${msg}`);
      }
    }),

    vscode.commands.registerCommand('datagrid.runStatement', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const binding = consoleManager.resolveBinding(editor.document.uri.toString());
      if (!binding) {
        void vscode.window.showWarningMessage('DataGrid: No connection selected.');
        return;
      }
      const conn = connectionManager.getConnection(binding.connectionId);
      const dialect = registry.get(conn?.driver ?? 'mysql').dialect;

      let statements: string[] = [];
      let flashRange: vscode.Range | undefined;
      if (!editor.selection.isEmpty) {
        const selectedText = editor.document.getText(editor.selection);
        const spans = dialect.splitStatements(selectedText);
        statements = spans.length > 0 ? spans.map((s) => s.sql) : [selectedText.trim()].filter(Boolean);
        flashRange = new vscode.Range(editor.selection.start, editor.selection.end);
      } else {
        const offset = editor.document.offsetAt(editor.selection.active);
        const span = findStatementAtOffset(dialect, editor.document.getText(), offset);
        if (span) {
          statements = [span.sql];
          flashRange = new vscode.Range(
            editor.document.positionAt(span.startOffset),
            editor.document.positionAt(span.endOffset)
          );
        }
      }
      if (statements.length === 0) {
        void vscode.window.showInformationMessage('DataGrid: No SQL statement found at cursor.');
        return;
      }
      if (flashRange) {
        flashExecutedRange(editor, flashRange);
      }
      try {
        await confirmAndRunStatements(
          connectionManager,
          consoleManager,
          executionEngine,
          resultsView,
          editor,
          statements
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`DataGrid: Execution failed — ${msg}`);
      }
    }),

    vscode.commands.registerCommand('datagrid.setConsoleLimit', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const picked = await vscode.window.showQuickPick(
        [
          { label: '100 rows / page', value: 100 },
          { label: '500 rows / page', value: 500 },
          { label: '1,000 rows / page', value: 1000 },
          { label: '5,000 rows / page', value: 5000 },
          { label: 'No Pagination (0 — fetch all)', value: 0 },
        ],
        { placeHolder: 'Select page size for automatic pagination in this console' }
      );
      if (!picked) return;
      consoleManager.update(editor.document.uri.toString(), { rowLimit: picked.value });
      void vscode.window.showInformationMessage(
        picked.value > 0
          ? `DataGrid: Console page size set to ${picked.value} rows.`
          : 'DataGrid: Console automatic pagination disabled.'
      );
    }),

    vscode.commands.registerCommand('datagrid.runAll', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const binding = consoleManager.resolveBinding(editor.document.uri.toString());
      if (!binding) {
        void vscode.window.showWarningMessage('DataGrid: No connection selected.');
        return;
      }
      const conn = connectionManager.getConnection(binding.connectionId);
      const dialect = registry.get(conn?.driver ?? 'mysql').dialect;
      const spans = dialect.splitStatements(editor.document.getText());
      if (spans.length === 0) {
        return;
      }
      try {
        await confirmAndRunStatements(
          connectionManager,
          consoleManager,
          executionEngine,
          resultsView,
          editor,
          spans.map((s) => s.sql)
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`DataGrid: Execution failed — ${msg}`);
      }
    }),

    vscode.commands.registerCommand('datagrid.filterDatabases', async (node?: ExplorerNode) => {
      if (node?.kind !== 'connection') {
        return;
      }
      const conn = connectionManager.getConnection(node.connection.id);
      if (!conn) return;
      try {
        const session = await connectionManager.connect(conn.id);
        const allDbs = await session.listDatabases();
        const existingSet =
          conn.visibleDatabases && conn.visibleDatabases.length > 0
            ? new Set(conn.visibleDatabases)
            : undefined;
        const picked = await vscode.window.showQuickPick(
          allDbs.map((db) => ({
            label: db.name,
            description: db.isSystem ? 'system' : undefined,
            picked: existingSet
              ? existingSet.has(db.name)
              : !(conn.hideSystemDatabases && db.isSystem),
          })),
          {
            canPickMany: true,
            placeHolder: 'Select databases to show in Explorer (select all to clear filter)',
          }
        );
        if (!picked) return;
        const visibleDatabases =
          picked.length === 0 || picked.length === allDbs.length
            ? undefined
            : picked.map((p) => p.label);
        await connectionManager.saveConnection({ ...conn, visibleDatabases });
        explorerProvider.refresh(node);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`DataGrid: Failed to filter databases — ${msg}`);
      }
    }),

    vscode.commands.registerCommand('datagrid.formatSql', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const doc = editor.document;
      const hasSel = !editor.selection.isEmpty;
      const range = hasSel
        ? new vscode.Range(editor.selection.start, editor.selection.end)
        : new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
      const original = doc.getText(range);
      const formatted = formatMySql(original, { indentSize: 2 });
      if (formatted === original) return;
      await editor.edit((builder) => {
        builder.replace(range, formatted);
      });
    }),

    vscode.commands.registerCommand('datagrid.explainStatement', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const binding = consoleManager.resolveBinding(editor.document.uri.toString());
      if (!binding) return;
      const conn = connectionManager.getConnection(binding.connectionId);
      const dialect = registry.get(conn?.driver ?? 'mysql').dialect;
      const sql = !editor.selection.isEmpty
        ? editor.document.getText(editor.selection).trim()
        : findStatementAtOffset(
            dialect,
            editor.document.getText(),
            editor.document.offsetAt(editor.selection.active)
          )?.sql;
      if (!sql) return;
      await resultsView.reveal();
      await executionEngine.executeExplain(binding, sql, false);
    }),

    vscode.commands.registerCommand('datagrid.explainAnalyzeStatement', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const binding = consoleManager.resolveBinding(editor.document.uri.toString());
      if (!binding) return;
      const conn = connectionManager.getConnection(binding.connectionId);
      if (!conn) return;
      const dialect = registry.get(conn.driver).dialect;
      const sql = !editor.selection.isEmpty
        ? editor.document.getText(editor.selection).trim()
        : findStatementAtOffset(
            dialect,
            editor.document.getText(),
            editor.document.offsetAt(editor.selection.active)
          )?.sql;
      if (!sql) return;
      if (conn.readOnly && isMutatingStatement(sql)) {
        void vscode.window.showErrorMessage(
          `DataGrid: Connection "${conn.name}" is Read-Only. EXPLAIN ANALYZE on mutating statements is blocked.`
        );
        return;
      }
      await resultsView.reveal();
      await executionEngine.executeExplain(binding, sql, true);
    }),

    vscode.commands.registerCommand('datagrid.cancelQuery', async () => {
      const activeId = executionEngine.getState().activeTabId;
      if (activeId) {
        await executionEngine.cancelTab(activeId);
      }
    }),

    vscode.commands.registerCommand('datagrid.toggleTransactionMode', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const uri = editor.document.uri.toString();
      const binding = consoleManager.resolveBinding(uri);
      if (!binding) return;
      const nextMode = binding.txMode === 'auto' ? 'manual' : 'auto';
      consoleManager.update(uri, { txMode: nextMode });
      void vscode.window.showInformationMessage(
        `DataGrid: Transaction mode set to ${nextMode === 'manual' ? 'Manual (BEGIN / COMMIT / ROLLBACK)' : 'Auto-Commit'}.`
      );
    }),

    vscode.commands.registerCommand('datagrid.commitTransaction', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const uri = editor.document.uri.toString();
      const binding = consoleManager.resolveBinding(uri);
      if (!binding) return;
      const session = connectionManager.getSession(binding.connectionId);
      if (!session) return;
      await session.commit();
      consoleManager.update(uri, { inTransaction: false });
      void vscode.window.showInformationMessage('DataGrid: Transaction committed.');
    }),

    vscode.commands.registerCommand('datagrid.rollbackTransaction', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const uri = editor.document.uri.toString();
      const binding = consoleManager.resolveBinding(uri);
      if (!binding) return;
      const session = connectionManager.getSession(binding.connectionId);
      if (!session) return;
      await session.rollback();
      consoleManager.update(uri, { inTransaction: false });
      void vscode.window.showInformationMessage('DataGrid: Transaction rolled back.');
    })
  );
}

export async function deactivate(): Promise<void> {
  if (activeManager) {
    await activeManager.dispose();
    activeManager = undefined;
  }
}
