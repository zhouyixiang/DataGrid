import { describe, expect, it } from 'vitest';
import { findStatementAtOffset } from '../core/consoleManager.js';
import type { StorageLike } from '../core/connectionManager.js';
import { detectDangerousStatement, isMutatingStatement } from '../core/executionEngine.js';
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
    expect(
      detectDangerousStatement("DELETE FROM users /* WHERE id = 1 */").dangerous
    ).toBe(true);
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
});
