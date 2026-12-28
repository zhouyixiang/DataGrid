import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TransactionMode } from '../../shared/models.js';
import type { ISqlDialect, SqlStatementSpan } from '../drivers/types.js';
import type { ConnectionManager, StorageLike } from './connectionManager.js';

export interface ConsoleBinding {
  connectionId: string;
  database?: string;
  txMode: TransactionMode;
  inTransaction: boolean;
  rowLimit?: number;
}

export interface ConsoleFileEntry {
  connectionId: string;
  fileName: string;
  filePath: string;
  database?: string;
}

const BINDINGS_STORAGE_KEY = 'datagrid.consoleBindings';

function toFileUri(filePath: string): string {
  return pathToFileURL(path.resolve(filePath)).toString();
}

/**
 * Finds the SQL statement containing `offset`, or the nearest preceding statement
 * if the cursor is positioned in trailing whitespace or right after a semicolon.
 */
export function findStatementAtOffset(
  dialect: ISqlDialect,
  sql: string,
  offset: number
): SqlStatementSpan | undefined {
  const spans = dialect.splitStatements(sql);
  if (spans.length === 0) {
    return undefined;
  }

  const clamped = Math.max(0, Math.min(offset, sql.length));

  for (const span of spans) {
    if (clamped >= span.startOffset && clamped <= span.endOffset) {
      return span;
    }
  }

  let preceding: SqlStatementSpan | undefined;
  for (const span of spans) {
    if (span.endOffset < clamped) {
      preceding = span;
    } else {
      break;
    }
  }
  return preceding ?? spans[0];
}

