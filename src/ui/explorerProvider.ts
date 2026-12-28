import * as vscode from 'vscode';
import type {
  ColumnInfo,
  ConnectionConfig,
  DatabaseNode,
  DbObjectRef,
  ForeignKeyInfo,
  IndexInfo,
  RoutineNode,
  TableDetails,
  TableNode,
  ViewNode,
} from '../../shared/models.js';
import type { ConnectionManager } from '../core/connectionManager.js';

export function filterVisibleDatabases(
  databases: DatabaseNode[],
  config: ConnectionConfig | undefined
): DatabaseNode[] {
  if (!config) {
    return databases;
  }
  const hasAllowList =
    Array.isArray(config.visibleDatabases) && config.visibleDatabases.length > 0;
  const allowSet = hasAllowList ? new Set(config.visibleDatabases) : undefined;

  return databases.filter((db) => {
    if (allowSet) {
      return allowSet.has(db.name);
    }
    if (config.hideSystemDatabases && db.isSystem) {
      return false;
    }
    return true;
  });
}

export type ExplorerFolderKind =
  | 'tables'
  | 'views'
  | 'routines'
  | 'columns'
  | 'indexes'
  | 'foreignKeys';

export type ExplorerNode =
  | { kind: 'connection'; connection: ConnectionConfig }
  | { kind: 'database'; connectionId: string; database: string; isSystem: boolean }
  | {
      kind: 'folder';
      connectionId: string;
      database: string;
      table?: string;
      folderKind: ExplorerFolderKind;
    }
  | { kind: 'table'; connectionId: string; table: TableNode }
  | { kind: 'view'; connectionId: string; view: ViewNode }
  | { kind: 'routine'; connectionId: string; routine: RoutineNode }
  | { kind: 'column'; connectionId: string; database: string; table: string; column: ColumnInfo }
  | { kind: 'index'; connectionId: string; database: string; table: string; index: IndexInfo }
  | { kind: 'foreignKey'; connectionId: string; database: string; table: string; fk: ForeignKeyInfo };

export function explorerNodeToObjectRef(node: ExplorerNode): DbObjectRef | undefined {
  switch (node.kind) {
    case 'table':
      return { type: 'table', database: node.table.database, name: node.table.name };
    case 'view':
      return { type: 'view', database: node.view.database, name: node.view.name };
    case 'routine':
      return { type: node.routine.type, database: node.routine.database, name: node.routine.name };
    default:
      return undefined;
  }
}

function envThemeColor(env: ConnectionConfig['environment']): vscode.ThemeColor | undefined {
  switch (env) {
    case 'prod':
      return new vscode.ThemeColor('charts.red');
    case 'staging':
      return new vscode.ThemeColor('charts.orange');
    case 'dev':
      return new vscode.ThemeColor('charts.blue');
    case 'local':
      return new vscode.ThemeColor('charts.green');
  }
}

function formatColumnIndexSummary(column: ColumnInfo): string {
  if (column.indexes.length === 0) {
    return '';
  }
  return column.indexes
    .map((ref) => {
      if (ref.isPrimary) {
        return ref.totalColumnsInIndex > 1
          ? `PK (${ref.seqInIndex}/${ref.totalColumnsInIndex})`
          : 'PK';
      }
      const prefix = ref.isUnique ? 'UQ' : 'IDX';
      return ref.totalColumnsInIndex > 1
        ? `${prefix} ${ref.indexName} (${ref.seqInIndex}/${ref.totalColumnsInIndex})`
        : `${prefix} ${ref.indexName}`;
    })
    .join(', ');
}

