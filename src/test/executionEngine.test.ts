import { describe, expect, it } from 'vitest';
import { findStatementAtOffset } from '../core/consoleManager.js';
import type { StorageLike } from '../core/connectionManager.js';
import {
  applyDefaultLimit,
  detectDangerousStatement,
  ExecutionEngine,
  isMutatingStatement,
} from '../core/executionEngine.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import { QueryHistoryStore } from '../core/queryHistory.js';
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
    });
    expect(applyDefaultLimit('WITH cte AS (SELECT 1) SELECT * FROM cte', 100)).toEqual({
      sql: 'WITH cte AS (SELECT 1) SELECT * FROM cte LIMIT 101',
      limitApplied: true,
      fetchLimit: 100,
    });
    expect(applyDefaultLimit('SELECT * FROM users FOR UPDATE', 500).limitApplied).toBe(false);
    expect(applyDefaultLimit('SHOW TABLES', 500).limitApplied).toBe(false);
    expect(applyDefaultLimit('INSERT INTO users VALUES (1)', 500).limitApplied).toBe(false);
    expect(applyDefaultLimit('SELECT * FROM users', 0).limitApplied).toBe(false);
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
});
