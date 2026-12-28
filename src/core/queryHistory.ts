import type { QueryExecutionLogEntry } from '../../shared/models.js';
import type { StorageLike } from '../core/connectionManager.js';

const HISTORY_KEY = 'datagrid.queryHistory';
const MAX_HISTORY_ENTRIES = 500;
const MAX_HISTORY_SQL_CHARS = 16_384;

export class QueryHistoryStore {
  private readonly listeners = new Set<() => void>();

  constructor(private readonly storage: StorageLike) {}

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

  list(search?: string): QueryExecutionLogEntry[] {
    const entries = this.storage.get<QueryExecutionLogEntry[]>(HISTORY_KEY, []);
    const q = search?.trim().toLowerCase();
    if (!q) {
      return entries;
    }
    return entries.filter(
      (e) =>
        e.sql.toLowerCase().includes(q) ||
        e.connectionName.toLowerCase().includes(q) ||
        (e.database?.toLowerCase().includes(q) ?? false)
    );
  }

  async add(entry: QueryExecutionLogEntry): Promise<void> {
    const capped: QueryExecutionLogEntry =
      entry.sql.length > MAX_HISTORY_SQL_CHARS
        ? { ...entry, sql: `${entry.sql.slice(0, MAX_HISTORY_SQL_CHARS)}\n-- [truncated]` }
        : entry;
    const current = this.storage.get<QueryExecutionLogEntry[]>(HISTORY_KEY, []);
    const next = [capped, ...current].slice(0, MAX_HISTORY_ENTRIES);
    await this.storage.update(HISTORY_KEY, next);
    this.emit();
  }

  async clear(): Promise<void> {
    await this.storage.update(HISTORY_KEY, []);
    this.emit();
  }
}
