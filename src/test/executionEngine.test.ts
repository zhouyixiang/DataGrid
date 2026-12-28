import { describe, expect, it } from 'vitest';
import { findStatementAtOffset } from '../core/consoleManager.js';
import type { StorageLike } from '../core/connectionManager.js';
import {
  applyDefaultLimit,
  detectDangerousStatement,
  detectSingleTableOrigin,
  evaluateEditableTable,
  ExecutionEngine,
  isMutatingStatement,
  wrapSqlWithOrderAndLimit,
} from '../core/executionEngine.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import { createDefaultDriverRegistry } from '../drivers/registry.js';
import { QueryHistoryStore } from '../core/queryHistory.js';
import type { QueryResult, TableDetails } from '../../shared/models.js';
import type { IDbSession } from '../drivers/types.js';
import { MySqlDialect } from '../drivers/mysql/mysqlDialect.js';

function createMemStorage(): StorageLike {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string, defaultValue: T): T {
      return map.has(key) ? (map.get(key) as T) : defaultValue;
    },
    async update(key: string, value: unknown): Promise<void> {
      map.set(key, value);
    },
  };
}

describe('executionEngine helpers', () => {
  const dialect = new MySqlDialect();

  it('finds the statement under or immediately before the caret', () => {
    const sql = 'SELECT 1;\nSELECT 2;\n   ';
    expect(findStatementAtOffset(dialect, sql, 3)?.sql).toBe('SELECT 1');
    expect(findStatementAtOffset(dialect, sql, 13)?.sql).toBe('SELECT 2');
    expect(findStatementAtOffset(dialect, sql, sql.length)?.sql).toBe('SELECT 2');
  });

  it('detects dangerous statements accurately', () => {
    expect(detectDangerousStatement('DROP TABLE users').dangerous).toBe(true);
    expect(detectDangerousStatement('TRUNCATE TABLE logs').dangerous).toBe(true);
    expect(detectDangerousStatement('DELETE FROM users').dangerous).toBe(true);
    expect(detectDangerousStatement('UPDATE users SET active = 0').dangerous).toBe(true);
    expect(detectDangerousStatement('DELETE FROM users WHERE id = 1').dangerous).toBe(false);
    expect(detectDangerousStatement('UPDATE users SET active = 0 WHERE id = 1').dangerous).toBe(
      false
    );
    expect(detectDangerousStatement('DELETE FROM users /* WHERE id = 1 */').dangerous).toBe(true);
  });

  it('identifies mutating statements', () => {
    expect(isMutatingStatement('SELECT * FROM users')).toBe(false);
    expect(isMutatingStatement('SHOW TABLES')).toBe(false);
    expect(isMutatingStatement('INSERT INTO users VALUES (1)')).toBe(true);
    expect(isMutatingStatement('-- comment\nUPDATE users SET a = 1 WHERE id = 1')).toBe(true);
  });

  it('stores and searches query history newest-first', async () => {
    const store = new QueryHistoryStore(createMemStorage());
    await store.add({
      id: '1',
      connectionId: 'c1',
      connectionName: 'Local',
      database: 'app',
      sql: 'SELECT * FROM users',
      startedAt: '2026-01-01T00:00:00Z',
      durationMs: 10,
      status: 'ok',
    });
    await store.add({
      id: '2',
      connectionId: 'c1',
      connectionName: 'Local',
      database: 'billing',
      sql: 'SELECT * FROM invoices',
      startedAt: '2026-01-01T00:01:00Z',
      durationMs: 15,
      status: 'ok',
    });

    expect(store.list().map((e) => e.id)).toEqual(['2', '1']);
    expect(store.list('invoices').map((e) => e.id)).toEqual(['2']);
    await store.clear();
    expect(store.list()).toEqual([]);
  });

  it('applies default LIMIT only to top-level SELECT/WITH queries without existing LIMIT', () => {
    expect(applyDefaultLimit('SELECT * FROM users;', 500)).toEqual({
      sql: 'SELECT * FROM users LIMIT 501',
      limitApplied: true,
      fetchLimit: 500,
      offset: 0,
    });
    expect(applyDefaultLimit('SELECT * FROM users;', 500, 1000)).toEqual({
      sql: 'SELECT * FROM users LIMIT 501 OFFSET 1000',
      limitApplied: true,
      fetchLimit: 500,
      offset: 1000,
    });
    expect(applyDefaultLimit('SELECT * FROM users LIMIT 10', 500)).toEqual({
      sql: 'SELECT * FROM users LIMIT 10',
      limitApplied: false,
    });
    // Subquery LIMIT must NOT suppress outer LIMIT
    expect(applyDefaultLimit('SELECT * FROM (SELECT * FROM users LIMIT 5) t', 500)).toEqual({
      sql: 'SELECT * FROM (SELECT * FROM users LIMIT 5) t LIMIT 501',
      limitApplied: true,
      fetchLimit: 500,
      offset: 0,
    });
    expect(applyDefaultLimit('WITH cte AS (SELECT 1) SELECT * FROM cte', 100)).toEqual({
      sql: 'WITH cte AS (SELECT 1) SELECT * FROM cte LIMIT 101',
      limitApplied: true,
      fetchLimit: 100,
      offset: 0,
    });
    expect(applyDefaultLimit('SELECT * FROM users FOR UPDATE', 500).limitApplied).toBe(false);
    expect(applyDefaultLimit('SHOW TABLES', 500).limitApplied).toBe(false);
    expect(applyDefaultLimit('INSERT INTO users VALUES (1)', 500).limitApplied).toBe(false);
    expect(applyDefaultLimit('SELECT * FROM users', 0).limitApplied).toBe(false);
  });

  it('auto-enables pagination for large SELECT results and supports loading subsequent pages', async () => {
    const executedSql: string[] = [];
    const makeRows = (ids: number[]): QueryResult => ({
      columns: [{ name: 'id', nativeType: 'int', canonicalType: 'number' }],
      rows: ids.map((id) => [{ kind: 'number', value: String(id) }]),
      rowCount: ids.length,
      durationMs: 2,
    });

    const session = {
      async useDatabase() {},
      async execute(sql: string): Promise<QueryResult> {
        executedSql.push(sql);
        if (sql.includes('LIMIT 3 OFFSET 2')) {
          return makeRows([3]); // final page: fewer than sentinel
        }
        if (sql.includes('LIMIT 2')) {
          return makeRows([1, 2]);
        }
        if (sql.includes('LIMIT 3')) {
          return makeRows([1, 2, 3]); // exceeds pageSize=2
        }
        return makeRows([1]);
      },
      async cancelCurrentQuery() {},
    } as unknown as IDbSession;

    const cm = {
      getConnection: () => ({ id: 'c1', name: 'Local', driver: 'mysql', readOnly: false }),
      connect: async () => session,
      getSession: () => session,
    } as unknown as ConnectionManager;

    const history = new QueryHistoryStore(createMemStorage());
    const engine = new ExecutionEngine(cm, history);

    // Large result set (> pageSize 2) auto-enables pagination
    const [tab] = await engine.executeStatements(
      { connectionId: 'c1', database: 'app', txMode: 'auto', inTransaction: false },
      ['SELECT id FROM items'],
      2
    );
    expect(executedSql[0]).toBe('SELECT id FROM items LIMIT 3');
    expect(tab.paginated).toBe(true);
    expect(tab.pageIndex).toBe(0);
    expect(tab.pageSize).toBe(2);
    expect(tab.hasMoreRows).toBe(true);
    expect(tab.result?.rows).toHaveLength(2);

    // Load page 2 (final page) — stays paginated so user can navigate back
    await engine.loadTabPage(tab.id, 1);
    expect(executedSql[1]).toBe('SELECT id FROM items LIMIT 3 OFFSET 2');
    expect(tab.paginated).toBe(true);
    expect(tab.pageIndex).toBe(1);
    expect(tab.hasMoreRows).toBe(false);
    expect(tab.result?.rows).toEqual([[{ kind: 'number', value: '3' }]]);

    // Changing page size resets to page 0
    await engine.loadTabPage(tab.id, 0, 1);
    expect(executedSql[2]).toBe('SELECT id FROM items LIMIT 2');
    expect(tab.pageSize).toBe(1);
    expect(tab.pageIndex).toBe(0);
    expect(tab.hasMoreRows).toBe(true);
    expect(engine.getState().logs).toHaveLength(3);

    // Small result set keeps pagination disabled
    const [smallTab] = await engine.executeStatements(
      { connectionId: 'c1', database: 'app', txMode: 'auto', inTransaction: false },
      ['SELECT id FROM tiny'],
      10
    );
    expect(smallTab.paginated).toBe(false);
    expect(smallTab.hasMoreRows).toBe(false);
  });

  it('records external DML/DDL entries into both SQL log and QueryHistoryStore', () => {
    const history = new QueryHistoryStore(createMemStorage());
    const engine = new ExecutionEngine({} as ConnectionManager, history);

    engine.recordLog({
      connectionId: 'c1',
      connectionName: 'Dev',
      database: 'app',
      sql: "UPDATE `app`.`users` SET `name` = 'Alice' WHERE `id` = 1;",
      startedAt: '2026-12-27T14:00:00Z',
      durationMs: 4.2,
      affectedRows: 1,
      status: 'ok',
    });

    expect(engine.getState().logs).toHaveLength(1);
    expect(engine.getState().logs[0].sql).toContain('UPDATE `app`.`users`');
    expect(history.list()).toHaveLength(1);
    expect(history.list()[0].affectedRows).toBe(1);
  });

  it('detects single-table editable query results and validates PK presence', () => {
    expect(
      detectSingleTableOrigin([
        { name: 'id', nativeType: 'int', canonicalType: 'number', database: 'app', table: 'users' },
        { name: 'name', nativeType: 'varchar', canonicalType: 'string', database: 'app', table: 'users' },
      ])
    ).toEqual({ database: 'app', table: 'users' });

    expect(
      detectSingleTableOrigin([
        { name: 'id', nativeType: 'int', canonicalType: 'number', database: 'app', table: 'users' },
        { name: 'total', nativeType: 'decimal', canonicalType: 'decimal', database: 'app', table: 'orders' },
      ])
    ).toBeUndefined();

    const details: TableDetails = {
      database: 'app',
      table: 'users',
      columns: [
        { name: 'id', nativeType: 'int', canonicalType: 'number', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: true, indexes: [] },
        { name: 'name', nativeType: 'varchar(50)', canonicalType: 'string', nullable: true, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false, indexes: [] },
      ],
      indexes: [],
      foreignKeys: [],
    };
    expect(
      evaluateEditableTable(details, [{ name: 'id', nativeType: 'int', canonicalType: 'number' }, { name: 'name', nativeType: 'varchar', canonicalType: 'string' }], false).canEdit
    ).toBe(true);
    expect(
      evaluateEditableTable(details, [{ name: 'name', nativeType: 'varchar', canonicalType: 'string' }], false).canEdit
    ).toBe(false);
    expect(
      evaluateEditableTable(details, [{ name: 'id', nativeType: 'int', canonicalType: 'number' }], true).canEdit
    ).toBe(false);
  });

  it('wraps queries with server-side ORDER BY and LIMIT/OFFSET', () => {
    expect(wrapSqlWithOrderAndLimit('SELECT * FROM users;', dialect, 500, 1000, 'created_at', 'desc')).toEqual({
      sql: 'SELECT * FROM (SELECT * FROM users) AS _dg_sort ORDER BY `created_at` DESC LIMIT 501 OFFSET 1000',
      limitApplied: true,
      fetchLimit: 500,
      offset: 1000,
    });
  });

  it('supports countTabRows and executeExplain (JSON + ANALYZE + fallback)', async () => {
    const session = {
      async useDatabase() {},
      async execute(sql: string): Promise<QueryResult> {
        if (sql.includes('COUNT(*)')) {
          return {
            columns: [{ name: 'total', nativeType: 'bigint', canonicalType: 'bigint' }],
            rows: [[{ kind: 'bigint', value: '1234' }]],
            rowCount: 1,
            durationMs: 3,
          };
        }
        if (sql.startsWith('EXPLAIN ANALYZE ')) {
          return {
            columns: [{ name: 'EXPLAIN', nativeType: 'text', canonicalType: 'string' }],
            rows: [[{ kind: 'text', value: '-> Table scan on items (actual time=0.1..1.2 rows=10 loops=1)' }]],
            rowCount: 1,
            durationMs: 2,
          };
        }
        if (sql.startsWith('EXPLAIN FORMAT=JSON ')) {
          return {
            columns: [{ name: 'EXPLAIN', nativeType: 'json', canonicalType: 'json' }],
            rows: [[{ kind: 'json', value: JSON.stringify({ query_block: { select_id: 1, table: { table_name: 'items', access_type: 'ALL' } } }) }]],
            rowCount: 1,
            durationMs: 1,
          };
        }
        return {
          columns: [{ name: 'id', nativeType: 'int', canonicalType: 'number' }],
          rows: [[{ kind: 'number', value: '1' }], [{ kind: 'number', value: '2' }], [{ kind: 'number', value: '3' }]],
          rowCount: 3,
          durationMs: 1,
        };
      },
      async cancelCurrentQuery() {},
    } as unknown as IDbSession;

    const cm = {
      getConnection: () => ({ id: 'c1', name: 'Local', driver: 'mysql', readOnly: false }),
      connect: async () => session,
      getSession: () => session,
    } as unknown as ConnectionManager;

    const history = new QueryHistoryStore(createMemStorage());
    const engine = new ExecutionEngine(cm, history, undefined, createDefaultDriverRegistry());

    const [tab] = await engine.executeStatements(
      { connectionId: 'c1', database: 'app', txMode: 'auto', inTransaction: false },
      ['SELECT id FROM items'],
      2
    );
    const total = await engine.countTabRows(tab.id);
    expect(total).toBe(1234);
    expect(tab.totalRowCount).toBe(1234);

    const expTab = await engine.executeExplain(
      { connectionId: 'c1', database: 'app', txMode: 'auto', inTransaction: false },
      'SELECT * FROM items',
      false
    );
    expect(expTab.explainPlan?.format).toBe('json');
    expect(expTab.explainPlan?.root?.children[0]?.warnings).toContain('Full Table Scan');

    const anaTab = await engine.executeExplain(
      { connectionId: 'c1', database: 'app', txMode: 'auto', inTransaction: false },
      'SELECT * FROM items',
      true
    );
    expect(anaTab.explainPlan?.format).toBe('tree');
    expect(anaTab.explainPlan?.raw).toContain('Table scan on items');
  });
});
