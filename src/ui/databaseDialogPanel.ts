import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { DatabaseSpec } from '../../shared/models.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import type { ExecutionEngine } from '../core/executionEngine.js';
import type { MetadataCache } from '../core/metadataCache.js';
import { WebviewRpcHost } from '../core/webviewRpc.js';
import type { DriverRegistry } from '../drivers/registry.js';

function createNonce(): string {
  return randomBytes(16).toString('base64');
}

export interface DatabaseDialogOptions {
  mode: 'create' | 'edit';
  connectionId: string;
  database?: string;
  onChanged: () => void;
  executionEngine?: ExecutionEngine;
}

const FALLBACK_CHARSETS = ['utf8mb4', 'utf8mb3', 'latin1', 'ascii', 'binary'];
const FALLBACK_COLLATIONS = [
  { name: 'utf8mb4_0900_ai_ci', charset: 'utf8mb4' },
  { name: 'utf8mb4_general_ci', charset: 'utf8mb4' },
  { name: 'utf8mb4_unicode_ci', charset: 'utf8mb4' },
  { name: 'utf8mb4_bin', charset: 'utf8mb4' },
  { name: 'utf8mb3_general_ci', charset: 'utf8mb3' },
  { name: 'latin1_swedish_ci', charset: 'latin1' },
  { name: 'ascii_general_ci', charset: 'ascii' },
  { name: 'binary', charset: 'binary' },
];

export class DatabaseDialogPanel {
  private readonly panel: vscode.WebviewPanel;
  private readonly rpc: WebviewRpcHost;

  private constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly connectionManager: ConnectionManager,
    private readonly registry: DriverRegistry,
    private readonly metadataCache: MetadataCache,
    private readonly opts: DatabaseDialogOptions
  ) {
    const title =
      opts.mode === 'create'
        ? 'New Database — DataGrid'
        : `Modify Database: ${opts.database} — DataGrid`;
    this.panel = vscode.window.createWebviewPanel(
      'datagrid.databaseDialog',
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
      this.rpc.dispose();
    });
  }

  static open(
    extensionUri: vscode.Uri,
    connectionManager: ConnectionManager,
    registry: DriverRegistry,
    metadataCache: MetadataCache,
    opts: DatabaseDialogOptions
  ): DatabaseDialogPanel {
    return new DatabaseDialogPanel(extensionUri, connectionManager, registry, metadataCache, opts);
  }

  private getDriver() {
    const conn = this.connectionManager.getConnection(this.opts.connectionId);
    if (!conn) throw new Error('Connection no longer exists.');
    return { conn, driver: this.registry.get(conn.driver) };
  }

  private registerHandlers(): void {
    this.rpc.handle('db/getInitialState', async () => {
      const { conn } = this.getDriver();
      const session = await this.connectionManager.connect(this.opts.connectionId);

      let charsets = FALLBACK_CHARSETS;
      let collations = FALLBACK_COLLATIONS;
      try {
        const csRes = await session.execute(
          'SELECT CHARACTER_SET_NAME FROM information_schema.CHARACTER_SETS ORDER BY CHARACTER_SET_NAME'
        );
        const colRes = await session.execute(
          'SELECT COLLATION_NAME, CHARACTER_SET_NAME FROM information_schema.COLLATIONS ORDER BY COLLATION_NAME'
        );
        if (csRes.rows.length > 0) {
          charsets = csRes.rows
            .map((r) => (r[0] && r[0].kind !== 'null' && r[0].kind !== 'binary' ? r[0].value : ''))
            .filter(Boolean);
        }
        if (colRes.rows.length > 0) {
          collations = colRes.rows
            .map((r) => ({
              name: r[0] && r[0].kind !== 'null' && r[0].kind !== 'binary' ? r[0].value : '',
              charset: r[1] && r[1].kind !== 'null' && r[1].kind !== 'binary' ? r[1].value : '',
            }))
            .filter((c) => Boolean(c.name));
        }
      } catch {
        // Use fallback lists
      }

      let spec: DatabaseSpec = {
        name: this.opts.database ?? '',
        charset: 'utf8mb4',
        collation: 'utf8mb4_0900_ai_ci',
      };

      if (this.opts.mode === 'edit' && this.opts.database) {
        const dbs = await session.listDatabases();
        const found = dbs.find((d) => d.name === this.opts.database);
        if (found) {
          spec = {
            name: found.name,
            charset: found.charset ?? 'utf8mb4',
            collation: found.collation ?? '',
          };
        }
      }

      return {
        mode: this.opts.mode,
        connectionName: conn.name,
        readOnly: conn.readOnly,
        spec,
        charsets,
        collations,
      };
    });

    this.rpc.handle<{ spec: DatabaseSpec }, { sql: string }>('db/previewSql', ({ spec }) => {
      const { driver } = this.getDriver();
      const sql =
        this.opts.mode === 'create'
          ? driver.dialect.buildCreateDatabaseSql(spec)
          : driver.dialect.buildAlterDatabaseSql(spec);
      return { sql };
    });

    this.rpc.handle<{ spec: DatabaseSpec }, { ok: boolean }>('db/execute', async ({ spec }) => {
      const { conn, driver } = this.getDriver();
      if (conn.readOnly) {
        throw new Error('This connection is Read-Only. DDL execution is blocked.');
      }
      if (!spec.name.trim()) {
        throw new Error('Database name is required.');
      }
      const sql =
        this.opts.mode === 'create'
          ? driver.dialect.buildCreateDatabaseSql(spec)
          : driver.dialect.buildAlterDatabaseSql(spec);
      const session = await this.connectionManager.connect(this.opts.connectionId);
      const startedAt = new Date().toISOString();
      const start = performance.now();
      try {
        const res = await session.execute(sql);
        this.opts.executionEngine?.recordLog({
          connectionId: conn.id,
          connectionName: conn.name,
          database: spec.name,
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
          database: spec.name,
          sql,
          startedAt,
          durationMs: Math.round((performance.now() - start) * 100) / 100,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      this.metadataCache.invalidate(this.opts.connectionId);
      this.opts.onChanged();
      void vscode.window.showInformationMessage(
        `DataGrid: ${this.opts.mode === 'create' ? 'Created' : 'Modified'} database "${spec.name}".`
      );
      this.panel.dispose();
      return { ok: true };
    });

    this.rpc.handle<{ sql: string }, void>('db/openInConsole', async ({ sql }) => {
      const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: `${sql}\n` });
      await vscode.window.showTextDocument(doc);
    });

    this.rpc.handle('db/cancel', () => {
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
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'databaseDialog.js')
    );
    const styleUri = this.resolveStylesheetUri(webview);
    const styleTag = styleUri ? `<link rel="stylesheet" href="${styleUri.toString()}" />` : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource}; img-src ${webview.cspSource} data:;" />
  <title>Database — DataGrid</title>
  ${styleTag}
</head>
<body>
  <div id="app"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}
