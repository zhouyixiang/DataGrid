import { describe, expect, it } from 'vitest';
import {
  createMysqlTypeCast,
  mapMysqlNativeType,
  resolveMysqlFieldTypeName,
  type MysqlTypeCastField,
} from '../drivers/mysql/mysqlTypes.js';

function makeField(
  overrides: Partial<MysqlTypeCastField> & {
    type: string | number;
    value?: string | null;
    buf?: Buffer | null;
  }
): MysqlTypeCastField {
  const { value = null, buf = null, ...rest } = overrides;
  return {
    name: 'col',
    string: () => value,
    buffer: () => buf,
    geometry: () => null,
    ...rest,
  };
}

describe('mysqlTypes', () => {
  describe('mapMysqlNativeType', () => {
    it('maps MySQL column types to canonical types', () => {
      expect(mapMysqlNativeType('bigint(20) unsigned')).toBe('bigint');
      expect(mapMysqlNativeType('decimal(10,2)')).toBe('decimal');
      expect(mapMysqlNativeType('int(11)')).toBe('number');
      expect(mapMysqlNativeType('varchar(255)')).toBe('string');
      expect(mapMysqlNativeType('datetime(6)')).toBe('datetime');
      expect(mapMysqlNativeType('date')).toBe('date');
      expect(mapMysqlNativeType('time')).toBe('time');
      expect(mapMysqlNativeType('json')).toBe('json');
      expect(mapMysqlNativeType('longblob')).toBe('binary');
      expect(mapMysqlNativeType('varbinary(64)')).toBe('binary');
      expect(mapMysqlNativeType('something_weird')).toBe('unknown');
    });
  });

  describe('createMysqlTypeCast', () => {
    const cast = createMysqlTypeCast(4);
    const noop = () => undefined;

    it('returns null envelope for NULL values', () => {
      expect(cast(makeField({ type: 'LONGLONG', value: null }), noop)).toEqual({ kind: 'null' });
      expect(cast(makeField({ type: 'BLOB', buf: null }), noop)).toEqual({ kind: 'null' });
    });

    it('preserves 64-bit BIGINT and DECIMAL values as exact strings', () => {
      const snowflake = '9007199254740993123';
      expect(cast(makeField({ type: 'LONGLONG', value: snowflake }), noop)).toEqual({
        kind: 'bigint',
        value: snowflake,
      });
      expect(cast(makeField({ type: 'NEWDECIMAL', value: '1234567890.123456' }), noop)).toEqual({
        kind: 'decimal',
        value: '1234567890.123456',
      });
    });

    it('preserves DATE/DATETIME/TIMESTAMP strings without timezone drift', () => {
      expect(cast(makeField({ type: 'DATETIME', value: '2026-12-27 20:59:00' }), noop)).toEqual({
        kind: 'datetime',
        value: '2026-12-27 20:59:00',
      });
    });

    it('casts JSON and regular text accurately', () => {
      expect(cast(makeField({ type: 'JSON', value: '{"a":1}' }), noop)).toEqual({
        kind: 'json',
        value: '{"a":1}',
      });
      expect(cast(makeField({ type: 'VAR_STRING', value: 'hello' }), noop)).toEqual({
        kind: 'text',
        value: 'hello',
      });
    });

    it('truncates BLOB/BINARY previews to maxPreviewBytes while reporting full byteLength', () => {
      const raw = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
      expect(cast(makeField({ type: 'BLOB', buf: raw }), noop)).toEqual({
        kind: 'binary',
        previewHex: 'DEADBEEF',
        byteLength: 6,
      });
    });

    it('treats binary-collation VAR_STRING (charsetNr 63) as binary', () => {
      const raw = Buffer.from([0xca, 0xfe]);
      expect(cast(makeField({ type: 'VAR_STRING', charsetNr: 63, buf: raw }), noop)).toEqual({
        kind: 'binary',
        previewHex: 'CAFE',
        byteLength: 2,
      });
    });

    it('resolves numeric mysql2 FieldPacket type codes without throwing', () => {
      expect(resolveMysqlFieldTypeName(0x03)).toBe('INT');
      expect(resolveMysqlFieldTypeName(0x08)).toBe('BIGINT');
      expect(resolveMysqlFieldTypeName(0xf6)).toBe('DECIMAL');
      expect(resolveMysqlFieldTypeName(0xfd, 45)).toBe('VARCHAR');
      expect(resolveMysqlFieldTypeName(0xfd, 63)).toBe('VARBINARY');
      expect(resolveMysqlFieldTypeName(0xfc, 45)).toBe('TEXT');
      expect(resolveMysqlFieldTypeName(0xfc, 63)).toBe('BLOB');
      expect(mapMysqlNativeType(0x08)).toBe('bigint');
      expect(mapMysqlNativeType(0xfd, 63)).toBe('binary');
      expect(mapMysqlNativeType(undefined)).toBe('unknown');

      // typeCast also accepts numeric protocol codes
      expect(cast(makeField({ type: 0x08, value: '1234567890123456789' }), noop)).toEqual({
        kind: 'bigint',
        value: '1234567890123456789',
      });
    });
  });
});
