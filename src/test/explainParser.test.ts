import { describe, expect, it } from 'vitest';
import { parseMysqlExplainJson } from '../core/explainParser.js';

describe('parseMysqlExplainJson', () => {
  it('parses nested-loop join with ordering, filesort, temp table, and full table scan warnings', () => {
    const raw = JSON.stringify({
      query_block: {
        select_id: 1,
        cost_info: { query_cost: '42.50' },
        ordering_operation: {
          using_temporary_table: true,
          using_filesort: true,
          nested_loop: [
            {
              table: {
                table_name: 'orders',
                access_type: 'ALL',
                possible_keys: ['idx_user_id'],
                rows_examined_per_scan: 1000,
                filtered: '10.00',
                cost_info: { read_cost: '20.00', eval_cost: '10.00' },
                attached_condition: '(`orders`.`status` = "paid")',
              },
            },
            {
              table: {
                table_name: 'users',
                alias: 'u',
                access_type: 'eq_ref',
                key: 'PRIMARY',
                key_length: '8',
                rows_examined_per_scan: 1,
                filtered: '100.00',
                cost_info: { read_cost: '1.00', eval_cost: '0.25' },
              },
            },
          ],
        },
      },
    });

    const parsed = parseMysqlExplainJson(raw, 'SELECT * FROM orders JOIN users u ON u.id = orders.user_id');
    expect(parsed.format).toBe('json');
    expect(parsed.queryCost).toBe(42.5);
    expect(parsed.root?.operation).toBe('Query Block #1');

    const orderNode = parsed.root?.children[0];
    expect(orderNode?.operation).toBe('ORDER BY (Sort)');
    expect(orderNode?.warnings).toEqual(['Using filesort', 'Using temporary']);

    const joinNode = orderNode?.children[0];
    expect(joinNode?.operation).toBe('Nested Loop Join');
    expect(joinNode?.children).toHaveLength(2);

    const orders = joinNode?.children[0];
    expect(orders?.table).toBe('orders');
    expect(orders?.accessType).toBe('ALL');
    expect(orders?.cost).toBe(30);
    expect(orders?.warnings).toContain('Full Table Scan');
    expect(orders?.warnings).toContain('No index used');

    const users = joinNode?.children[1];
    expect(users?.key).toBe('PRIMARY');
    expect(users?.warnings).toEqual([]);
  });

  it('parses UNION results cleanly', () => {
    const raw = JSON.stringify({
      query_block: {
        union_result: {
          using_temporary_table: true,
          table_name: '<union1,2>',
          query_specifications: [
            { query_block: { select_id: 1, table: { table_name: 'a', access_type: 'ref', key: 'idx_a' } } },
            { query_block: { select_id: 2, table: { table_name: 'b', access_type: 'ALL' } } },
          ],
        },
      },
    });
    const parsed = parseMysqlExplainJson(raw, 'SELECT * FROM a UNION SELECT * FROM b');
    const unionNode = parsed.root?.children[0];
    expect(unionNode?.operation).toBe('UNION (<union1,2>)');
    expect(unionNode?.warnings).toContain('Using temporary');
    expect(unionNode?.children).toHaveLength(2);
  });

  it('gracefully returns raw JSON without root on invalid JSON', () => {
    const parsed = parseMysqlExplainJson('{not json', 'SELECT 1');
    expect(parsed.format).toBe('json');
    expect(parsed.root).toBeUndefined();
    expect(parsed.raw).toBe('{not json');
  });
});
