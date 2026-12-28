import type {
  DatabaseNode,
  RoutineNode,
  TableDetails,
  TableNode,
  ViewNode,
} from '../../shared/models.js';
import type { ConnectionManager } from './connectionManager.js';

interface TimedEntry<T> {
  value: T;
  expiresAt: number;
}

interface ConnectionSchemaCache {
  databases?: TimedEntry<DatabaseNode[]>;
  tables: Map<string, TimedEntry<TableNode[]>>;
  views: Map<string, TimedEntry<ViewNode[]>>;
  routines: Map<string, TimedEntry<RoutineNode[]>>;
  tableDetails: Map<string, TimedEntry<TableDetails>>;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;

export class MetadataCache {
  private readonly cache = new Map<string, ConnectionSchemaCache>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly connSub: { dispose(): void };

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly ttlMs = DEFAULT_TTL_MS
  ) {
    this.connSub = connectionManager.onDidChange(() => {
      for (const connectionId of Array.from(this.cache.keys())) {
        if (!this.connectionManager.isConnected(connectionId)) {
          this.invalidate(connectionId);
        }
      }
    });
  }

  dispose(): void {
    this.connSub.dispose();
    this.cache.clear();
    this.inFlight.clear();
  }

  private getOrCreate(connectionId: string): ConnectionSchemaCache {
    let entry = this.cache.get(connectionId);
    if (!entry) {
      entry = {
        tables: new Map(),
        views: new Map(),
        routines: new Map(),
        tableDetails: new Map(),
      };
      this.cache.set(connectionId, entry);
    }
    return entry;
  }

  private readFresh<T>(timed: TimedEntry<T> | undefined): T | undefined {
    if (!timed) return undefined;
    if (Date.now() > timed.expiresAt) return undefined;
    return timed.value;
  }

  private wrap<T>(value: T): TimedEntry<T> {
    return { value, expiresAt: Date.now() + this.ttlMs };
  }

  private dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing as Promise<T>;
    }
    const promise = fn().finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  invalidate(connectionId?: string, database?: string, table?: string): void {
    if (!connectionId) {
      this.cache.clear();
      return;
    }
    const entry = this.cache.get(connectionId);
    if (!entry) return;
    if (!database) {
      this.cache.delete(connectionId);
      return;
    }
    if (!table) {
      entry.tables.delete(database);
      entry.views.delete(database);
      entry.routines.delete(database);
      const prefix = `${database}::`;
      for (const k of entry.tableDetails.keys()) {
        if (k.startsWith(prefix)) entry.tableDetails.delete(k);
      }
      return;
    }
    entry.tableDetails.delete(`${database}::${table}`);
  }

  async getDatabases(connectionId: string): Promise<DatabaseNode[]> {
    const entry = this.getOrCreate(connectionId);
    const cached = this.readFresh(entry.databases);
    if (cached) return cached;
    const session = this.connectionManager.getSession(connectionId);
    if (!session) return [];
    return this.dedupe(`${connectionId}::__dbs__`, async () => {
      const dbs = await session.listDatabases();
      this.getOrCreate(connectionId).databases = this.wrap(dbs);
      return dbs;
    });
  }

  async getTables(connectionId: string, database: string): Promise<TableNode[]> {
    const entry = this.getOrCreate(connectionId);
    const cached = this.readFresh(entry.tables.get(database));
    if (cached) return cached;
    const session = this.connectionManager.getSession(connectionId);
    if (!session) return [];
    return this.dedupe(`${connectionId}::tables::${database}`, async () => {
      const tables = await session.listTables(database);
      this.getOrCreate(connectionId).tables.set(database, this.wrap(tables));
      return tables;
    });
  }

  async getViews(connectionId: string, database: string): Promise<ViewNode[]> {
    const entry = this.getOrCreate(connectionId);
    const cached = this.readFresh(entry.views.get(database));
    if (cached) return cached;
    const session = this.connectionManager.getSession(connectionId);
    if (!session) return [];
    return this.dedupe(`${connectionId}::views::${database}`, async () => {
      const views = await session.listViews(database);
      this.getOrCreate(connectionId).views.set(database, this.wrap(views));
      return views;
    });
  }

  async getRoutines(connectionId: string, database: string): Promise<RoutineNode[]> {
    const entry = this.getOrCreate(connectionId);
    const cached = this.readFresh(entry.routines.get(database));
    if (cached) return cached;
    const session = this.connectionManager.getSession(connectionId);
    if (!session) return [];
    return this.dedupe(`${connectionId}::routines::${database}`, async () => {
      const routines = await session.listRoutines(database);
      this.getOrCreate(connectionId).routines.set(database, this.wrap(routines));
      return routines;
    });
  }

  async getTableDetails(
    connectionId: string,
    database: string,
    table: string
  ): Promise<TableDetails | undefined> {
    const entry = this.getOrCreate(connectionId);
    const key = `${database}::${table}`;
    const cached = this.readFresh(entry.tableDetails.get(key));
    if (cached) return cached;
    const session = this.connectionManager.getSession(connectionId);
    if (!session) return undefined;
    return this.dedupe(`${connectionId}::details::${key}`, async () => {
      const details = await session.getTableDetails(database, table);
      this.getOrCreate(connectionId).tableDetails.set(key, this.wrap(details));
      return details;
    });
  }

  listCachedObjects(connectionId: string): Array<{
    kind: 'table' | 'view' | 'procedure' | 'function';
    database: string;
    name: string;
  }> {
    const entry = this.cache.get(connectionId);
    if (!entry) return [];
    const out: Array<{
      kind: 'table' | 'view' | 'procedure' | 'function';
      database: string;
      name: string;
    }> = [];
    for (const [db, timed] of entry.tables) {
      const tables = this.readFresh(timed);
      if (tables) for (const t of tables) out.push({ kind: 'table', database: db, name: t.name });
    }
    for (const [db, timed] of entry.views) {
      const views = this.readFresh(timed);
      if (views) for (const v of views) out.push({ kind: 'view', database: db, name: v.name });
    }
    for (const [db, timed] of entry.routines) {
      const routines = this.readFresh(timed);
      if (routines) for (const r of routines) out.push({ kind: r.type, database: db, name: r.name });
    }
    return out;
  }
}
