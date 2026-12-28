import { describe, expect, it, vi } from 'vitest';
import {
  copyTables,
  rewriteCreateTableDdl,
  transferTablesBetweenSessions,
} from '../core/tableTransferEngine.js';
import type { ConnectionManager } from '../core/connectionManager.js';
import type { DriverRegistry } from '../drivers/registry.js';
import { MySqlDialect } from '../drivers/mysql/mysqlDialect.js';
import type { IDbSession, StreamQueryOptions } from '../drivers/types.js';

describe('tableTransferEngine', () => {
  const dialect = new MySqlDialect();

  it('rewrites CREATE TABLE target name and optionally strips AUTO_INCREMENT', () => {
    const ddl = 'CREATE TABLE `users` (`id` int NOT NULL) ENGINE=InnoDB AUTO_INCREMENT=42';
    expect(rewriteCreateTableDdl(ddl, 'users_copy', dialect, true)).toBe(
      'CREATE TABLE `users_copy` (`id` int NOT NULL) ENGINE=InnoDB'
    );
    expect(rewriteCreateTableDdl(ddl, 'users_copy', dialect, false)).toContain('AUTO_INCREMENT=42');
  });

  it('copies structure + streamed batched data and toggles FK checks safely', async () => {
    const executed: Array<{ sql: string; params?: unknown[] }> = [];
    const sourceSession = {
      async getObjectDDL() {
        return 'CREATE TABLE `users` (`id` int, `name` varchar(50)) ENGINE=InnoDB AUTO_INCREMENT=5';
      },
      async streamQuery(
        _sql: string,
        _params: unknown[],
        _batch: number,
        onBatch: Function,
        _signal?: AbortSignal,
        opts?: StreamQueryOptions
      ) {
        expect(opts?.binaryPreviewBytes).toBe(Infinity);
        await onBatch(
          [
            [{ kind: 'number', value: '1' }, { kind: 'text', value: 'Alice' }],
            [{ kind: 'number', value: '2' }, { kind: 'text', value: 'Bob' }],
          ],
          {
            columns: [
              { name: 'id', nativeType: 'int', canonicalType: 'number' },
              { name: 'name', nativeType: 'varchar', canonicalType: 'string' },
            ],
          }
        );
        return 2;
      },
    } as unknown as IDbSession;

    const targetSession = {
      async useDatabase() {},
      async execute(sql: string, params?: unknown[]) {
        executed.push({ sql, params });
        return { columns: [], rows: [], rowCount: 0, durationMs: 1 };
      },
    } as unknown as IDbSession;

    const progress = vi.fn();
    const res = await transferTablesBetweenSessions(
      sourceSession,
      targetSession,
      dialect,
      {
        sourceConnectionId: 's',
        sourceDatabase: 'src_db',
        targetConnectionId: 't',
        targetDatabase: 'dst_db',
        tables: [{ sourceTable: 'users', targetTable: 'users_bak' }],
        mode: 'structure_and_data',
        conflictStrategy: 'drop_recreate',
        disableForeignKeyChecks: true,
        resetAutoIncrement: true,
        batchSize: 100,
      },
      false,
      progress
    );

    expect(res).toEqual({ totalRowsCopied: 2, tablesProcessed: 1 });
    expect(executed[0].sql).toBe('SET FOREIGN_KEY_CHECKS = 0');
    expect(executed[1].sql).toBe('DROP TABLE IF EXISTS `dst_db`.`users_bak`');
    expect(executed[2].sql).toContain('CREATE TABLE `users_bak`');
    expect(executed[2].sql).not.toContain('AUTO_INCREMENT=5');
    expect(executed[3].sql).toBe(
      'INSERT INTO `dst_db`.`users_bak` (`id`, `name`) VALUES (?, ?), (?, ?)'
    );
    expect(executed[3].params).toEqual(['1', 'Alice', '2', 'Bob']);
    expect(executed[4].sql).toBe('SET FOREIGN_KEY_CHECKS = 1');
  });

  it('rejects copying into a read-only target connection', async () => {
    await expect(
      transferTablesBetweenSessions(
        {} as IDbSession,
        {} as IDbSession,
        dialect,
        {
          sourceConnectionId: 's',
          sourceDatabase: 'src',
          targetConnectionId: 't',
          targetDatabase: 'dst',
          tables: [],
          mode: 'data_only',
          conflictStrategy: 'append',
          disableForeignKeyChecks: false,
          resetAutoIncrement: false,
          batchSize: 100,
        },
        true,
        () => undefined
      )
    ).rejects.toThrow(/Read-Only/i);
  });

  it('uses a dedicated target session when copying between databases on the same connection', async () => {
    const dispose = vi.fn(async () => undefined);
    const sourceSession = {
      async getObjectDDL() {
        return 'CREATE TABLE `a` (`id` int)';
      },
      async streamQuery() {
        return 0;
      },
    } as unknown as IDbSession;
    const dedicatedTargetSession = {
      async useDatabase() {},
      async execute() {
        return { columns: [], rows: [], rowCount: 0, durationMs: 1 };
      },
    } as unknown as IDbSession;

    const cm = {
      getConnection: () => ({ id: 'same', driver: 'mysql', readOnly: false }),
      connect: vi.fn(async () => sourceSession),
      openDedicatedSession: vi.fn(async () => ({ session: dedicatedTargetSession, dispose })),
    } as unknown as ConnectionManager;
    const registry = { get: () => ({ dialect }) } as unknown as DriverRegistry;

    await copyTables(
      cm,
      registry,
      {
        sourceConnectionId: 'same',
        sourceDatabase: 'db1',
        targetConnectionId: 'same',
        targetDatabase: 'db2',
        tables: [{ sourceTable: 'a', targetTable: 'a_copy' }],
        mode: 'structure_and_data',
        conflictStrategy: 'drop_recreate',
        disableForeignKeyChecks: false,
        resetAutoIncrement: false,
        batchSize: 100,
      },
      () => undefined
    );

    expect(cm.connect).toHaveBeenCalledTimes(1);
    expect(cm.openDedicatedSession).toHaveBeenCalledWith('same');
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
