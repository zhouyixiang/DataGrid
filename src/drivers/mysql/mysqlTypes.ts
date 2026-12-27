import type { CanonicalType, CellValue } from '../../../shared/models.js';

export interface MysqlTypeCastField {
  type: string;
  length?: number;
  db?: string;
  table?: string;
  name: string;
  charsetNr?: number;
  string(encoding?: BufferEncoding): string | null;
  buffer(): Buffer | null;
  geometry(): unknown;
}

export function mapMysqlNativeType(nativeType: string): CanonicalType {
  const base = nativeType.toLowerCase().split('(')[0]?.trim() ?? '';

  if (base === 'json') {
    return 'json';
  }
  if (base === 'bool' || base === 'boolean') {
    return 'boolean';
  }
  if (base === 'bigint' || base === 'longlong') {
    return 'bigint';
  }
  if (base === 'decimal' || base === 'numeric' || base === 'newdecimal') {
    return 'decimal';
  }
  if (
    base === 'tinyint' ||
    base === 'tiny' ||
    base === 'smallint' ||
    base === 'short' ||
    base === 'mediumint' ||
    base === 'int24' ||
    base === 'int' ||
    base === 'integer' ||
    base === 'long' ||
    base === 'float' ||
    base === 'double' ||
    base === 'real' ||
    base === 'year'
  ) {
    return 'number';
  }
  if (base === 'date' || base === 'newdate') {
    return 'date';
  }
  if (base === 'datetime' || base === 'timestamp') {
    return 'datetime';
  }
  if (base === 'time') {
    return 'time';
  }
  if (
    base === 'bit' ||
    base === 'binary' ||
    base === 'varbinary' ||
    base === 'tinyblob' ||
    base === 'blob' ||
    base === 'mediumblob' ||
    base === 'longblob' ||
    base === 'geometry' ||
    base === 'string' && nativeType.toLowerCase().includes('binary')
  ) {
    return 'binary';
  }
  if (
    base === 'char' ||
    base === 'varchar' ||
    base === 'var_string' ||
    base === 'string' ||
    base === 'tinytext' ||
    base === 'text' ||
    base === 'mediumtext' ||
    base === 'longtext' ||
    base === 'enum' ||
    base === 'set'
  ) {
    return 'string';
  }

  return 'unknown';
}

const BINARY_CHARSET_NR = 63;

function toBinaryPreview(buf: Buffer, maxPreviewBytes: number): CellValue {
  const slice = buf.byteLength > maxPreviewBytes ? buf.subarray(0, maxPreviewBytes) : buf;
  return {
    kind: 'binary',
    previewHex: slice.toString('hex').toUpperCase(),
    byteLength: buf.byteLength,
  };
}

/**
 * Creates a mysql2 `typeCast` function that returns precision-safe `CellValue`
 * envelopes directly, preventing JS `Number` truncation of 64-bit BIGINT/DECIMAL
 * and preventing JS `Date` timezone drift on DATE/DATETIME/TIMESTAMP values.
 */
export function createMysqlTypeCast(maxPreviewBytes = 256) {
  return (field: MysqlTypeCastField, _next: () => unknown): CellValue => {
    const fieldType = field.type.toUpperCase();

    // Check binary / blob / bit / binary-collation strings first
    if (
      fieldType === 'BIT' ||
      fieldType === 'BLOB' ||
      fieldType === 'TINY_BLOB' ||
      fieldType === 'MEDIUM_BLOB' ||
      fieldType === 'LONG_BLOB' ||
      fieldType === 'GEOMETRY' ||
      ((fieldType === 'STRING' || fieldType === 'VAR_STRING') &&
        field.charsetNr === BINARY_CHARSET_NR)
    ) {
      const buf = field.buffer();
      if (buf === null) {
        return { kind: 'null' };
      }
      return toBinaryPreview(buf, maxPreviewBytes);
    }

    const str = field.string('utf8');
    if (str === null) {
      return { kind: 'null' };
    }

    switch (fieldType) {
      case 'LONGLONG':
        return { kind: 'bigint', value: str };

      case 'DECIMAL':
      case 'NEWDECIMAL':
        return { kind: 'decimal', value: str };

      case 'TINY':
      case 'SHORT':
      case 'INT24':
      case 'LONG':
      case 'FLOAT':
      case 'DOUBLE':
      case 'YEAR':
        return { kind: 'number', value: str };

      case 'DATE':
      case 'NEWDATE':
      case 'DATETIME':
      case 'TIMESTAMP':
      case 'TIME':
        return { kind: 'datetime', value: str };

      case 'JSON':
        return { kind: 'json', value: str };

      default:
        return { kind: 'text', value: str };
    }
  };
}
