import { describe, expect, it } from 'vitest';
import { analyzeCursorContext, extractTableAliases } from '../language/sqlAnalyzer.js';

describe('sqlAnalyzer', () => {
  it('extracts aliases from FROM and JOIN clauses including incomplete SQL', () => {
    const sql = 'SELECT u. FROM app.users u LEFT JOIN orders AS o ON o.user_id = u.id';
    const aliases = extractTableAliases(sql);
    expect(aliases).toEqual([
      { database: 'app', table: 'users', alias: 'u' },
      { database: undefined, table: 'orders', alias: 'o' },
    ]);
  });

  it('does not treat SQL keywords as aliases', () => {
    const aliases = extractTableAliases('SELECT * FROM users WHERE id = 1');
    expect(aliases).toEqual([{ database: undefined, table: 'users', alias: 'users' }]);
  });

  it('detects qualifier context after dot', () => {
    const sql = 'SELECT u. FROM users u';
    const ctx = analyzeCursorContext(sql, sql.indexOf('.') + 1);
    expect(ctx.kind).toBe('qualifier');
    if (ctx.kind === 'qualifier') {
      expect(ctx.qualifier).toBe('u');
    }
  });

  it('detects join_on context after JOIN ... ON', () => {
    const sql = 'SELECT * FROM users u JOIN orders o ON ';
    const ctx = analyzeCursorContext(sql, sql.length);
    expect(ctx.kind).toBe('join_on');
  });

  it('detects table_source context after FROM / JOIN', () => {
    const sql = 'SELECT * FROM ';
    const ctx = analyzeCursorContext(sql, sql.length);
    expect(ctx.kind).toBe('table_source');
  });
});
