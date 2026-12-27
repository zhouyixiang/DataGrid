import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { TableDesignDraft, TableDetails } from '../../shared/models.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import type { ExecutionEngine } from '../core/executionEngine.js';
import type { MetadataCache } from '../core/metadataCache.js';
import { WebviewRpcHost } from '../core/webviewRpc.js';
import type { DriverRegistry } from '../drivers/registry.js';

function createNonce(): string {
  return randomBytes(16).toString('base64');
}

export interface TableDesignerOptions {
  mode: 'create' | 'edit';
  connectionId: string;
  database: string;
  table?: string;
  onChanged: (database: string, table: string, oldTable?: string) => void;
  executionEngine?: ExecutionEngine;
}

export class TableDesignerPanel {
  private static readonly panels = new Map<string, TableDesignerPanel>();

  private readonly panel: vscode.WebviewPanel;
  private readonly rpc: WebviewRpcHost;
  private originalDetails: TableDetails | undefined;

  private constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly connectionManager: ConnectionManager,
    private readonly registry: DriverRegistry,
    private readonly metadataCache: MetadataCache,
    private readonly opts: TableDesignerOptions,
    private readonly panelKey: string
  ) {
    const title =
      opts.mode === 'create'
        ? `New Table (${opts.database})`
        : `Modify Table: ${opts.table} (${opts.database})`;

    this.panel = vscode.window.createWebviewPanel(
      'datagrid.tableDesigner',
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
    this.panel.webview.html = this.buildHtml(this.panel.webview);

    this.panel.onDidDispose(() => {
      TableDesignerPanel.panels.delete(this.panelKey);
      this.rpc.dispose();
    });
  }

  static open(
    extensionUri: vscode.Uri,
    connectionManager: ConnectionManager,
    registry: DriverRegistry,
    metadataCache: MetadataCache,
    opts: TableDesignerOptions
  ): TableDesignerPanel {
    const key = `${opts.connectionId}::${opts.database}::${opts.mode === 'create' ? '__new__' : opts.table}`;
    const existing = TableDesignerPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Active);
      return existing;
    }
    const created = new TableDesignerPanel(
      extensionUri,
      connectionManager,
      registry,
      metadataCache,
      opts,
      key
    );
    TableDesignerPanel.panels.set(key, created);
    return created;
  }

  private getDriver() {
    const conn = this.connectionManager.getConnection(this.opts.connectionId);
    if (!conn) throw new Error('Connection no longer exists.');
    return { conn, driver: this.registry.get(conn.driver) };
  }

  private registerHandlers(): void {
    this.rpc.handle('designer/getInitialState', async () => {
      const { conn } = this.getDriver();
      const session = await this.connectionManager.connect(this.opts.connectionId);
      const tables = await session.listTables(this.opts.database);
      const availableTables = tables.map((t) => t.name);

      let draft: TableDesignDraft;
      if (this.opts.mode === 'edit' && this.opts.table) {
        const details = await session.getTableDetails(this.opts.database, this.opts.table);
        this.originalDetails = details;
        draft = {
          database: this.opts.database,
          originalTableName: details.table,
          tableName: details.table,
          engine: details.engine ?? 'InnoDB',
          collation: details.collation ?? '',
          comment: details.comment ?? '',
          columns: details.columns.map((c, i) => ({
            id: `c-${i}-${c.name}`,
            originalName: c.name,
            name: c.name,
            type: c.nativeType,
            nullable: c.nullable,
            defaultValue: c.defaultValue,
            isPrimaryKey: c.isPrimaryKey,
            isAutoIncrement: c.isAutoIncrement,
            comment: c.comment ?? '',
          })),
          indexes: details.indexes
            .filter((idx) => !idx.isPrimary)
            .map((idx, i) => ({
              id: `i-${i}-${idx.name}`,
              originalName: idx.name,
              name: idx.name,
              isUnique: idx.isUnique,
              type: idx.type,
              columns: idx.columns.map((col) => ({
                columnName: col.columnName,
                subPart: col.subPart,
              })),
              comment: idx.comment ?? '',
            })),
          foreignKeys: details.foreignKeys.map((fk, i) => ({
            id: `fk-${i}-${fk.name}`,
            originalName: fk.name,
            name: fk.name,
            columnName: fk.columnName,
            referencedDatabase: fk.referencedDatabase,
            referencedTable: fk.referencedTable,
            referencedColumn: fk.referencedColumn,
            onUpdate: fk.onUpdate,
            onDelete: fk.onDelete,
          })),
        };
      } else {
        draft = {
          database: this.opts.database,
          tableName: 'new_table',
          engine: 'InnoDB',
          charset: 'utf8mb4',
          collation: 'utf8mb4_0900_ai_ci',
          comment: '',
          columns: [
            {
              id: 'c-init-id',
              name: 'id',
              type: 'bigint unsigned',
              nullable: false,
              defaultValue: null,
              isPrimaryKey: true,
              isAutoIncrement: true,
              comment: '',
            },
          ],
          indexes: [],
          foreignKeys: [],
        };
      }

      return {
        mode: this.opts.mode,
        connectionName: conn.name,
        readOnly: conn.readOnly,
        draft,
        availableTables,
      };
    });

    this.rpc.handle<{ database: string; table: string }, { columns: string[] }>(
      'designer/listTableColumns',
      async ({ database, table }) => {
        const session = await this.connectionManager.connect(this.opts.connectionId);
        const det = await session.getTableDetails(database, table);
        return { columns: det.columns.map((c) => c.name) };
      }
    );

    this.rpc.handle<{ draft: TableDesignDraft }, { sql: string }>(
      'designer/previewSql',
      ({ draft }) => {
        const { driver } = this.getDriver();
        if (this.opts.mode === 'create' || !this.originalDetails) {
          return { sql: driver.dialect.buildCreateTableSql(draft) };
        }
        const stmts = driver.dialect.buildAlterTableSql(this.originalDetails, draft);
        return { sql: stmts.join('\n\n') };
      }
    );

    this.rpc.handle<{ draft: TableDesignDraft }, { ok: boolean }>(
      'designer/execute',
      async ({ draft }) => {
        const { conn, driver } = this.getDriver();
        if (conn.readOnly) {
          throw new Error('This connection is Read-Only. DDL execution is blocked.');
        }
        if (!draft.tableName.trim()) {
          throw new Error('Table name is required.');
        }
        if (draft.columns.filter((c) => c.name.trim() && c.type.trim()).length === 0) {
          throw new Error('At least one valid column is required.');
        }

        const session = await this.connectionManager.connect(this.opts.connectionId);
        const execLogged = async (sql: string) => {
          const startedAt = new Date().toISOString();
          const start = performance.now();
          try {
            const res = await session.execute(sql);
            this.opts.executionEngine?.recordLog({
              connectionId: conn.id,
              connectionName: conn.name,
              database: this.opts.database,
              sql,
              startedAt,
              durationMs: res.durationMs ?? Math.round((performance.now() - start) * 100) / 100,
              affectedRows: res.affectedRows,
              status: 'ok',
            });
          } catch (err) {
            this.opts.executionEngine?.recordLog({
              connectionId: conn.id,
              connectionName: conn.name,
              database: this.opts.database,
              sql,
              startedAt,
              durationMs: Math.round((performance.now() - start) * 100) / 100,
              status: 'error',
              error: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
        };

        if (this.opts.mode === 'create' || !this.originalDetails) {
          const sql = driver.dialect.buildCreateTableSql(draft);
          await execLogged(sql);
          this.metadataCache.invalidate(this.opts.connectionId, this.opts.database);
          this.opts.onChanged(this.opts.database, draft.tableName.trim());
          void vscode.window.showInformationMessage(
            `DataGrid: Created table "${draft.database}.${draft.tableName.trim()}".`
          );
          this.panel.dispose();
          return { ok: true };
        }

        const stmts = driver.dialect.buildAlterTableSql(this.originalDetails, draft);
        if (stmts.length === 0) {
          void vscode.window.showInformationMessage('DataGrid: No changes to apply.');
          return { ok: true };
        }
        for (const sql of stmts) {
          await execLogged(sql);
        }
        const oldName = this.originalDetails.table;
        const newName = draft.tableName.trim();
        this.metadataCache.invalidate(this.opts.connectionId, this.opts.database);
        this.opts.onChanged(this.opts.database, newName, oldName);
        void vscode.window.showInformationMessage(
          `DataGrid: Altered table "${draft.database}.${newName}".`
        );
        this.panel.dispose();
        return { ok: true };
      }
    );

    this.rpc.handle<{ sql: string }, void>('designer/openInConsole', async ({ sql }) => {
      const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: `${sql}\n` });
      await vscode.window.showTextDocument(doc);
    });

    this.rpc.handle('designer/cancel', () => {
      this.panel.dispose();
    });
  }

  private resolveStylesheetUri(webview: vscode.Webview): vscode.Uri | undefined {
    const webviewDir = path.join(this.extensionUri.fsPath, 'dist', 'webview');
    if (!existsSync(webviewDir)) return undefined;
    const files = readdirSync(webviewDir);
    const cssFile = files.find((f) => f === 'style.css') ?? files.find((f) => f.endsWith('.css'));
    return cssFile
      ? webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', cssFile))
      : undefined;
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = createNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'tableDesigner.js')
    );
    const styleUri = this.resolveStylesheetUri(webview);
    const styleTag = styleUri ? `<link rel="stylesheet" href="${styleUri.toString()}" />` : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource}; img-src ${webview.cspSource} data:;" />
  <title>Table Designer — DataGrid</title>
  ${styleTag}
</head>
<body class="dg-fullpage">
  <div id="app"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}
