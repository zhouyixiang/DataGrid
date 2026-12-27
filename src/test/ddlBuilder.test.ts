import { describe, expect, it } from 'vitest';
import type { TableDesignDraft, TableDetails } from '../../shared/models.js';
import { MySqlDialect } from '../drivers/mysql/mysqlDialect.js';

describe('MySqlDialect DDL builders', () => {
  const dialect = new MySqlDialect();

  it('builds CREATE, ALTER, and DROP DATABASE statements', () => {
    expect(
      dialect.buildCreateDatabaseSql({
        name: 'my_app',
        charset: 'utf8mb4',
        collation: 'utf8mb4_0900_ai_ci',
      })
    ).toBe('CREATE DATABASE `my_app` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;');

    expect(
      dialect.buildAlterDatabaseSql({
        name: 'my_app',
        charset: 'utf8mb4',
        collation: 'utf8mb4_unicode_ci',
      })
    ).toBe('ALTER DATABASE `my_app` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;');

    expect(dialect.buildDropDatabaseSql('my_app')).toBe('DROP DATABASE `my_app`;');
    expect(dialect.buildDropTableSql('my_app', 'users')).toBe('DROP TABLE `my_app`.`users`;');
    expect(dialect.buildTruncateTableSql('my_app', 'users')).toBe(
      'TRUNCATE TABLE `my_app`.`users`;'
    );
  });

  it('builds CREATE TABLE with PK, indexes, foreign keys, and table options', () => {
    const draft: TableDesignDraft = {
      database: 'app',
      tableName: 'orders',
      engine: 'InnoDB',
      charset: 'utf8mb4',
      collation: 'utf8mb4_0900_ai_ci',
      comment: "User's orders",
      columns: [
        {
          id: '1',
          name: 'id',
          type: 'bigint unsigned',
          nullable: false,
          defaultValue: null,
          isPrimaryKey: true,
          isAutoIncrement: true,
          comment: '',
        },
        {
          id: '2',
          name: 'user_id',
          type: 'bigint unsigned',
          nullable: false,
          defaultValue: null,
          isPrimaryKey: false,
          isAutoIncrement: false,
          comment: '',
        },
        {
          id: '3',
          name: 'created_at',
          type: 'datetime',
          nullable: false,
          defaultValue: 'CURRENT_TIMESTAMP',
          isPrimaryKey: false,
          isAutoIncrement: false,
          comment: '',
        },
      ],
      indexes: [
        {
          id: 'i1',
          name: 'idx_user_created',
          isUnique: false,
          type: 'BTREE',
          columns: [{ columnName: 'user_id' }, { columnName: 'created_at' }],
          comment: '',
        },
      ],
      foreignKeys: [
        {
          id: 'fk1',
          name: 'fk_orders_user',
          columnName: 'user_id',
          referencedDatabase: 'app',
          referencedTable: 'users',
          referencedColumn: 'id',
          onUpdate: 'RESTRICT',
          onDelete: 'CASCADE',
        },
      ],
    };

    const sql = dialect.buildCreateTableSql(draft);
    expect(sql).toContain('CREATE TABLE `app`.`orders`');
    expect(sql).toContain('`id` bigint unsigned NOT NULL AUTO_INCREMENT');
    expect(sql).toContain('DEFAULT CURRENT_TIMESTAMP');
    expect(sql).toContain('PRIMARY KEY (`id`)');
    expect(sql).toContain('INDEX `idx_user_created` (`user_id`, `created_at`)');
    expect(sql).toContain(
      'CONSTRAINT `fk_orders_user` FOREIGN KEY (`user_id`) REFERENCES `app`.`users` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT'
    );
    expect(sql).toContain("ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='User\\'s orders'");
  });

  it('diffs original TableDetails vs draft to generate minimal ALTER TABLE SQL', () => {
    const original: TableDetails = {
      database: 'app',
      table: 'users',
      engine: 'InnoDB',
      collation: 'utf8mb4_0900_ai_ci',
      comment: '',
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
          name: 'old_name',
          nativeType: 'varchar(50)',
          canonicalType: 'string',
          nullable: true,
          defaultValue: null,
          isPrimaryKey: false,
          isAutoIncrement: false,
          indexes: [],
        },
        {
          name: 'drop_me',
          nativeType: 'int',
          canonicalType: 'number',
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
        {
          name: 'idx_old',
          isPrimary: false,
          isUnique: false,
          type: 'BTREE',
          columns: [{ columnName: 'old_name', seqInIndex: 1 }],
        },
      ],
      foreignKeys: [],
    };

    // Identical draft produces no ALTER statements
    const noopDraft: TableDesignDraft = {
      database: 'app',
      originalTableName: 'users',
      tableName: 'users',
      engine: 'InnoDB',
      collation: 'utf8mb4_0900_ai_ci',
      comment: '',
      columns: original.columns.map((c, i) => ({
        id: String(i),
        originalName: c.name,
        name: c.name,
        type: c.nativeType,
        nullable: c.nullable,
        defaultValue: c.defaultValue,
        isPrimaryKey: c.isPrimaryKey,
        isAutoIncrement: c.isAutoIncrement,
        comment: c.comment ?? '',
      })),
      indexes: original.indexes
        .filter((idx) => !idx.isPrimary)
        .map((idx, i) => ({
          id: `i${i}`,
          originalName: idx.name,
          name: idx.name,
          isUnique: idx.isUnique,
          type: idx.type,
          columns: idx.columns.map((c) => ({ columnName: c.columnName })),
          comment: idx.comment ?? '',
        })),
      foreignKeys: [],
    };
    expect(dialect.buildAlterTableSql(original, noopDraft)).toEqual([]);

    // Modified draft: rename column, drop column, add column, replace index, rename table
    const modified: TableDesignDraft = {
      ...noopDraft,
      tableName: 'accounts',
      columns: [
        noopDraft.columns[0],
        { ...noopDraft.columns[1], name: 'full_name', type: 'varchar(120)' },
        {
          id: 'new',
          name: 'email',
          type: 'varchar(255)',
          nullable: false,
          defaultValue: null,
          isPrimaryKey: false,
          isAutoIncrement: false,
          comment: '',
        },
      ],
      indexes: [
        {
          id: 'i-new',
          name: 'uq_email',
          isUnique: true,
          type: 'BTREE',
          columns: [{ columnName: 'email' }],
          comment: '',
        },
      ],
    };

    const stmts = dialect.buildAlterTableSql(original, modified);
    expect(stmts).toHaveLength(1);
    const sql = stmts[0];
    expect(sql).toContain('DROP INDEX `idx_old`');
    expect(sql).toContain('DROP COLUMN `drop_me`');
    expect(sql).toContain('ADD COLUMN `email` varchar(255) NOT NULL');
    expect(sql).toContain('CHANGE COLUMN `old_name` `full_name` varchar(120) NULL DEFAULT NULL');
    expect(sql).toContain('ADD UNIQUE INDEX `uq_email` (`email`)');
    expect(sql).toContain('RENAME TO `app`.`accounts`');
  });
});
