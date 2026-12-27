import type { CanonicalType, CellValue } from '../../../shared/models.js';
import type { ISqlDialect, SqlStatementSpan, TableDataRequest } from '../types.js';
import { mapMysqlNativeType } from './mysqlTypes.js';

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function escapeSqlString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\0/g, '\\0');
}

export class MySqlDialect implements ISqlDialect {
  quoteIdentifier(name: string): string {
    return `\`${name.replace(/`/g, '``')}\``;
  }

  mapColumnType(nativeType: string): CanonicalType {
    return mapMysqlNativeType(nativeType);
  }

  buildSelectQuery(req: TableDataRequest): { sql: string; params: unknown[] } {
    const target = `${this.quoteIdentifier(req.database)}.${this.quoteIdentifier(req.table)}`;
    const parts: string[] = [`SELECT * FROM ${target}`];

    const where = req.where?.trim();
    if (where) {
      parts.push(`WHERE ${where}`);
    }

    const orderBy = req.orderBy?.trim();
    if (orderBy) {
      parts.push(`ORDER BY ${orderBy}`);
    }

    parts.push('LIMIT ? OFFSET ?');
    return {
      sql: parts.join(' '),
      params: [req.limit, req.offset],
    };
  }

  formatLiteral(value: CellValue): string {
    switch (value.kind) {
      case 'null':
        return 'NULL';
      case 'number':
      case 'bigint':
      case 'decimal':
        return value.value;
      case 'boolean':
        return value.value === 'true' || value.value === '1' ? '1' : '0';
      case 'binary':
        return `X'${value.previewHex}'`;
      case 'text':
      case 'datetime':
      case 'json':
        return `'${escapeSqlString(value.value)}'`;
    }
  }

  /**
   * Splits a MySQL script into individual statements while respecting:
   * - single quotes ('...'), double quotes ("..."), backticks (`...`)
   * - backslash escapes inside string literals
   * - `-- ...` comments (standard MySQL `--` followed by whitespace/EOF)
   * - `# ...` comments
   * - `/* ... *\/` block comments (including conditional comments)
   * - `DELIMITER <token>` client directives
   */
  splitStatements(sql: string): SqlStatementSpan[] {
    const spans: SqlStatementSpan[] = [];
    const len = sql.length;

    let delimiter = ';';
    let pos = 0;
    let stmtStart = 0;
    let hasCode = false;

    const pushStatement = (endOffset: number) => {
      if (!hasCode) {
        return;
      }
      // Trim leading and trailing whitespace while preserving accurate offsets
      let s = stmtStart;
      let e = endOffset;
      while (s < e && isWhitespace(sql[s])) {
        s++;
      }
      while (e > s && isWhitespace(sql[e - 1])) {
        e--;
      }
      if (s < e) {
        spans.push({
          sql: sql.slice(s, e),
          startOffset: s,
          endOffset: e,
        });
      }
    };

    while (pos < len) {
      const ch = sql[pos];
      const next = pos + 1 < len ? sql[pos + 1] : '';

      // Check for DELIMITER directive at the start of a line (before any code in current stmt)
      if (!hasCode && (pos === 0 || sql[pos - 1] === '\n' || sql[pos - 1] === '\r')) {
        let probe = pos;
        while (probe < len && (sql[probe] === ' ' || sql[probe] === '\t')) {
          probe++;
        }
        const remaining = sql.slice(probe);
        const match = /^DELIMITER[ \t]+(\S+)[ \t]*(?:\r?\n|$)/i.exec(remaining);
        if (match) {
          delimiter = match[1];
          pos = probe + match[0].length;
          stmtStart = pos;
          hasCode = false;
          continue;
        }
      }

      // Skip whitespace
      if (isWhitespace(ch)) {
        pos++;
        continue;
      }

      // Single-line `#` comment
      if (ch === '#') {
        const nl = sql.indexOf('\n', pos + 1);
        pos = nl === -1 ? len : nl + 1;
        if (!hasCode) {
          stmtStart = pos;
        }
        continue;
      }

      // Single-line `--` comment (MySQL requires whitespace, control char, or EOF after `--`)
      if (ch === '-' && next === '-') {
        const after = pos + 2 < len ? sql[pos + 2] : '';
        if (after === '' || isWhitespace(after)) {
          const nl = sql.indexOf('\n', pos + 2);
          pos = nl === -1 ? len : nl + 1;
          if (!hasCode) {
            stmtStart = pos;
          }
          continue;
        }
      }

      // Block comment `/* ... */`
      if (ch === '/' && next === '*') {
        const close = sql.indexOf('*/', pos + 2);
        const isConditional = pos + 2 < len && sql[pos + 2] === '!';
        if (close === -1) {
          pos = len;
        } else {
          pos = close + 2;
        }
        if (isConditional) {
          hasCode = true;
        } else if (!hasCode) {
          stmtStart = pos;
        }
        continue;
      }

      // Active delimiter match
      if (delimiter.length > 0 && sql.startsWith(delimiter, pos)) {
        pushStatement(pos);
        pos += delimiter.length;
        stmtStart = pos;
        hasCode = false;
        continue;
      }

      // Single-quoted string literal
      if (ch === "'") {
        hasCode = true;
        pos++;
        while (pos < len) {
          const c = sql[pos];
          if (c === '\\') {
            pos += 2;
            continue;
          }
          if (c === "'") {
            if (pos + 1 < len && sql[pos + 1] === "'") {
              pos += 2;
              continue;
            }
            pos++;
            break;
          }
          pos++;
        }
        continue;
      }

      // Double-quoted string literal
      if (ch === '"') {
        hasCode = true;
        pos++;
        while (pos < len) {
          const c = sql[pos];
          if (c === '\\') {
            pos += 2;
            continue;
          }
          if (c === '"') {
            if (pos + 1 < len && sql[pos + 1] === '"') {
              pos += 2;
              continue;
            }
            pos++;
            break;
          }
          pos++;
        }
        continue;
      }

      // Backtick identifier
      if (ch === '`') {
        hasCode = true;
        pos++;
        while (pos < len) {
          if (sql[pos] === '`') {
            if (pos + 1 < len && sql[pos + 1] === '`') {
              pos += 2;
              continue;
            }
            pos++;
            break;
          }
          pos++;
        }
        continue;
      }

      // Regular code character
      hasCode = true;
      pos++;
    }

    pushStatement(len);
    return spans;
  }
}
