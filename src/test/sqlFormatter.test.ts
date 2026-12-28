import { describe, expect, it } from 'vitest';
import { formatMySql } from '../language/sqlFormatter.js';

describe('formatMySql', () => {
  it('formats SELECT/JOIN/WHERE/ORDER BY/LIMIT and uppercases keywords', () => {
    const raw =
      "select u.id, u.name, o.total from users u left join orders o on u.id = o.user_id where u.active = 1 and o.status = 'paid' order by o.created_at desc limit 20;";
    const out = formatMySql(raw);
    expect(out).toBe(
      [
        'SELECT u.id,',
        '  u.name,',
        '  o.total',
        'FROM users u',
        'LEFT JOIN orders o ON u.id = o.user_id',
        'WHERE u.active = 1',
        "  AND o.status = 'paid'",
        'ORDER BY o.created_at DESC',
        'LIMIT 20;',
      ].join('\n')
    );
  });

  it('preserves string literals, backticks, and comments verbatim', () => {
    const raw = "select `select`, 'from where and' from `my table` -- keep me\nwhere id between 1 and 5;";
    const out = formatMySql(raw);
    expect(out).toContain('`select`');
    expect(out).toContain("'from where and'");
    expect(out).toContain('`my table`');
    expect(out).toContain('-- keep me');
    expect(out).toContain('BETWEEN 1 AND 5');
  });

  it('separates multiple statements with blank lines', () => {
    const out = formatMySql('select 1; select 2;');
    expect(out).toBe('SELECT 1;\n\nSELECT 2;');
  });

  it('leaves DELIMITER scripts untouched', () => {
    const proc = 'DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; END //\nDELIMITER ;';
    expect(formatMySql(proc)).toBe(proc);
  });
});