export class DatabaseExplorerProvider implements vscode.TreeDataProvider<ExplorerNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<ExplorerNode | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private readonly tableDetailsCache = new Map<string, TableDetails>();
  private readonly connectionSubscription: { dispose(): void };

  constructor(private readonly connectionManager: ConnectionManager) {
    this.connectionSubscription = connectionManager.onDidChange(() => {
      this._onDidChangeTreeData.fire();
    });
  }

  private tableCacheKey(connectionId: string, database: string, table: string): string {
    return `${connectionId}::${database}::${table}`;
  }

  refresh(node?: ExplorerNode): void {
    if (!node) {
      this.tableDetailsCache.clear();
      this._onDidChangeTreeData.fire();
      return;
    }

    if (node.kind === 'connection') {
      const prefix = `${node.connection.id}::`;
      for (const key of this.tableDetailsCache.keys()) {
        if (key.startsWith(prefix)) {
          this.tableDetailsCache.delete(key);
        }
      }
    } else if (node.kind === 'database') {
      const prefix = `${node.connectionId}::${node.database}::`;
      for (const key of this.tableDetailsCache.keys()) {
        if (key.startsWith(prefix)) {
          this.tableDetailsCache.delete(key);
        }
      }
    } else if (node.kind === 'table') {
      this.tableDetailsCache.delete(
        this.tableCacheKey(node.connectionId, node.table.database, node.table.name)
      );
    } else if (node.kind === 'folder' && node.table) {
      this.tableDetailsCache.delete(
        this.tableCacheKey(node.connectionId, node.database, node.table)
      );
    }

    this._onDidChangeTreeData.fire(node);
  }

  getTreeItem(node: ExplorerNode): vscode.TreeItem {
    switch (node.kind) {
      case 'connection': {
        const c = node.connection;
        const connected = this.connectionManager.isConnected(c.id);
        const item = new vscode.TreeItem(
          c.name,
          connected
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed
        );
        const tags: string[] = [c.environment.toUpperCase()];
        if (c.ssh.enabled) {
          tags.push('SSH');
        }
        if (c.readOnly) {
          tags.push('RO');
        }
        item.description = `${c.host}:${c.port} · ${tags.join(' ')}`;
        item.contextValue = connected ? 'connection:connected' : 'connection:disconnected';
        item.iconPath = new vscode.ThemeIcon(
          connected ? 'plug' : 'database',
          envThemeColor(c.environment)
        );
        const tooltip = new vscode.MarkdownString();
        tooltip.appendMarkdown(`**${c.name}** (${c.driver.toUpperCase()})\n\n`);
        tooltip.appendMarkdown(`- Endpoint: \`${c.username}@${c.host}:${c.port}\`\n`);
        if (c.defaultDatabase) {
          tooltip.appendMarkdown(`- Default DB: \`${c.defaultDatabase}\`\n`);
        }
        if (c.ssh.enabled) {
          tooltip.appendMarkdown(`- SSH Tunnel: \`${c.ssh.username}@${c.ssh.host}:${c.ssh.port}\`\n`);
        }
        tooltip.appendMarkdown(`- SSL Mode: \`${c.ssl.mode}\`\n`);
        tooltip.appendMarkdown(`- Status: **${connected ? 'Connected' : 'Disconnected'}**\n`);
        item.tooltip = tooltip;
        return item;
      }

      case 'database': {
        const item = new vscode.TreeItem(
          node.database,
          vscode.TreeItemCollapsibleState.Collapsed
        );
        item.contextValue = 'database';
        item.iconPath = new vscode.ThemeIcon(
          'database',
          node.isSystem ? new vscode.ThemeColor('disabledForeground') : undefined
        );
        if (node.isSystem) {
          item.description = 'system';
        }
        return item;
      }

      case 'folder': {
        const labels: Record<ExplorerFolderKind, string> = {
          tables: 'Tables',
          views: 'Views',
          routines: 'Routines',
          columns: 'Columns',
          indexes: 'Indexes',
          foreignKeys: 'Foreign Keys',
        };
        const icons: Record<ExplorerFolderKind, string> = {
          tables: 'table',
          views: 'eye',
          routines: 'symbol-method',
          columns: 'symbol-field',
          indexes: 'key',
          foreignKeys: 'references',
        };
        const item = new vscode.TreeItem(
          labels[node.folderKind],
          vscode.TreeItemCollapsibleState.Collapsed
        );
        item.contextValue = `folder:${node.folderKind}`;
        item.iconPath = new vscode.ThemeIcon(icons[node.folderKind]);
        return item;
      }

      case 'table': {
        const item = new vscode.TreeItem(
          node.table.name,
          vscode.TreeItemCollapsibleState.Collapsed
        );
        item.contextValue = 'table';
        item.iconPath = new vscode.ThemeIcon('table');
        item.command = {
          command: 'datagrid.openTable',
          title: 'Open Table',
          arguments: [node],
        };
        const parts: string[] = [];
        if (node.table.engine) {
          parts.push(node.table.engine);
        }
        if (node.table.rowCountEstimate !== undefined) {
          parts.push(`~${node.table.rowCountEstimate.toLocaleString()} rows`);
        }
        item.description = parts.join(' · ');
        const tip = new vscode.MarkdownString();
        tip.appendMarkdown(`**Table** \`${node.table.database}.${node.table.name}\`\n`);
        if (node.table.comment) {
          tip.appendMarkdown(`\n${node.table.comment}\n`);
        }
        item.tooltip = tip;
        return item;
      }

      case 'view': {
        const item = new vscode.TreeItem(
          node.view.name,
          vscode.TreeItemCollapsibleState.None
        );
        item.contextValue = 'view';
        item.iconPath = new vscode.ThemeIcon('eye');
        item.tooltip = `View ${node.view.database}.${node.view.name}`;
        return item;
      }

      case 'routine': {
        const item = new vscode.TreeItem(
          node.routine.name,
          vscode.TreeItemCollapsibleState.None
        );
        item.contextValue = 'routine';
        item.description = node.routine.type;
        item.iconPath = new vscode.ThemeIcon(
          node.routine.type === 'function' ? 'symbol-function' : 'symbol-method'
        );
        item.tooltip = node.routine.comment
          ? `${node.routine.type} ${node.routine.database}.${node.routine.name}\n\n${node.routine.comment}`
          : `${node.routine.type} ${node.routine.database}.${node.routine.name}`;
        return item;
      }

      case 'column': {
        const col = node.column;
        const item = new vscode.TreeItem(
          col.name,
          vscode.TreeItemCollapsibleState.None
        );
        item.contextValue = 'column';
        const hasUnique = col.indexes.some((i) => i.isUnique && !i.isPrimary);
        const iconName = col.isPrimaryKey
          ? 'key'
          : hasUnique
            ? 'star-empty'
            : 'symbol-field';
        item.iconPath = new vscode.ThemeIcon(
          iconName,
          col.isPrimaryKey ? new vscode.ThemeColor('charts.yellow') : undefined
        );

        const idxSummary = formatColumnIndexSummary(col);
        const nullDot = col.nullable ? '○' : '●';
        const nullLabel = col.nullable ? 'NULL' : 'NOT NULL';
        item.description = idxSummary
          ? `${nullDot} ${col.nativeType} · ${idxSummary}`
          : `${nullDot} ${col.nativeType}`;

        const tip = new vscode.MarkdownString();
        tip.appendMarkdown(`**\`${col.name}\`** \`${col.nativeType}\` ${nullLabel}\n\n`);
        if (col.defaultValue !== null) {
          tip.appendMarkdown(`- Default: \`${col.defaultValue}\`\n`);
        }
        if (col.extra) {
          tip.appendMarkdown(`- Extra: \`${col.extra}\`\n`);
        }
        if (col.indexes.length > 0) {
          tip.appendMarkdown(`\n**Indexes covering this column:**\n`);
          for (const idx of col.indexes) {
            const kind = idx.isPrimary ? 'PRIMARY' : idx.isUnique ? 'UNIQUE' : idx.indexType;
            tip.appendMarkdown(
              `- \`${idx.indexName}\` (${kind}, pos ${idx.seqInIndex}/${idx.totalColumnsInIndex})\n`
            );
          }
        }
        if (col.comment) {
          tip.appendMarkdown(`\n_${col.comment}_\n`);
        }
        item.tooltip = tip;
        return item;
      }

      case 'index': {
        const idx = node.index;
        const item = new vscode.TreeItem(
          idx.name,
          vscode.TreeItemCollapsibleState.None
        );
        item.contextValue = 'index';
        item.iconPath = new vscode.ThemeIcon(
          idx.isPrimary ? 'key' : idx.isUnique ? 'shield' : 'list-ordered'
        );
        const colNames = idx.columns.map((c) => c.columnName).join(', ');
        const tag = idx.isPrimary ? 'PK' : idx.isUnique ? 'UNIQUE' : idx.type;
        item.description = `(${colNames}) · ${tag}`;
        return item;
      }

      case 'foreignKey': {
        const fk = node.fk;
        const item = new vscode.TreeItem(
          fk.name,
          vscode.TreeItemCollapsibleState.None
        );
        item.contextValue = 'foreignKey';
        item.iconPath = new vscode.ThemeIcon('references');
        item.description = `${fk.columnName} → ${fk.referencedTable}.${fk.referencedColumn}`;
        item.tooltip = `ON UPDATE ${fk.onUpdate} · ON DELETE ${fk.onDelete}`;
        return item;
      }
    }
  }

  async getChildren(element?: ExplorerNode): Promise<ExplorerNode[]> {
    if (!element) {
      return this.connectionManager
        .listConnections()
        .map((connection) => ({ kind: 'connection', connection }));
    }

    try {
      switch (element.kind) {
        case 'connection': {
          const id = element.connection.id;
          let session = this.connectionManager.getSession(id);
          if (!session) {
            session = await vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `Connecting to ${element.connection.name}...`,
              },
              () => this.connectionManager.connect(id)
            );
          }
          const databases = await session.listDatabases();
          const filtered = filterVisibleDatabases(
            databases,
            this.connectionManager.getConnection(id) ?? element.connection
          );
          return filtered.map((db) => ({
            kind: 'database',
            connectionId: id,
            database: db.name,
            isSystem: db.isSystem,
          }));
        }

        case 'database': {
          return [
            { kind: 'folder', connectionId: element.connectionId, database: element.database, folderKind: 'tables' },
            { kind: 'folder', connectionId: element.connectionId, database: element.database, folderKind: 'views' },
            { kind: 'folder', connectionId: element.connectionId, database: element.database, folderKind: 'routines' },
          ];
        }

        case 'table': {
          return [
            {
              kind: 'folder',
              connectionId: element.connectionId,
              database: element.table.database,
              table: element.table.name,
              folderKind: 'columns',
            },
            {
              kind: 'folder',
              connectionId: element.connectionId,
              database: element.table.database,
              table: element.table.name,
              folderKind: 'indexes',
            },
            {
              kind: 'folder',
              connectionId: element.connectionId,
              database: element.table.database,
              table: element.table.name,
              folderKind: 'foreignKeys',
            },
          ];
        }

        case 'folder': {
          const session = this.connectionManager.getSession(element.connectionId);
          if (!session) {
            return [];
          }

          if (element.folderKind === 'tables') {
            const tables = await session.listTables(element.database);
            return tables.map((table) => ({
              kind: 'table',
              connectionId: element.connectionId,
              table,
            }));
          }

          if (element.folderKind === 'views') {
            const views = await session.listViews(element.database);
            return views.map((view) => ({
              kind: 'view',
              connectionId: element.connectionId,
              view,
            }));
          }

          if (element.folderKind === 'routines') {
            const routines = await session.listRoutines(element.database);
            return routines.map((routine) => ({
              kind: 'routine',
              connectionId: element.connectionId,
              routine,
            }));
          }

          if (element.table) {
            const key = this.tableCacheKey(element.connectionId, element.database, element.table);
            let details = this.tableDetailsCache.get(key);
            if (!details) {
              details = await session.getTableDetails(element.database, element.table);
              this.tableDetailsCache.set(key, details);
            }

            if (element.folderKind === 'columns') {
              return details.columns.map((column) => ({
                kind: 'column',
                connectionId: element.connectionId,
                database: element.database,
                table: element.table!,
                column,
              }));
            }
            if (element.folderKind === 'indexes') {
              return details.indexes.map((index) => ({
                kind: 'index',
                connectionId: element.connectionId,
                database: element.database,
                table: element.table!,
                index,
              }));
            }
            if (element.folderKind === 'foreignKeys') {
              return details.foreignKeys.map((fk) => ({
                kind: 'foreignKey',
                connectionId: element.connectionId,
                database: element.database,
                table: element.table!,
                fk,
              }));
            }
          }

          return [];
        }

        default:
          return [];
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`DataGrid: ${msg}`);
      return [];
    }
  }

  dispose(): void {
    this.connectionSubscription.dispose();
    this._onDidChangeTreeData.dispose();
  }
}
