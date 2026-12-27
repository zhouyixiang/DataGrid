import { describe, expect, it, vi } from 'vitest';
import type { GridChangeset, TableDetails } from '../../shared/models.js';
import { commitChangeset, previewChangeset } from '../core/changesetEngine.js';
import { MySqlDriver } from '../drivers/mysql/mysqlDriver.js';
import type { IDbSession } from '../drivers/types.js';

const pkTable: TableDetails = {
  database: 'app',
  table: 'users',
  columns: [
    {
      name: 'id',
      nativeType: 'bigint',
      canonicalType: 'bigint',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isAutoIncrement: true,
      indexes: [],
    },
    {
      name: 'name',
      nativeType: 'varchar(100)',
      canonicalType: 'string',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: false,
      isAutoIncrement: false,
      indexes: [],
    },
    {
      name: 'note',
      nativeType: 'text',
      canonicalType: 'string',
      nullable: true,
      defaultValue: null,
      isPrimaryKey: false,
      isAutoIncrement: false,
      indexes: [],
    },
  ],
  indexes: [
    {
      name: 'PRIMARY',
      isPrimary: true,
      isUnique: true,
      type: 'BTREE',
      columns: [{ columnName: 'id', seqInIndex: 1 }],
    },
  ],
  foreignKeys: [],
};

const noKeyTable: TableDetails = {
  ...pkTable,
  columns: pkTable.columns.map((c) => ({ ...c, isPrimaryKey: false })),
  indexes: [],
};

describe('changesetEngine', () => {
  const driver = new MySqlDriver();

  it('builds PK-based UPDATE, DELETE, and INSERT statements', () => {
    const changeset: GridChangeset = {
      database: 'app',
      table: 'users',
      updates: [
        {
          rowIndex: 0,
          key: { id: { kind: 'bigint', value: '10' }, name: { kind: 'text', value: 'Alice' } },
          changes: { name: { kind: 'text', value: "A'lice" } },
        },
      ],
      deletes: [
        {
          rowIndex: 1,
          key: { id: { kind: 'bigint', value: '20' }, name: { kind: 'text', value: 'Bob' } },
        },
      ],
      inserts: [
        {
          tempId: 'ins-1',
          values: {
            id: { kind: 'null' },
            name: { kind: 'text', value: 'Charlie' },
            note: { kind: 'null' },
          },
        },
      ],
    };

    const preview = previewChangeset(driver, pkTable, changeset);
    expect(preview.warnings).toEqual([]);
    expect(preview.statements).toHaveLength(3);
    expect(preview.statements[0].sql).toBe('DELETE FROM `app`.`users` WHERE `id` = ?');
    expect(preview.statements[1].sql).toBe('UPDATE `app`.`users` SET `name` = ? WHERE `id` = ?');
    expect(preview.statements[1].previewSql).toBe(
      "UPDATE `app`.`users` SET `name` = 'A\\'lice' WHERE `id` = 10;"
    );
    expect(preview.statements[2].sql).toBe(
      'INSERT INTO `app`.`users` (`id`, `name`, `note`) VALUES (NULL, ?, NULL)'
    );
    expect(preview.statements[2].params).toEqual(['Charlie']);
  });

  it('emits raw SQL expressions without quoting or extra bind params in UPDATE and INSERT', () => {
    const preview = previewChangeset(driver, pkTable, {
      database: 'app',
      table: 'users',
      updates: [
        {
          rowIndex: 0,
          key: { id: { kind: 'bigint', value: '10' } },
          changes: {
            name: { kind: 'expression', value: 'UPPER(name)' },
            note: { kind: 'null' },
          },
        },
      ],
      inserts: [
        {
          tempId: 'ins-expr',
          values: {
            id: { kind: 'expression', value: 'DEFAULT' },
            name: { kind: 'text', value: 'Dana' },
            note: { kind: 'expression', value: 'NOW()' },
          },
        },
      ],
      deletes: [],
    });

    expect(preview.statements[0].sql).toBe(
      'UPDATE `app`.`users` SET `name` = UPPER(name), `note` = NULL WHERE `id` = ?'
    );
    expect(preview.statements[0].params).toEqual(['10']);
    expect(preview.statements[1].sql).toBe(
      'INSERT INTO `app`.`users` (`id`, `name`, `note`) VALUES (DEFAULT, ?, NOW())'
    );
    expect(preview.statements[1].params).toEqual(['Dana']);
  });

  it('uses IS NULL matching and LIMIT 1 warning when table has no PK/unique key', () => {
    const preview = previewChangeset(driver, noKeyTable, {
      database: 'app',
      table: 'users',
      updates: [
        {
          rowIndex: 0,
          key: {
            id: { kind: 'bigint', value: '1' },
            name: { kind: 'text', value: 'Alice' },
            note: { kind: 'null' },
          },
          changes: { name: { kind: 'text', value: 'Alicia' } },
        },
      ],
      inserts: [],
      deletes: [],
    });

    expect(preview.warnings).toHaveLength(1);
    expect(preview.statements[0].sql).toContain('`note` IS NULL');
    expect(preview.statements[0].sql.endsWith('LIMIT 1')).toBe(true);
  });

  it('blocks commitChangeset on read-only connections', async () => {
    const session = {} as IDbSession;
    await expect(
      commitChangeset(
        driver,
        session,
        pkTable,
        { database: 'app', table: 'users', updates: [], inserts: [], deletes: [] },
        true
      )
    ).rejects.toThrow(/Read-Only/i);
  });

  it('commits inside a transaction and rolls back on failure', async () => {
    const beginTransaction = vi.fn(async () => undefined);
    const commit = vi.fn(async () => undefined);
    const rollback = vi.fn(async () => undefined);
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ columns: [], rows: [], rowCount: 0, affectedRows: 1, durationMs: 1 })
      .mockRejectedValueOnce(new Error('Constraint violation'));

    const session = {
      beginTransaction,
      commit,
      rollback,
      execute,
    } as unknown as IDbSession;

    const events: Array<{ previewSql: string; status: string; affectedRows?: number; error?: string }> = [];
    await expect(
      commitChangeset(
        driver,
        session,
        pkTable,
        {
          database: 'app',
          table: 'users',
          updates: [],
          inserts: [],
          deletes: [
            { rowIndex: 0, key: { id: { kind: 'bigint', value: '1' } } },
            { rowIndex: 1, key: { id: { kind: 'bigint', value: '2' } } },
          ],
        },
        false,
        (ev) => events.push(ev)
      )
    ).rejects.toThrow(/Constraint violation/);

    expect(beginTransaction).toHaveBeenCalledOnce();
    expect(rollback).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      previewSql: 'DELETE FROM `app`.`users` WHERE `id` = 1;',
      status: 'ok',
      affectedRows: 1,
    });
    expect(events[1]).toMatchObject({
      previewSql: 'DELETE FROM `app`.`users` WHERE `id` = 2;',
      status: 'error',
      error: 'Constraint violation',
    });
  });
});
