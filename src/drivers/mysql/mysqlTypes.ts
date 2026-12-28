import type { CanonicalType, CellValue } from '../../../shared/models.js';

export interface MysqlTypeCastField {
  type: string | number;
  length?: number;
  db?: string;
  table?: string;
  name: string;
  charsetNr?: number;
  characterSet?: number;
  string(encoding?: BufferEncoding): string | null;
  buffer(): Buffer | null;
  geometry(): unknown;
}

const BINARY_CHARSET_NR = 63;

/**
 * Maps MySQL wire-protocol numeric field type codes (returned on `FieldPacket.type`
 * by mysql2) to readable MySQL type names.
 */
export const MYSQL_TYPE_CODE_NAMES: Record<number, string> = {
  0x00: 'DECIMAL',
  0x01: 'TINYINT',
  0x02: 'SMALLINT',
  0x03: 'INT',
  0x04: 'FLOAT',
  0x05: 'DOUBLE',
  0x06: 'NULL',
  0x07: 'TIMESTAMP',
  0x08: 'BIGINT',
  0x09: 'MEDIUMINT',
  0x0a: 'DATE',
  0x0b: 'TIME',
  0x0c: 'DATETIME',
  0x0d: 'YEAR',
  0x0e: 'DATE',
  0x0f: 'VARCHAR',
  0x10: 'BIT',
  0xf2: 'VECTOR',
  0xf5: 'JSON',
  0xf6: 'DECIMAL',
  0xf7: 'ENUM',
  0xf8: 'SET',
  0xf9: 'TINYBLOB',
  0xfa: 'MEDIUMBLOB',
  0xfb: 'LONGBLOB',
  0xfc: 'BLOB',
  0xfd: 'VARCHAR',
  0xfe: 'CHAR',
  0xff: 'GEOMETRY',
};

/**
 * Resolves a mysql2 `FieldPacket.type` (which may be a numeric protocol code or a string)
 * into a human-readable MySQL type name, refining binary vs text via `charsetNr` / `characterSet`.
 */
export function resolveMysqlFieldTypeName(
  rawType: string | number | undefined,
  charsetNr?: number
): string {
  let name: string;
  if (typeof rawType === 'number') {
    name = MYSQL_TYPE_CODE_NAMES[rawType] ?? `TYPE_${rawType}`;
  } else if (typeof rawType === 'string' && rawType.trim().length > 0) {
    name = rawType.trim();
  } else {
    return 'unknown';
  }

  const upper = name.toUpperCase();
  const isBinary = charsetNr === BINARY_CHARSET_NR;

  if (upper === 'BLOB') {
    return isBinary ? 'BLOB' : 'TEXT';
  }
  if (upper === 'TINY_BLOB' || upper === 'TINYBLOB') {
    return isBinary ? 'TINYBLOB' : 'TINYTEXT';
  }
  if (upper === 'MEDIUM_BLOB' || upper === 'MEDIUMBLOB') {
    return isBinary ? 'MEDIUMBLOB' : 'MEDIUMTEXT';
  }
  if (upper === 'LONG_BLOB' || upper === 'LONGBLOB') {
    return isBinary ? 'LONGBLOB' : 'LONGTEXT';
  }
  if (upper === 'VAR_STRING' || upper === 'VARCHAR') {
    return isBinary ? 'VARBINARY' : 'VARCHAR';
  }
  if (upper === 'STRING' || upper === 'CHAR') {
    return isBinary ? 'BINARY' : 'CHAR';
  }

  return name;
}

export function mapMysqlNativeType(
  nativeType: string | number | undefined,
  charsetNr?: number
): CanonicalType {
  const resolved =
    typeof nativeType === 'string' ? nativeType : resolveMysqlFieldTypeName(nativeType, charsetNr);
  const base = resolved.toLowerCase().split('(')[0]?.trim() ?? '';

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
    base === 'tiny_blob' ||
    base === 'blob' ||
    base === 'mediumblob' ||
    base === 'medium_blob' ||
    base === 'longblob' ||
    base === 'long_blob' ||
    base === 'geometry' ||
    (base === 'string' && resolved.toLowerCase().includes('binary'))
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

function toBinaryPreview(buf: Buffer, maxPreviewBytes: number): CellValue {
  const unlimited = !Number.isFinite(maxPreviewBytes) || maxPreviewBytes <= 0;
  const slice = unlimited || buf.byteLength <= maxPreviewBytes ? buf : buf.subarray(0, maxPreviewBytes);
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
 *
 * For text/blob wire types (`BLOB`, `TINY_BLOB`, `MEDIUM_BLOB`, `LONG_BLOB`,
 * `VAR_STRING`, `STRING`, etc.), mysql2's `typeCast` wrapper does not expose
 * `charsetNr`/`characterSet`, so we delegate to `next()` which already decodes
 * text columns using the field's true charset (preserving UTF-8/CJK text) and
 * only returns a `Buffer` for genuine binary columns (charset 63).
 */
export function createMysqlTypeCast(maxPreviewBytes = 256) {
  return (field: MysqlTypeCastField, next: () => unknown): CellValue => {
    const fieldType =
      typeof field.type === 'number'
        ? (MYSQL_TYPE_CODE_NAMES[field.type] ?? '').toUpperCase()
        : String(field.type ?? '').toUpperCase();

    if (fieldType === 'BIT' || fieldType === 'GEOMETRY') {
      const buf = field.buffer();
      if (buf === null) {
        return { kind: 'null' };
      }
      return toBinaryPreview(buf, maxPreviewBytes);
    }

    switch (fieldType) {
      case 'LONGLONG':
      case 'BIGINT': {
        const str = field.string('utf8');
        return str === null ? { kind: 'null' } : { kind: 'bigint', value: str };
      }

      case 'DECIMAL':
      case 'NEWDECIMAL': {
        const str = field.string('utf8');
        return str === null ? { kind: 'null' } : { kind: 'decimal', value: str };
      }

      case 'TINY':
      case 'TINYINT':
      case 'SHORT':
      case 'SMALLINT':
      case 'INT24':
      case 'MEDIUMINT':
      case 'LONG':
      case 'INT':
      case 'FLOAT':
      case 'DOUBLE':
      case 'YEAR': {
        const str = field.string('utf8');
        return str === null ? { kind: 'null' } : { kind: 'number', value: str };
      }

      case 'DATE':
      case 'NEWDATE':
      case 'DATETIME':
      case 'TIMESTAMP':
      case 'TIME': {
        const str = field.string('utf8');
        return str === null ? { kind: 'null' } : { kind: 'datetime', value: str };
      }

      case 'JSON': {
        const str = field.string('utf8');
        return str === null ? { kind: 'null' } : { kind: 'json', value: str };
      }

      default: {
        // Delegate to mysql2's built-in parser so it uses the real field characterSet:
        // returns decoded string (UTF-8 / CJK / etc.) for TEXT/VARCHAR and Buffer for true BLOB/BINARY.
        const val = next();
        if (val === null || val === undefined) {
          return { kind: 'null' };
        }
        if (Buffer.isBuffer(val)) {
          return toBinaryPreview(val, maxPreviewBytes);
        }
        return { kind: 'text', value: String(val) };
      }
    }
  };
}
