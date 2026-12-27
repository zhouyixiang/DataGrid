import type {
  DatabaseNode,
  RoutineNode,
  TableDetails,
  TableNode,
  ViewNode,
} from '../../shared/models.js';
import type { ConnectionManager } from './connectionManager.js';

interface ConnectionSchemaCache {
  databases?: DatabaseNode[];
  tables: Map<string, TableNode[]>;
  views: Map<string, ViewNode[]>;
  routines: Map<string, RoutineNode[]>;
  tableDetails: Map<string, TableDetails>;
}

export class MetadataCache {
  private readonly cache = new Map<string, ConnectionSchemaCache>();

  constructor(private readonly connectionManager: ConnectionManager) {}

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
    if (entry.databases) return entry.databases;
    const session = this.connectionManager.getSession(connectionId);
    if (!session) return [];
    const dbs = await session.listDatabases();
    entry.databases = dbs;
    return dbs;
  }

  async getTables(connectionId: string, database: string): Promise<TableNode[]> {
    const entry = this.getOrCreate(connectionId);
    const cached = entry.tables.get(database);
    if (cached) return cached;
    const session = this.connectionManager.getSession(connectionId);
    if (!session) return [];
    const tables = await session.listTables(database);
    entry.tables.set(database, tables);
    return tables;
  }

  async getViews(connectionId: string, database: string): Promise<ViewNode[]> {
    const entry = this.getOrCreate(connectionId);
    const cached = entry.views.get(database);
    if (cached) return cached;
    const session = this.connectionManager.getSession(connectionId);
    if (!session) return [];
    const views = await session.listViews(database);
    entry.views.set(database, views);
    return views;
  }

  async getRoutines(connectionId: string, database: string): Promise<RoutineNode[]> {
    const entry = this.getOrCreate(connectionId);
    const cached = entry.routines.get(database);
    if (cached) return cached;
    const session = this.connectionManager.getSession(connectionId);
    if (!session) return [];
    const routines = await session.listRoutines(database);
    entry.routines.set(database, routines);
    return routines;
  }

  async getTableDetails(
    connectionId: string,
    database: string,
    table: string
  ): Promise<TableDetails | undefined> {
    const entry = this.getOrCreate(connectionId);
    const key = `${database}::${table}`;
    const cached = entry.tableDetails.get(key);
    if (cached) return cached;
    const session = this.connectionManager.getSession(connectionId);
    if (!session) return undefined;
    const details = await session.getTableDetails(database, table);
    entry.tableDetails.set(key, details);
    return details;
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
    for (const [db, tables] of entry.tables) {
      for (const t of tables) out.push({ kind: 'table', database: db, name: t.name });
    }
    for (const [db, views] of entry.views) {
      for (const v of views) out.push({ kind: 'view', database: db, name: v.name });
    }
    for (const [db, routines] of entry.routines) {
      for (const r of routines) out.push({ kind: r.type, database: db, name: r.name });
    }
    return out;
  }
}
