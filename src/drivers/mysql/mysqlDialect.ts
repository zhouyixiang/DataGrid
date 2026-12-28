import type {
  CanonicalType,
  CellValue,
  ChangesetPreview,
  DatabaseSpec,
  EditableColumn,
  EditableForeignKey,
  EditableIndex,
  GridChangeset,
  ParameterizedStatement,
  TableDesignDraft,
  TableDetails,
} from '../../../shared/models.js';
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

const VALID_INDEX_TYPES = new Set(['BTREE', 'HASH', 'FULLTEXT', 'SPATIAL', 'RTREE']);
const VALID_FK_ACTIONS = new Set(['RESTRICT', 'CASCADE', 'SET NULL', 'NO ACTION', 'SET DEFAULT']);

export function sanitizeSqlIdentifierToken(value: string, label: string): string {
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9_]+$/.test(trimmed)) {
    throw new Error(`Invalid ${label}: "${value}". Only alphanumeric characters and underscores are allowed.`);
  }
  return trimmed;
}

export function sanitizeIndexType(value: string): string {
  const upper = (value || 'BTREE').trim().toUpperCase();
  if (!VALID_INDEX_TYPES.has(upper)) {
    throw new Error(`Invalid index type: "${value}".`);
  }
  return upper;
}

export function sanitizeFkAction(value: string): string {
  const upper = (value || 'RESTRICT').trim().toUpperCase();
  if (!VALID_FK_ACTIONS.has(upper)) {
    throw new Error(`Invalid foreign key action: "${value}".`);
  }
  return upper;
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

  private cellToParam(value: CellValue): unknown {
    if (value.kind === 'null') {
      return null;
    }
    if (value.kind === 'expression') {
      return value.value;
    }
    if (value.kind === 'binary') {
      return Buffer.from(value.previewHex, 'hex');
    }
    if (value.kind === 'boolean') {
      return value.value === 'true' || value.value === '1' ? 1 : 0;
    }
    return value.value;
  }

  private resolveKeyColumns(table: TableDetails): { columns: string[]; isExact: boolean } {
    const pkCols = table.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
    if (pkCols.length > 0) {
      return { columns: pkCols, isExact: true };
    }
    const uniqueIdx = table.indexes.find((idx) => {
      if (!idx.isUnique || idx.columns.length === 0) return false;
      return idx.columns.every((ic) => {
        const col = table.columns.find((c) => c.name === ic.columnName);
        return col && !col.nullable;
      });
    });
    if (uniqueIdx) {
      return { columns: uniqueIdx.columns.map((c) => c.columnName), isExact: true };
    }
    return { columns: table.columns.map((c) => c.name), isExact: false };
  }

  buildMutations(table: TableDetails, changeset: GridChangeset): ChangesetPreview {
    const target = `${this.quoteIdentifier(changeset.database)}.${this.quoteIdentifier(changeset.table)}`;
    const statements: ParameterizedStatement[] = [];
    const warnings: string[] = [];
    const { columns: keyColumns, isExact } = this.resolveKeyColumns(table);

    if (!isExact && (changeset.updates.length > 0 || changeset.deletes.length > 0)) {
      warnings.push(
        `Table "${changeset.table}" has no primary or non-null unique key; UPDATE/DELETE uses full-row matching with LIMIT 1.`
      );
    }

    const buildWhereClause = (key: Record<string, CellValue>) => {
      const sqlParts: string[] = [];
      const previewParts: string[] = [];
      const params: unknown[] = [];

      for (const colName of keyColumns) {
        if (!(colName in key)) continue;
        const val = key[colName];
        const qCol = this.quoteIdentifier(colName);
        if (!val || val.kind === 'null') {
          sqlParts.push(`${qCol} IS NULL`);
          previewParts.push(`${qCol} IS NULL`);
        } else {
          sqlParts.push(`${qCol} = ?`);
          previewParts.push(`${qCol} = ${this.formatLiteral(val)}`);
          params.push(this.cellToParam(val));
        }
      }
      return { sqlParts, previewParts, params };
    };

    for (const del of changeset.deletes) {
      const { sqlParts, previewParts, params } = buildWhereClause(del.key);
      if (sqlParts.length === 0) continue;
      const limitClause = isExact ? '' : ' LIMIT 1';
      statements.push({
        sql: `DELETE FROM ${target} WHERE ${sqlParts.join(' AND ')}${limitClause}`,
        params,
        previewSql: `DELETE FROM ${target} WHERE ${previewParts.join(' AND ')}${limitClause};`,
      });
    }

    for (const upd of changeset.updates) {
      const changedEntries = Object.entries(upd.changes);
      if (changedEntries.length === 0) continue;
      const { sqlParts, previewParts, params: whereParams } = buildWhereClause(upd.key);
      if (sqlParts.length === 0) continue;

      const setSql: string[] = [];
      const setPreview: string[] = [];
      const setParams: unknown[] = [];
      for (const [colName, val] of changedEntries) {
        const qCol = this.quoteIdentifier(colName);
        if (val.kind === 'null') {
          setSql.push(`${qCol} = NULL`);
          setPreview.push(`${qCol} = NULL`);
        } else if (val.kind === 'expression') {
          setSql.push(`${qCol} = ${val.value}`);
          setPreview.push(`${qCol} = ${val.value}`);
        } else {
          setSql.push(`${qCol} = ?`);
          setPreview.push(`${qCol} = ${this.formatLiteral(val)}`);
          setParams.push(this.cellToParam(val));
        }
      }

      const limitClause = isExact ? '' : ' LIMIT 1';
      statements.push({
        sql: `UPDATE ${target} SET ${setSql.join(', ')} WHERE ${sqlParts.join(' AND ')}${limitClause}`,
        params: [...setParams, ...whereParams],
        previewSql: `UPDATE ${target} SET ${setPreview.join(', ')} WHERE ${previewParts.join(' AND ')}${limitClause};`,
      });
    }

    for (const ins of changeset.inserts) {
      const entries = Object.entries(ins.values);
      if (entries.length === 0) continue;
      const cols = entries.map(([name]) => this.quoteIdentifier(name));
      const placeholders: string[] = [];
      const previewVals: string[] = [];
      const params: unknown[] = [];
      for (const [, val] of entries) {
        if (val.kind === 'null') {
          placeholders.push('NULL');
          previewVals.push('NULL');
        } else if (val.kind === 'expression') {
          placeholders.push(val.value);
          previewVals.push(val.value);
        } else {
          placeholders.push('?');
          previewVals.push(this.formatLiteral(val));
          params.push(this.cellToParam(val));
        }
      }

      statements.push({
        sql: `INSERT INTO ${target} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`,
        params,
        previewSql: `INSERT INTO ${target} (${cols.join(', ')}) VALUES (${previewVals.join(', ')});`,
      });
    }

    return { statements, warnings };
  }

  private formatDefaultValue(col: EditableColumn): string {
    if (col.defaultValue === null) {
      return col.nullable ? ' DEFAULT NULL' : '';
    }
    const raw = col.defaultValue.trim();
    if (!raw && col.defaultValue !== '') {
      return '';
    }
    if (raw.toUpperCase() === 'NULL') {
      return ' DEFAULT NULL';
    }
    if (
      col.defaultIsExpression ||
      /^CURRENT_TIMESTAMP(?:\(\d*\))?$/i.test(raw) ||
      /^NOW\(\d*\)$/i.test(raw)
    ) {
      return ` DEFAULT ${raw}`;
    }
    if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
      return ` DEFAULT ${raw}`;
    }
    return ` DEFAULT '${escapeSqlString(col.defaultValue)}'`;
  }

  private buildColumnDefinition(col: EditableColumn): string {
    const parts: string[] = [
      this.quoteIdentifier(col.name.trim()),
      col.type.trim(),
      col.nullable ? 'NULL' : 'NOT NULL',
    ];
    if (col.isAutoIncrement) {
      parts.push('AUTO_INCREMENT');
    } else {
      const def = this.formatDefaultValue(col);
      if (def) {
        parts.push(def.trimStart());
      }
    }
    if (col.comment.trim()) {
      parts.push(`COMMENT '${escapeSqlString(col.comment.trim())}'`);
    }
    return parts.join(' ');
  }

  private buildIndexDefinition(idx: EditableIndex): string {
    const idxType = sanitizeIndexType(idx.type);
    const prefix = idx.isUnique
      ? 'UNIQUE INDEX'
      : idxType === 'FULLTEXT'
        ? 'FULLTEXT INDEX'
        : idxType === 'SPATIAL'
          ? 'SPATIAL INDEX'
          : 'INDEX';
    const cols = idx.columns
      .map((c) => {
        const quoted = this.quoteIdentifier(c.columnName);
        if (c.subPart !== undefined && c.subPart !== null) {
          if (!Number.isInteger(c.subPart) || c.subPart <= 0) {
            throw new Error(`Invalid index prefix length for column "${c.columnName}": ${String(c.subPart)}`);
          }
          return `${quoted}(${c.subPart})`;
        }
        return quoted;
      })
      .join(', ');
    const using =
      idxType !== 'FULLTEXT' && idxType !== 'SPATIAL' && idxType !== 'BTREE'
        ? ` USING ${idxType}`
        : '';
    const comment = idx.comment.trim() ? ` COMMENT '${escapeSqlString(idx.comment.trim())}'` : '';
    return `${prefix} ${this.quoteIdentifier(idx.name.trim())} (${cols})${using}${comment}`;
  }

  private buildForeignKeyDefinition(fk: EditableForeignKey): string {
    const refTable = fk.referencedDatabase
      ? `${this.quoteIdentifier(fk.referencedDatabase)}.${this.quoteIdentifier(fk.referencedTable)}`
      : this.quoteIdentifier(fk.referencedTable);
    const onDelete = sanitizeFkAction(fk.onDelete || 'RESTRICT');
    const onUpdate = sanitizeFkAction(fk.onUpdate || 'RESTRICT');
    return `CONSTRAINT ${this.quoteIdentifier(fk.name.trim())} FOREIGN KEY (${this.quoteIdentifier(fk.columnName)}) REFERENCES ${refTable} (${this.quoteIdentifier(fk.referencedColumn)}) ON DELETE ${onDelete} ON UPDATE ${onUpdate}`;
  }

  buildCreateDatabaseSql(spec: DatabaseSpec): string {
    const parts = [`CREATE DATABASE ${this.quoteIdentifier(spec.name.trim())}`];
    if (spec.charset?.trim()) {
      parts.push(`CHARACTER SET ${sanitizeSqlIdentifierToken(spec.charset, 'character set')}`);
    }
    if (spec.collation?.trim()) {
      parts.push(`COLLATE ${sanitizeSqlIdentifierToken(spec.collation, 'collation')}`);
    }
    return `${parts.join(' ')};`;
  }

  buildAlterDatabaseSql(spec: DatabaseSpec): string {
    const parts = [`ALTER DATABASE ${this.quoteIdentifier(spec.name.trim())}`];
    if (spec.charset?.trim()) {
      parts.push(`CHARACTER SET ${sanitizeSqlIdentifierToken(spec.charset, 'character set')}`);
    }
    if (spec.collation?.trim()) {
      parts.push(`COLLATE ${sanitizeSqlIdentifierToken(spec.collation, 'collation')}`);
    }
    return `${parts.join(' ')};`;
  }

  buildDropDatabaseSql(database: string): string {
    return `DROP DATABASE ${this.quoteIdentifier(database)};`;
  }

  buildDropTableSql(database: string, table: string): string {
    return `DROP TABLE ${this.quoteIdentifier(database)}.${this.quoteIdentifier(table)};`;
  }

  buildTruncateTableSql(database: string, table: string): string {
    return `TRUNCATE TABLE ${this.quoteIdentifier(database)}.${this.quoteIdentifier(table)};`;
  }

  buildCreateTableSql(draft: TableDesignDraft): string {
    const target = `${this.quoteIdentifier(draft.database)}.${this.quoteIdentifier(draft.tableName.trim())}`;
    const lines: string[] = [];

    for (const col of draft.columns) {
      if (!col.name.trim() || !col.type.trim()) continue;
      lines.push(`  ${this.buildColumnDefinition(col)}`);
    }

    const pkCols = draft.columns.filter((c) => c.isPrimaryKey && c.name.trim());
    if (pkCols.length > 0) {
      lines.push(`  PRIMARY KEY (${pkCols.map((c) => this.quoteIdentifier(c.name.trim())).join(', ')})`);
    }

    for (const idx of draft.indexes) {
      if (!idx.name.trim() || idx.columns.length === 0) continue;
      lines.push(`  ${this.buildIndexDefinition(idx)}`);
    }

    for (const fk of draft.foreignKeys) {
      if (!fk.name.trim() || !fk.columnName || !fk.referencedTable || !fk.referencedColumn) continue;
      lines.push(`  ${this.buildForeignKeyDefinition(fk)}`);
    }

    const tableOpts: string[] = [];
    if (draft.engine?.trim()) {
      tableOpts.push(`ENGINE=${sanitizeSqlIdentifierToken(draft.engine, 'engine')}`);
    }
    if (draft.charset?.trim()) {
      tableOpts.push(`DEFAULT CHARSET=${sanitizeSqlIdentifierToken(draft.charset, 'character set')}`);
    }
    if (draft.collation?.trim()) {
      tableOpts.push(`COLLATE=${sanitizeSqlIdentifierToken(draft.collation, 'collation')}`);
    }
    if (draft.comment.trim()) tableOpts.push(`COMMENT='${escapeSqlString(draft.comment.trim())}'`);

    const suffix = tableOpts.length > 0 ? ` ${tableOpts.join(' ')}` : '';
    return `CREATE TABLE ${target} (\n${lines.join(',\n')}\n)${suffix};`;
  }

  buildAlterTableSql(original: TableDetails, draft: TableDesignDraft): string[] {
    const db = this.quoteIdentifier(draft.database);
    const origTarget = `${db}.${this.quoteIdentifier(original.table)}`;
    const clauses: string[] = [];

    const origColMap = new Map(original.columns.map((c) => [c.name, c]));
    const origIdxMap = new Map(original.indexes.filter((i) => !i.isPrimary).map((i) => [i.name, i]));
    const origFkMap = new Map(original.foreignKeys.map((fk) => [fk.name, fk]));

    const draftColByOrig = new Map(
      draft.columns.filter((c) => c.originalName).map((c) => [c.originalName!, c])
    );
    const draftIdxByOrig = new Map(
      draft.indexes.filter((i) => i.originalName).map((i) => [i.originalName!, i])
    );
    const draftFkByOrig = new Map(
      draft.foreignKeys.filter((fk) => fk.originalName).map((fk) => [fk.originalName!, fk])
    );

    const fkChanged = (orig: TableDetails['foreignKeys'][number], next: EditableForeignKey) =>
      orig.name !== next.name.trim() ||
      orig.columnName !== next.columnName ||
      orig.referencedDatabase !== next.referencedDatabase ||
      orig.referencedTable !== next.referencedTable ||
      orig.referencedColumn !== next.referencedColumn ||
      orig.onUpdate.toUpperCase() !== next.onUpdate.toUpperCase() ||
      orig.onDelete.toUpperCase() !== next.onDelete.toUpperCase();

    const idxChanged = (orig: TableDetails['indexes'][number], next: EditableIndex) => {
      if (orig.name !== next.name.trim()) return true;
      if (orig.isUnique !== next.isUnique) return true;
      if ((orig.type || 'BTREE').toUpperCase() !== (next.type || 'BTREE').toUpperCase()) return true;
      if ((orig.comment ?? '') !== next.comment.trim()) return true;
      if (orig.columns.length !== next.columns.length) return true;
      return orig.columns.some(
        (c, i) =>
          c.columnName !== next.columns[i].columnName ||
          (c.subPart ?? undefined) !== (next.columns[i].subPart ?? undefined)
      );
    };

    const colChanged = (orig: TableDetails['columns'][number], next: EditableColumn) =>
      orig.name !== next.name.trim() ||
      orig.nativeType.toLowerCase() !== next.type.trim().toLowerCase() ||
      orig.nullable !== next.nullable ||
      (orig.defaultValue ?? null) !== (next.defaultValue ?? null) ||
      orig.isAutoIncrement !== next.isAutoIncrement ||
      (orig.comment ?? '') !== next.comment.trim();

    // 1. Drop removed/modified foreign keys
    for (const [name, origFk] of origFkMap) {
      const nextFk = draftFkByOrig.get(name);
      if (!nextFk || fkChanged(origFk, nextFk)) {
        clauses.push(`DROP FOREIGN KEY ${this.quoteIdentifier(name)}`);
      }
    }

    // 2. Drop removed/modified indexes
    for (const [name, origIdx] of origIdxMap) {
      const nextIdx = draftIdxByOrig.get(name);
      if (!nextIdx || idxChanged(origIdx, nextIdx)) {
        clauses.push(`DROP INDEX ${this.quoteIdentifier(name)}`);
      }
    }

    // 3. Drop removed columns
    for (const name of origColMap.keys()) {
      if (!draftColByOrig.has(name)) {
        clauses.push(`DROP COLUMN ${this.quoteIdentifier(name)}`);
      }
    }

    // 4. Primary key changes
    const origPk = original.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
    const nextPk = draft.columns.filter((c) => c.isPrimaryKey && c.name.trim()).map((c) => c.name.trim());
    const pkChanged =
      origPk.length !== nextPk.length || origPk.some((name, i) => name !== nextPk[i]);
    if (pkChanged) {
      if (origPk.length > 0) {
        clauses.push('DROP PRIMARY KEY');
      }
      if (nextPk.length > 0) {
        clauses.push(`ADD PRIMARY KEY (${nextPk.map((n) => this.quoteIdentifier(n)).join(', ')})`);
      }
    }

    // 5. Add new columns
    for (const col of draft.columns) {
      if (!col.originalName && col.name.trim() && col.type.trim()) {
        clauses.push(`ADD COLUMN ${this.buildColumnDefinition(col)}`);
      }
    }

    // 6. Modify / rename existing columns
    for (const col of draft.columns) {
      if (!col.originalName) continue;
      const origCol = origColMap.get(col.originalName);
      if (!origCol || !colChanged(origCol, col)) continue;
      if (origCol.name !== col.name.trim()) {
        clauses.push(
          `CHANGE COLUMN ${this.quoteIdentifier(origCol.name)} ${this.buildColumnDefinition(col)}`
        );
      } else {
        clauses.push(`MODIFY COLUMN ${this.buildColumnDefinition(col)}`);
      }
    }

    // 7. Add new/modified indexes
    for (const idx of draft.indexes) {
      if (!idx.name.trim() || idx.columns.length === 0) continue;
      const origIdx = idx.originalName ? origIdxMap.get(idx.originalName) : undefined;
      if (!origIdx || idxChanged(origIdx, idx)) {
        clauses.push(`ADD ${this.buildIndexDefinition(idx)}`);
      }
    }

    // 8. Add new/modified foreign keys
    for (const fk of draft.foreignKeys) {
      if (!fk.name.trim() || !fk.columnName || !fk.referencedTable || !fk.referencedColumn) continue;
      const origFk = fk.originalName ? origFkMap.get(fk.originalName) : undefined;
      if (!origFk || fkChanged(origFk, fk)) {
        clauses.push(`ADD ${this.buildForeignKeyDefinition(fk)}`);
      }
    }

    // 9. Table options
    if (draft.engine?.trim() && draft.engine.trim() !== (original.engine ?? '')) {
      clauses.push(`ENGINE=${sanitizeSqlIdentifierToken(draft.engine, 'engine')}`);
    }
    if (draft.comment.trim() !== (original.comment ?? '')) {
      clauses.push(`COMMENT='${escapeSqlString(draft.comment.trim())}'`);
    }
    if (draft.collation?.trim() && draft.collation.trim() !== (original.collation ?? '')) {
      const cs = draft.charset?.trim()
        ? `CHARACTER SET ${sanitizeSqlIdentifierToken(draft.charset, 'character set')} `
        : '';
      clauses.push(`CONVERT TO ${cs}COLLATE ${sanitizeSqlIdentifierToken(draft.collation, 'collation')}`);
    }

    // 10. Rename table
    const nextTableName = draft.tableName.trim();
    if (nextTableName && nextTableName !== original.table) {
      clauses.push(`RENAME TO ${db}.${this.quoteIdentifier(nextTableName)}`);
    }

    if (clauses.length === 0) {
      return [];
    }
    return [`ALTER TABLE ${origTarget}\n  ${clauses.join(',\n  ')};`];
  }

  formatLiteral(value: CellValue): string {
    switch (value.kind) {
      case 'null':
        return 'NULL';
      case 'expression':
        return value.value;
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
