import { describe, expect, it } from 'vitest';
import { MySqlDialect } from '../drivers/mysql/mysqlDialect.js';

describe('MySqlDialect', () => {
  const dialect = new MySqlDialect();

  describe('quoteIdentifier', () => {
    it('wraps identifiers in backticks and escapes internal backticks', () => {
      expect(dialect.quoteIdentifier('users')).toBe('`users`');
      expect(dialect.quoteIdentifier('my`table')).toBe('`my``table`');
    });
  });

  describe('splitStatements', () => {
    it('splits basic semicolon-delimited statements with accurate offsets', () => {
      const sql = 'SELECT 1;\n  SELECT 2;  ';
      const spans = dialect.splitStatements(sql);
      expect(spans).toHaveLength(2);
      expect(spans[0].sql).toBe('SELECT 1');
      expect(sql.slice(spans[0].startOffset, spans[0].endOffset)).toBe('SELECT 1');
      expect(spans[1].sql).toBe('SELECT 2');
      expect(sql.slice(spans[1].startOffset, spans[1].endOffset)).toBe('SELECT 2');
    });

    it('respects semicolons inside single/double quotes, escapes, and backticks', () => {
      const sql = `INSERT INTO \`a;b\` (x, y) VALUES ('hello; \\'world\\'', "semi;colon"); SELECT 'ok';`;
      const spans = dialect.splitStatements(sql);
      expect(spans).toHaveLength(2);
      expect(spans[0].sql).toBe(
        `INSERT INTO \`a;b\` (x, y) VALUES ('hello; \\'world\\'', "semi;colon")`
      );
      expect(spans[1].sql).toBe(`SELECT 'ok'`);
    });

    it('ignores --, #, and /* */ comments containing semicolons', () => {
      const sql = [
        '-- comment; ignored',
        '# hash comment; ignored',
        '/* block; comment */',
        'SELECT 1; -- trailing; comment',
        'SELECT 2',
      ].join('\n');
      const spans = dialect.splitStatements(sql);
      expect(spans).toHaveLength(2);
      expect(spans[0].sql).toBe('SELECT 1');
      expect(spans[1].sql).toBe('SELECT 2');
    });

    it('does not treat -- without whitespace as a comment', () => {
      const sql = 'SELECT 1--1; SELECT 2;';
      const spans = dialect.splitStatements(sql);
      expect(spans).toHaveLength(2);
      expect(spans[0].sql).toBe('SELECT 1--1');
    });

    it('handles DELIMITER directives for stored procedures', () => {
      const sql = [
        'DELIMITER //',
        'CREATE PROCEDURE demo()',
        'BEGIN',
        '  SELECT 1;',
        '  SELECT 2;',
        'END //',
        'DELIMITER ;',
        'CALL demo();',
      ].join('\n');
      const spans = dialect.splitStatements(sql);
      expect(spans).toHaveLength(2);
      expect(spans[0].sql).toContain('CREATE PROCEDURE demo()');
      expect(spans[0].sql).toContain('SELECT 1;');
      expect(spans[0].sql).toContain('END');
      expect(spans[1].sql).toBe('CALL demo()');
    });

    it('skips empty and comment-only input', () => {
      expect(dialect.splitStatements('   ;  ; -- only comment\n/* nothing */')).toEqual([]);
    });
  });

  describe('buildSelectQuery', () => {
    it('builds quoted SELECT with optional WHERE, ORDER BY, and parameterized LIMIT/OFFSET', () => {
      const q = dialect.buildSelectQuery({
        database: 'app_db',
        table: 'orders',
        where: 'status = "paid"',
        orderBy: 'created_at DESC',
        limit: 500,
        offset: 1000,
      });
      expect(q.sql).toBe(
        'SELECT * FROM `app_db`.`orders` WHERE status = "paid" ORDER BY created_at DESC LIMIT ? OFFSET ?'
      );
      expect(q.params).toEqual([500, 1000]);
    });

    it('omits empty WHERE and ORDER BY clauses', () => {
      const q = dialect.buildSelectQuery({
        database: 'app',
        table: 'users',
        where: '   ',
        orderBy: '',
        limit: 100,
        offset: 0,
      });
      expect(q.sql).toBe('SELECT * FROM `app`.`users` LIMIT ? OFFSET ?');
      expect(q.params).toEqual([100, 0]);
    });
  });

  describe('formatLiteral', () => {
    it('formats each CellValue kind safely for MySQL', () => {
      expect(dialect.formatLiteral({ kind: 'null' })).toBe('NULL');
      expect(dialect.formatLiteral({ kind: 'number', value: '42' })).toBe('42');
      expect(dialect.formatLiteral({ kind: 'bigint', value: '9007199254740993123' })).toBe(
        '9007199254740993123'
      );
      expect(dialect.formatLiteral({ kind: 'decimal', value: '19.95' })).toBe('19.95');
      expect(dialect.formatLiteral({ kind: 'boolean', value: 'true' })).toBe('1');
      expect(dialect.formatLiteral({ kind: 'boolean', value: 'false' })).toBe('0');
      expect(dialect.formatLiteral({ kind: 'text', value: "O'Brien\n\\path" })).toBe(
        "'O\\'Brien\\n\\\\path'"
      );
      expect(dialect.formatLiteral({ kind: 'binary', previewHex: 'DEADBEEF', byteLength: 4 })).toBe(
        "X'DEADBEEF'"
      );
    });
  });

  describe('DDL identifier & clause validation', () => {
    it('rejects SQL injection payloads in charset, collation, engine, index type, and FK actions', () => {
      expect(() =>
        dialect.buildCreateDatabaseSql({
          name: 'app',
          charset: 'utf8mb4; DROP TABLE users;--',
        })
      ).toThrow(/Invalid character set/);

      expect(() =>
        dialect.buildAlterDatabaseSql({
          name: 'app',
          collation: 'utf8mb4_bin; --',
        })
      ).toThrow(/Invalid collation/);

      expect(() =>
        dialect.buildCreateTableSql({
          database: 'app',
          tableName: 't',
          engine: 'InnoDB; DROP DATABASE app',
          comment: '',
          columns: [
            {
              id: '1',
              name: 'id',
              type: 'int',
              nullable: false,
              defaultValue: null,
              isPrimaryKey: true,
              isAutoIncrement: false,
              comment: '',
            },
          ],
          indexes: [],
          foreignKeys: [],
        })
      ).toThrow(/Invalid engine/);

      expect(() =>
        dialect.buildCreateTableSql({
          database: 'app',
          tableName: 't',
          engine: 'InnoDB',
          comment: '',
          columns: [
            {
              id: '1',
              name: 'id',
              type: 'int',
              nullable: false,
              defaultValue: null,
              isPrimaryKey: true,
              isAutoIncrement: false,
              comment: '',
            },
          ],
          indexes: [
            {
              id: 'i1',
              name: 'idx1',
              isUnique: false,
              type: 'BTREE; SELECT 1',
              columns: [{ columnName: 'id' }],
              comment: '',
            },
          ],
          foreignKeys: [],
        })
      ).toThrow(/Invalid index type/);

      expect(() =>
        dialect.buildCreateTableSql({
          database: 'app',
          tableName: 't',
          engine: 'InnoDB',
          comment: '',
          columns: [
            {
              id: '1',
              name: 'id',
              type: 'int',
              nullable: false,
              defaultValue: null,
              isPrimaryKey: true,
              isAutoIncrement: false,
              comment: '',
            },
          ],
          indexes: [
            {
              id: 'i1',
              name: 'idx1',
              isUnique: false,
              type: 'BTREE',
              columns: [{ columnName: 'id', subPart: -1 }],
              comment: '',
            },
          ],
          foreignKeys: [],
        })
      ).toThrow(/Invalid index prefix length/);

      expect(() =>
        dialect.buildCreateTableSql({
          database: 'app',
          tableName: 't',
          engine: 'InnoDB',
          comment: '',
          columns: [
            {
              id: '1',
              name: 'user_id',
              type: 'int',
              nullable: false,
              defaultValue: null,
              isPrimaryKey: false,
              isAutoIncrement: false,
              comment: '',
            },
          ],
          indexes: [],
          foreignKeys: [
            {
              id: 'fk1',
              name: 'fk_u',
              columnName: 'user_id',
              referencedDatabase: 'app',
              referencedTable: 'users',
              referencedColumn: 'id',
              onUpdate: 'RESTRICT',
              onDelete: 'CASCADE; DROP TABLE users',
            },
          ],
        })
      ).toThrow(/Invalid foreign key action/);
    });
  });
});