export class ConsoleManager {
  private readonly bindings = new Map<string, ConsoleBinding>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly consolesRootDir?: string,
    private readonly storage?: StorageLike
  ) {
    this.loadPersistedBindings();
  }

  private loadPersistedBindings(): void {
    if (!this.storage) return;
    const raw = this.storage.get<
      Record<string, { connectionId: string; database?: string; rowLimit?: number }>
    >(BINDINGS_STORAGE_KEY, {});
    for (const [uri, val] of Object.entries(raw)) {
      if (val?.connectionId) {
        this.bindings.set(uri, {
          connectionId: val.connectionId,
          database: val.database,
          rowLimit: val.rowLimit,
          txMode: 'auto',
          inTransaction: false,
        });
      }
    }
  }

  private persistBindings(): void {
    if (!this.storage) return;
    const obj: Record<string, { connectionId: string; database?: string; rowLimit?: number }> = {};
    for (const [uri, b] of this.bindings.entries()) {
      obj[uri] = { connectionId: b.connectionId, database: b.database, rowLimit: b.rowLimit };
    }
    void this.storage.update(BINDINGS_STORAGE_KEY, obj);
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private inferConnectionIdFromUri(uri: string): string | undefined {
    if (!this.consolesRootDir || !uri.startsWith('file://')) {
      return undefined;
    }
    let filePath: string;
    try {
      filePath = fileURLToPath(uri);
    } catch {
      return undefined;
    }
    const rootResolved = path.resolve(this.consolesRootDir);
    const rel = path.relative(rootResolved, path.resolve(filePath));
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return undefined;
    }
    const firstSegment = rel.split(path.sep)[0];
    if (firstSegment && this.connectionManager.getConnection(firstSegment)) {
      return firstSegment;
    }
    return undefined;
  }

  bind(uri: string, binding: ConsoleBinding): void {
    this.bindings.set(uri, { ...binding });
    this.persistBindings();
    this.emit();
  }

  update(uri: string, patch: Partial<ConsoleBinding>): ConsoleBinding | undefined {
    const existing = this.resolveBinding(uri);
    if (!existing) {
      return undefined;
    }
    const next: ConsoleBinding = { ...existing, ...patch };
    this.bindings.set(uri, next);
    this.persistBindings();
    this.emit();
    return next;
  }

  getBinding(uri: string): ConsoleBinding | undefined {
    const b = this.bindings.get(uri);
    return b ? { ...b } : undefined;
  }

  resolveBinding(uri: string): ConsoleBinding | undefined {
    const existing = this.bindings.get(uri);
    if (existing) {
      if (this.connectionManager.getConnection(existing.connectionId)) {
        return { ...existing };
      }
      this.bindings.delete(uri);
      this.persistBindings();
    }

    const inferredConnId = this.inferConnectionIdFromUri(uri);
    if (inferredConnId) {
      const conn = this.connectionManager.getConnection(inferredConnId);
      if (conn) {
        return {
          connectionId: conn.id,
          database: conn.defaultDatabase,
          txMode: 'auto',
          inTransaction: false,
        };
      }
    }

    const activeId = this.connectionManager.getActiveConnectionId();
    if (!activeId) {
      const first = this.connectionManager.listConnections()[0];
      if (!first) {
        return undefined;
      }
      return {
        connectionId: first.id,
        database: first.defaultDatabase,
        txMode: 'auto',
        inTransaction: false,
      };
    }

    const conn = this.connectionManager.getConnection(activeId);
    if (!conn) {
      return undefined;
    }
    return {
      connectionId: conn.id,
      database: conn.defaultDatabase,
      txMode: 'auto',
      inTransaction: false,
    };
  }

  unbind(uri: string): void {
    if (this.bindings.delete(uri)) {
      this.persistBindings();
      this.emit();
    }
  }

  private connectionConsoleDir(connectionId: string): string {
    if (!this.consolesRootDir) {
      throw new Error('Persistent console directory is not configured.');
    }
    return path.join(this.consolesRootDir, connectionId);
  }

  async listConsoles(connectionId: string): Promise<ConsoleFileEntry[]> {
    if (!this.consolesRootDir) return [];
    const dir = this.connectionConsoleDir(connectionId);
    if (!existsSync(dir)) return [];
    const files = (await readdir(dir)).filter((f) => f.toLowerCase().endsWith('.sql')).sort();
    return files.map((fileName) => {
      const filePath = path.join(dir, fileName);
      const binding = this.bindings.get(toFileUri(filePath));
      return {
        connectionId,
        fileName,
        filePath,
        database: binding?.database,
      };
    });
  }

  async createConsole(
    connectionId: string,
    database?: string,
    initialSql?: string
  ): Promise<string> {
    const dir = this.connectionConsoleDir(connectionId);
    await mkdir(dir, { recursive: true });

    let fileName = 'console.sql';
    let index = 1;
    while (existsSync(path.join(dir, fileName))) {
      fileName = `console_${index++}.sql`;
    }

    const conn = this.connectionManager.getConnection(connectionId);
    const filePath = path.join(dir, fileName);
    const content =
      initialSql ??
      [
        `-- DataGrid Query Console: ${fileName}`,
        conn ? `-- Connection: ${conn.name} (${conn.host}:${conn.port})` : '',
        database ? `-- Database: ${database}` : '',
        '',
        '',
      ]
        .filter((l, i, arr) => l !== '' || arr[i - 1] !== '')
        .join('\n');

    await writeFile(filePath, content, 'utf8');
    this.bind(toFileUri(filePath), {
      connectionId,
      database: database ?? conn?.defaultDatabase,
      txMode: 'auto',
      inTransaction: false,
    });
    return filePath;
  }

  async openOrCreateDefaultConsole(connectionId: string, database?: string): Promise<string> {
    const existing = await this.listConsoles(connectionId);
    if (existing.length > 0) {
      const chosen = existing.find((e) => e.fileName === 'console.sql') ?? existing[0];
      if (database) {
        this.update(toFileUri(chosen.filePath), { connectionId, database });
      }
      return chosen.filePath;
    }
    return this.createConsole(connectionId, database);
  }

  async renameConsole(filePath: string, newName: string): Promise<string> {
    const raw = newName.trim();
    if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('..') || raw.includes('\0')) {
      throw new Error(`Invalid console file name: "${newName}"`);
    }
    const clean = raw.toLowerCase().endsWith('.sql') ? raw : `${raw}.sql`;
    if (path.basename(clean) !== clean || clean === '.sql') {
      throw new Error(`Invalid console file name: "${newName}"`);
    }
    const nextPath = path.join(path.dirname(filePath), clean);
    await rename(filePath, nextPath);

    const oldUri = toFileUri(filePath);
    const newUri = toFileUri(nextPath);
    const existing = this.bindings.get(oldUri);
    if (existing) {
      this.bindings.delete(oldUri);
      this.bindings.set(newUri, existing);
      this.persistBindings();
    }
    this.emit();
    return nextPath;
  }

  async deleteConsole(filePath: string): Promise<void> {
    if (existsSync(filePath)) {
      await unlink(filePath);
    }
    this.unbind(toFileUri(filePath));
  }
}
