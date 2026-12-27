export interface TableAliasRef {
  database?: string;
  table: string;
  alias: string;
}

export type CursorContext =
  | { kind: 'qualifier'; qualifier: string; aliases: TableAliasRef[] }
  | { kind: 'table_source'; aliases: TableAliasRef[] }
  | { kind: 'join_on'; aliases: TableAliasRef[] }
  | { kind: 'general'; aliases: TableAliasRef[] };

const RESERVED_AFTER_TABLE = new Set([
  'WHERE',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'OUTER',
  'CROSS',
  'FULL',
  'ON',
  'SET',
  'VALUES',
  'GROUP',
  'ORDER',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTO',
  'USING',
  'SELECT',
  'FROM',
]);

function cleanIdent(raw: string): string {
  return raw.replace(/`/g, '').trim();
}

/**
 * Fault-tolerant extractor for table aliases across FROM / JOIN / UPDATE clauses.
 * Works cleanly on incomplete SQL typed mid-edit (e.g. `SELECT u. FROM users u`).
 */
export function extractTableAliases(sql: string): TableAliasRef[] {
  const aliases: TableAliasRef[] = [];
  const regex =
    /\b(?:FROM|JOIN|UPDATE|INTO)\s+(`?(?:[^`\s,.]+)`?(?:\.`?(?:[^`\s,.]+)`?)?)(?:\s+(?:AS\s+)?(`?[^\s,();.]+`?))?/gi;

  let match: RegExpExecArray | null;
  while ((match = regex.exec(sql)) !== null) {
    const rawTarget = match[1];
    const rawAlias = match[2];

    const parts = rawTarget.split('.').map(cleanIdent).filter(Boolean);
    if (parts.length === 0) continue;

    const database = parts.length > 1 ? parts[0] : undefined;
    const table = parts.length > 1 ? parts[1] : parts[0];

    let alias = table;
    if (rawAlias) {
      const cleaned = cleanIdent(rawAlias);
      if (cleaned && !RESERVED_AFTER_TABLE.has(cleaned.toUpperCase())) {
        alias = cleaned;
      }
    }

    if (!aliases.some((a) => a.table === table && a.alias === alias && a.database === database)) {
      aliases.push({ database, table, alias });
    }
  }

  return aliases;
}

export function analyzeCursorContext(sql: string, offset: number): CursorContext {
  const aliases = extractTableAliases(sql);
  const before = sql.slice(0, Math.max(0, offset));

  // Case 1: Qualified completion `u.` or `mydb.`
  const qualMatch = /(`?[A-Za-z0-9_$]+`?)\.\s*[A-Za-z0-9_$]*$/.exec(before);
  if (qualMatch) {
    return {
      kind: 'qualifier',
      qualifier: cleanIdent(qualMatch[1]),
      aliases,
    };
  }

  // Case 2: After ON inside a JOIN clause
  if (/\bJOIN\b[\s\S]*\bON\s+[^;]*$/i.test(before) && !/\b(?:WHERE|GROUP|ORDER|LIMIT)\b/i.test(before.slice(before.toUpperCase().lastIndexOf('ON')))) {
    return { kind: 'join_on', aliases };
  }

  // Case 3: Immediately after FROM / JOIN / UPDATE / INTO
  if (/\b(?:FROM|JOIN|UPDATE|INTO)\s+[`A-Za-z0-9_$.]*$/i.test(before)) {
    return { kind: 'table_source', aliases };
  }

  return { kind: 'general', aliases };
}

export const MYSQL_KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN',
  'ON', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET', 'DISTINCT',
  'INSERT INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE FROM', 'CREATE TABLE',
  'ALTER TABLE', 'DROP TABLE', 'TRUNCATE TABLE', 'SHOW TABLES', 'EXPLAIN',
  'AND', 'OR', 'NOT', 'IN', 'IS NULL', 'IS NOT NULL', 'LIKE', 'BETWEEN',
  'AS', 'ASC', 'DESC', 'UNION', 'UNION ALL', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
];

export const MYSQL_FUNCTIONS = [
  'COUNT()', 'SUM()', 'AVG()', 'MIN()', 'MAX()', 'COALESCE()', 'IFNULL()',
  'CONCAT()', 'SUBSTRING()', 'LOWER()', 'UPPER()', 'TRIM()', 'LENGTH()',
  'NOW()', 'CURDATE()', 'DATE_FORMAT()', 'DATEDIFF()', 'JSON_EXTRACT()',
  'GROUP_CONCAT()', 'DISTINCT', 'CAST()',
];
