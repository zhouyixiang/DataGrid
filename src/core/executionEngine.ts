import type {
  EditableResultTable,
  QueryColumn,
  QueryExecutionLogEntry,
  ResultTabData,
  TableDetails,
} from '../../shared/models.js';
import type { DriverRegistry } from '../drivers/registry.js';
import type { ISqlDialect } from '../drivers/types.js';
import type { ConnectionManager } from './connectionManager.js';
import type { ConsoleBinding } from './consoleManager.js';
import { parseMysqlExplainJson } from './explainParser.js';
import type { MetadataCache } from './metadataCache.js';
import type { QueryHistoryStore } from './queryHistory.js';

function stripLeadingComments(sql: string): string {
  let pos = 0;
  const len = sql.length;
  while (pos < len) {
    while (pos < len && /\s/.test(sql[pos])) {
      pos++;
    }
    if (sql.startsWith('--', pos)) {
      const nl = sql.indexOf('\n', pos + 2);
      pos = nl === -1 ? len : nl + 1;
      continue;
    }
    if (sql[pos] === '#') {
      const nl = sql.indexOf('\n', pos + 1);
      pos = nl === -1 ? len : nl + 1;
      continue;
    }
    if (sql.startsWith('/*', pos) && !sql.startsWith('/*!', pos)) {
      const close = sql.indexOf('*/', pos + 2);
      pos = close === -1 ? len : close + 2;
      continue;
    }
    break;
  }
  return sql.slice(pos).trim();
}

function maskStringsAndComments(sql: string): string {
  let out = '';
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ' ';
      i++;
      while (i < len) {
        if (sql[i] === '\\' && quote !== '`') {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          if (i + 1 < len && sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (sql.startsWith('--', i) && (i + 2 >= len || /\s/.test(sql[i + 2]))) {
      const nl = sql.indexOf('\n', i + 2);
      i = nl === -1 ? len : nl + 1;
      out += ' ';
      continue;
    }
    if (ch === '#') {
      const nl = sql.indexOf('\n', i + 1);
      i = nl === -1 ? len : nl + 1;
      out += ' ';
      continue;
    }
    if (sql.startsWith('/*', i)) {
      const close = sql.indexOf('*/', i + 2);
      i = close === -1 ? len : close + 2;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function detectDangerousStatement(sql: string): { dangerous: boolean; reason?: string } {
  const cleaned = maskStringsAndComments(stripLeadingComments(sql)).trim();
  const upper = cleaned.toUpperCase();

  if (/^DROP\s+/i.test(upper)) {
    return { dangerous: true, reason: 'DROP statement permanently removes database objects.' };
  }
  if (/^TRUNCATE\s+/i.test(upper)) {
    return { dangerous: true, reason: 'TRUNCATE removes all rows from the table.' };
  }
  if (/^DELETE\s+/i.test(upper) && !/\bWHERE\b/i.test(upper)) {
    return { dangerous: true, reason: 'DELETE statement has no WHERE clause and affects all rows.' };
  }
  if (/^UPDATE\s+/i.test(upper) && !/\bWHERE\b/i.test(upper)) {
    return { dangerous: true, reason: 'UPDATE statement has no WHERE clause and affects all rows.' };
  }

  return { dangerous: false };
}

/**
 * Appends a default `LIMIT (pageSize + 1) [OFFSET offset]` to top-level `SELECT` / `WITH`
 * queries that do not already specify a top-level `LIMIT`, `INTO`, `FOR UPDATE`, `FOR SHARE`,
 * `LOCK IN SHARE MODE`, or `PROCEDURE` clause.
 * Subqueries containing `LIMIT` inside parentheses do not suppress the outer limit.
 */
export function applyDefaultLimit(
  sql: string,
  defaultLimit: number,
  offset = 0
): { sql: string; limitApplied: boolean; fetchLimit?: number; offset?: number } {
  if (!Number.isFinite(defaultLimit) || defaultLimit <= 0) {
    return { sql, limitApplied: false };
  }
  const limit = Math.floor(defaultLimit);
  const safeOffset = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  const stripped = stripLeadingComments(sql);
  if (!/^(?:SELECT|WITH)\b/i.test(stripped)) {
    return { sql, limitApplied: false };
  }

  // Mask strings, comments, and parenthesized groups so we only inspect top-level keywords
  let topLevel = '';
  let i = 0;
  let depth = 0;
  const len = stripped.length;
  while (i < len) {
    const ch = stripped[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      if (depth === 0) topLevel += ' ';
      i++;
      while (i < len) {
        if (stripped[i] === '\\' && quote !== '`') {
          i += 2;
          continue;
        }
        if (stripped[i] === quote) {
          if (i + 1 < len && stripped[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (stripped.startsWith('--', i) && (i + 2 >= len || /\s/.test(stripped[i + 2]))) {
      const nl = stripped.indexOf('\n', i + 2);
      i = nl === -1 ? len : nl + 1;
      if (depth === 0) topLevel += ' ';
      continue;
    }
    if (ch === '#') {
      const nl = stripped.indexOf('\n', i + 1);
      i = nl === -1 ? len : nl + 1;
      if (depth === 0) topLevel += ' ';
      continue;
    }
    if (stripped.startsWith('/*', i)) {
      const close = stripped.indexOf('*/', i + 2);
      i = close === -1 ? len : close + 2;
      if (depth === 0) topLevel += ' ';
      continue;
    }
    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (depth === 0) {
      topLevel += ch;
    }
    i++;
  }

  if (
    /\bLIMIT\b/i.test(topLevel) ||
    /\bINTO\b/i.test(topLevel) ||
    /\bFOR\s+UPDATE\b/i.test(topLevel) ||
    /\bFOR\s+SHARE\b/i.test(topLevel) ||
    /\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(topLevel) ||
    /\bPROCEDURE\b/i.test(topLevel)
  ) {
    return { sql, limitApplied: false };
  }

  const withoutTrailingSemi = sql.trimEnd().replace(/;+\s*$/, '');
  const offsetClause = safeOffset > 0 ? ` OFFSET ${safeOffset}` : '';
  return {
    sql: `${withoutTrailingSemi} LIMIT ${limit + 1}${offsetClause}`,
    limitApplied: true,
    fetchLimit: limit,
    offset: safeOffset,
  };
}

export function isMutatingStatement(sql: string): boolean {
  const cleaned = stripLeadingComments(sql);
  const firstWord = cleaned.split(/\s+/)[0]?.toUpperCase() ?? '';
  return [
    'INSERT',
    'UPDATE',
    'DELETE',
    'REPLACE',
    'CREATE',
    'ALTER',
    'DROP',
    'TRUNCATE',
    'RENAME',
    'GRANT',
    'REVOKE',
    'LOCK',
    'CALL',
    'LOAD',
    'HANDLER',
    'FLUSH',
    'RESET',
    'PURGE',
    'KILL',
    'OPTIMIZE',
    'REPAIR',
    'INSTALL',
    'UNINSTALL',
    'SHUTDOWN',
  ].includes(firstWord);
}

function makeTabTitle(sql: string, index: number): string {
  const oneLine = stripLeadingComments(sql).replace(/\s+/g, ' ').trim();
  if (!oneLine) {
    return `Result ${index}`;
  }
  const match = /\bFROM\s+`?([\w.]+)`?/i.exec(oneLine);
  if (match) {
    return match[1].slice(0, 24);
  }
  return oneLine.length > 22 ? `${oneLine.slice(0, 22)}…` : oneLine;
}

export function detectSingleTableOrigin(
  columns: QueryColumn[]
): { database: string; table: string } | undefined {
  if (columns.length === 0) {
    return undefined;
  }
  const firstDb = columns[0].database?.trim();
  const firstTable = columns[0].table?.trim();
  if (!firstDb || !firstTable) {
    return undefined;
  }
  for (const col of columns) {
    if (col.database !== firstDb || col.table !== firstTable) {
      return undefined;
    }
  }
  return { database: firstDb, table: firstTable };
}

export function evaluateEditableTable(
  details: TableDetails,
  columns: QueryColumn[],
  readOnly: boolean
): EditableResultTable {
  if (readOnly) {
    return {
      database: details.database,
      table: details.table,
      details,
      canEdit: false,
      reason: 'Connection is Read-Only.',
    };
  }
  const present = new Set(columns.map((c) => c.name.toLowerCase()));
  const pkCols = details.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
  if (pkCols.length > 0) {
    const hasAllPk = pkCols.every((name) => present.has(name.toLowerCase()));
    return {
      database: details.database,
      table: details.table,
      details,
      canEdit: hasAllPk,
      reason: hasAllPk
        ? undefined
        : `Include primary key column(s) (${pkCols.join(', ')}) in SELECT to edit inline.`,
    };
  }

  const uniqueIdx = details.indexes.find((idx) => {
    if (!idx.isUnique || idx.columns.length === 0) return false;
    return idx.columns.every((ic) => {
      const col = details.columns.find((c) => c.name === ic.columnName);
      return col && !col.nullable;
    });
  });
  if (uniqueIdx) {
    const hasAll = uniqueIdx.columns.every((ic) => present.has(ic.columnName.toLowerCase()));
    return {
      database: details.database,
      table: details.table,
      details,
      canEdit: hasAll,
      reason: hasAll
        ? undefined
        : `Include unique key column(s) (${uniqueIdx.columns.map((c) => c.columnName).join(', ')}) to edit inline.`,
    };
  }

  const hasAllCols = details.columns.every((c) => present.has(c.name.toLowerCase()));
  return {
    database: details.database,
    table: details.table,
    details,
    canEdit: hasAllCols,
    reason: hasAllCols
      ? undefined
      : 'Table has no primary/unique key; include all columns in SELECT to edit inline.',
  };
}

export function wrapSqlWithOrderAndLimit(
  sql: string,
  dialect: ISqlDialect,
  pageSize: number,
  offset = 0,
  sortColumn?: string,
  sortDirection?: 'asc' | 'desc'
): { sql: string; limitApplied: boolean; fetchLimit?: number; offset?: number } {
  if (!sortColumn || !sortDirection) {
    return applyDefaultLimit(sql, pageSize, offset);
  }
  const cleanSql = sql.trimEnd().replace(/;+\s*$/, '');
  const limit = Math.max(1, Math.floor(pageSize));
  const safeOffset = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  const dir = sortDirection === 'desc' ? 'DESC' : 'ASC';
  const offsetClause = safeOffset > 0 ? ` OFFSET ${safeOffset}` : '';
  return {
    sql: `SELECT * FROM (${cleanSql}) AS _dg_sort ORDER BY ${dialect.quoteIdentifier(sortColumn)} ${dir} LIMIT ${limit + 1}${offsetClause}`,
    limitApplied: true,
    fetchLimit: limit,
    offset: safeOffset,
  };
}

export class ExecutionEngine {
  private tabs: ResultTabData[] = [];
  private activeTabId: string | undefined;
  private logs: QueryExecutionLogEntry[] = [];
  private readonly cancelledTabIds = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private tabCounter = 1;

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly historyStore: QueryHistoryStore,
    private readonly metadataCache?: MetadataCache,
    private readonly registry?: DriverRegistry
  ) {}

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  getState(): {
    tabs: ResultTabData[];
    activeTabId?: string;
    logs: QueryExecutionLogEntry[];
  } {
    return {
      tabs: this.tabs,
      activeTabId: this.activeTabId,
      logs: this.logs,
    };
  }

  getTab(tabId: string): ResultTabData | undefined {
    return this.tabs.find((t) => t.id === tabId);
  }

  setActiveTab(tabId: string): void {
    if (this.tabs.some((t) => t.id === tabId)) {
      this.activeTabId = tabId;
      this.emit();
    }
  }

  closeTab(tabId: string): void {
    const idx = this.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) {
      return;
    }
    this.tabs.splice(idx, 1);
    if (this.activeTabId === tabId) {
      this.activeTabId = this.tabs[Math.min(idx, this.tabs.length - 1)]?.id;
    }
    this.emit();
  }

  togglePin(tabId: string): void {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (tab) {
      tab.pinned = !tab.pinned;
      this.emit();
    }
  }

  clearLogs(): void {
    this.logs = [];
    this.emit();
  }

  recordLog(entry: Omit<QueryExecutionLogEntry, 'id'>): QueryExecutionLogEntry {
    const fullEntry: QueryExecutionLogEntry = {
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      ...entry,
    };
    this.logs = [fullEntry, ...this.logs].slice(0, 200);
    void this.historyStore.add(fullEntry);
    this.emit();
    return fullEntry;
  }

  async cancelTab(tabId: string): Promise<void> {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab || (!tab.isRunning && !tab.isPaging)) {
      return;
    }
    this.cancelledTabIds.add(tabId);
    const session = this.connectionManager.getSession(tab.connectionId);
    if (session) {
      await session.cancelCurrentQuery().catch(() => undefined);
    }
  }

  async loadTabPage(
    tabId: string,
    pageIndex: number,
    nextPageSize?: number,
    sortColumn?: string | null,
    sortDirection?: 'asc' | 'desc' | null
  ): Promise<void> {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab || tab.isRunning || tab.isPaging) {
      return;
    }

    const conn = this.connectionManager.getConnection(tab.connectionId);
    if (!conn) {
      tab.error = 'Connection no longer exists.';
      this.emit();
      return;
    }

    const nextSortCol =
      sortColumn === undefined ? tab.sortColumn : sortColumn || undefined;
    const nextSortDir =
      sortColumn === undefined
        ? tab.sortDirection
        : sortColumn && sortDirection
          ? sortDirection
          : undefined;

    const pageSize = Math.max(
      1,
      Math.floor(nextPageSize ?? tab.pageSize ?? tab.appliedLimit ?? 500)
    );
    const safePageIndex = Math.max(0, Math.floor(pageIndex));
    const offset = safePageIndex * pageSize;
    const dialect = this.registry?.get(conn.driver).dialect;
    const limited =
      nextSortCol && nextSortDir && dialect
        ? wrapSqlWithOrderAndLimit(tab.sql, dialect, pageSize, offset, nextSortCol, nextSortDir)
        : applyDefaultLimit(tab.sql, pageSize, offset);
    if (!limited.limitApplied) {
      return;
    }

    tab.isPaging = true;
    tab.error = undefined;
    this.emit();

    const startedAt = new Date().toISOString();
    const start = performance.now();

    try {
      const session = await this.connectionManager.connect(tab.connectionId);
      if (tab.database) {
        await session.useDatabase(tab.database);
      }

      const result = await session.execute(limited.sql);
      const durationMs = result.durationMs ?? Math.round((performance.now() - start) * 100) / 100;
      const hasMore = result.rows.length > pageSize;
      if (hasMore) {
        result.rows = result.rows.slice(0, pageSize);
        result.rowCount = pageSize;
      }

      tab.isPaging = false;
      tab.result = result;
      tab.paginated = true;
      tab.pageIndex = safePageIndex;
      tab.pageSize = pageSize;
      tab.appliedLimit = pageSize;
      tab.hasMoreRows = hasMore;
      tab.sortColumn = nextSortCol;
      tab.sortDirection = nextSortDir;
      tab.executedAt = startedAt;
      this.cancelledTabIds.delete(tab.id);

      this.recordLog({
        connectionId: conn.id,
        connectionName: conn.name,
        database: tab.database,
        sql: limited.sql,
        startedAt,
        durationMs,
        rowCount: result.columns.length > 0 ? result.rowCount : undefined,
        affectedRows: result.affectedRows,
        status: 'ok',
      });
    } catch (err) {
      const durationMs = Math.round((performance.now() - start) * 100) / 100;
      const wasCancelled = this.cancelledTabIds.delete(tab.id);
      const message = err instanceof Error ? err.message : String(err);
      tab.isPaging = false;
      tab.error = wasCancelled ? 'Query cancelled.' : message;

      this.recordLog({
        connectionId: conn.id,
        connectionName: conn.name,
        database: tab.database,
        sql: limited.sql,
        startedAt,
        durationMs,
        status: wasCancelled ? 'cancelled' : 'error',
        error: tab.error,
      });
    }
  }

  async countTabRows(tabId: string): Promise<number> {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab || tab.isCounting) {
      return tab?.totalRowCount ?? 0;
    }
    const conn = this.connectionManager.getConnection(tab.connectionId);
    if (!conn) {
      throw new Error('Connection no longer exists.');
    }
    const cleanSql = tab.sql.trimEnd().replace(/;+\s*$/, '');
    const countSql = `SELECT COUNT(*) AS total FROM (${cleanSql}) AS _dg_cnt`;
    tab.isCounting = true;
    this.emit();

    const startedAt = new Date().toISOString();
    const start = performance.now();
    try {
      const session = await this.connectionManager.connect(tab.connectionId);
      if (tab.database) {
        await session.useDatabase(tab.database);
      }
      const res = await session.execute(countSql);
      const durationMs = res.durationMs ?? Math.round((performance.now() - start) * 100) / 100;
      const cell = res.rows[0]?.[0];
      const total =
        cell && cell.kind !== 'null' && cell.kind !== 'binary'
          ? Number.parseInt(cell.value, 10)
          : 0;
      const safeTotal = Number.isFinite(total) ? total : 0;
      tab.totalRowCount = safeTotal;
      tab.isCounting = false;

      this.recordLog({
        connectionId: conn.id,
        connectionName: conn.name,
        database: tab.database,
        sql: countSql,
        startedAt,
        durationMs,
        rowCount: 1,
        status: 'ok',
      });
      return safeTotal;
    } catch (err) {
      tab.isCounting = false;
      this.recordLog({
        connectionId: conn.id,
        connectionName: conn.name,
        database: tab.database,
        sql: countSql,
        startedAt,
        durationMs: Math.round((performance.now() - start) * 100) / 100,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async executeExplain(
    binding: ConsoleBinding,
    sql: string,
    analyze = false
  ): Promise<ResultTabData> {
    const conn = this.connectionManager.getConnection(binding.connectionId);
    if (!conn) {
      throw new Error('Active connection no longer exists.');
    }
    const cleanSql = sql.trim().replace(/;+\s*$/, '');
    const startedAt = new Date().toISOString();
    const tab: ResultTabData = {
      id: `res-${Date.now()}-${this.tabCounter++}`,
      title: `${analyze ? 'ANALYZE' : 'EXPLAIN'} ${makeTabTitle(cleanSql, this.tabCounter)}`,
      sql: cleanSql,
      connectionId: conn.id,
      connectionName: conn.name,
      database: binding.database,
      pinned: false,
      isRunning: true,
      executedAt: startedAt,
    };
    this.tabs.push(tab);
    this.activeTabId = tab.id;
    this.emit();

    const start = performance.now();
    const explainSql = analyze
      ? `EXPLAIN ANALYZE ${cleanSql}`
      : `EXPLAIN FORMAT=JSON ${cleanSql}`;

    try {
      const session = await this.connectionManager.connect(binding.connectionId);
      if (binding.database) {
        await session.useDatabase(binding.database);
      }

      if (analyze) {
        const res = await session.execute(explainSql);
        const durationMs = res.durationMs ?? Math.round((performance.now() - start) * 100) / 100;
        const raw = res.rows
          .map((r) => (r[0] && r[0].kind !== 'null' && r[0].kind !== 'binary' ? r[0].value : ''))
          .join('\n');
        tab.isRunning = false;
        tab.result = res;
        tab.explainPlan = { format: 'tree', raw, sql: cleanSql };
        this.recordLog({
          connectionId: conn.id,
          connectionName: conn.name,
          database: binding.database,
          sql: explainSql,
          startedAt,
          durationMs,
          rowCount: res.rowCount,
          status: 'ok',
        });
        return tab;
      }

      try {
        const res = await session.execute(explainSql);
        const durationMs = res.durationMs ?? Math.round((performance.now() - start) * 100) / 100;
        const cell = res.rows[0]?.[0];
        const rawJson =
          cell && cell.kind !== 'null' && cell.kind !== 'binary' ? cell.value : '';
        tab.isRunning = false;
        tab.result = res;
        tab.explainPlan = parseMysqlExplainJson(rawJson, cleanSql);
        this.recordLog({
          connectionId: conn.id,
          connectionName: conn.name,
          database: binding.database,
          sql: explainSql,
          startedAt,
          durationMs,
          rowCount: res.rowCount,
          status: 'ok',
        });
        return tab;
      } catch {
        // Fallback to classic tabular EXPLAIN if FORMAT=JSON isn't supported
        const fallbackSql = `EXPLAIN ${cleanSql}`;
        const res = await session.execute(fallbackSql);
        const durationMs = res.durationMs ?? Math.round((performance.now() - start) * 100) / 100;
        tab.isRunning = false;
        tab.result = res;
        this.recordLog({
          connectionId: conn.id,
          connectionName: conn.name,
          database: binding.database,
          sql: fallbackSql,
          startedAt,
          durationMs,
          rowCount: res.rowCount,
          status: 'ok',
        });
        return tab;
      }
    } catch (err) {
      const durationMs = Math.round((performance.now() - start) * 100) / 100;
      const wasCancelled = this.cancelledTabIds.delete(tab.id);
      const message = err instanceof Error ? err.message : String(err);
      tab.isRunning = false;
      tab.error = wasCancelled ? 'Query cancelled.' : message;
      this.recordLog({
        connectionId: conn.id,
        connectionName: conn.name,
        database: binding.database,
        sql: explainSql,
        startedAt,
        durationMs,
        status: wasCancelled ? 'cancelled' : 'error',
        error: tab.error,
      });
      return tab;
    }
  }

  async executeStatements(
    binding: ConsoleBinding,
    statements: string[],
    defaultLimit = 500
  ): Promise<ResultTabData[]> {
    const conn = this.connectionManager.getConnection(binding.connectionId);
    if (!conn) {
      throw new Error('Active connection no longer exists.');
    }

    const session = await this.connectionManager.connect(binding.connectionId);
    if (binding.database) {
      await session.useDatabase(binding.database);
    }

    const effectiveLimit = binding.rowLimit !== undefined ? binding.rowLimit : defaultLimit;
    const created: ResultTabData[] = [];
    const reuseSingle = statements.length === 1;

    for (const rawSql of statements) {
      const sql = rawSql.trim();
      if (!sql) {
        continue;
      }

      const limited = applyDefaultLimit(sql, effectiveLimit);
      const startedAt = new Date().toISOString();
      const start = performance.now();

      let tab: ResultTabData | undefined;
      if (reuseSingle) {
        tab = this.tabs.find((t) => !t.pinned && !t.isRunning);
      }

      if (tab) {
        tab.title = makeTabTitle(sql, this.tabCounter);
        tab.sql = sql;
        tab.connectionId = conn.id;
        tab.connectionName = conn.name;
        tab.database = binding.database;
        tab.isRunning = true;
        tab.isPaging = false;
        tab.result = undefined;
        tab.error = undefined;
        tab.appliedLimit = undefined;
        tab.hasMoreRows = undefined;
        tab.paginated = undefined;
        tab.pageIndex = undefined;
        tab.pageSize = undefined;
        tab.totalRowCount = undefined;
        tab.isCounting = false;
        tab.sortColumn = undefined;
        tab.sortDirection = undefined;
        tab.editableTable = undefined;
        tab.explainPlan = undefined;
        tab.executedAt = startedAt;
      } else {
        tab = {
          id: `res-${Date.now()}-${this.tabCounter++}`,
          title: makeTabTitle(sql, this.tabCounter),
          sql,
          connectionId: conn.id,
          connectionName: conn.name,
          database: binding.database,
          pinned: false,
          isRunning: true,
          executedAt: startedAt,
        };
        this.tabs.push(tab);
      }

      this.activeTabId = tab.id;
      created.push(tab);
      this.emit();

      try {
        const result = await session.execute(limited.sql);
        const durationMs = result.durationMs ?? Math.round((performance.now() - start) * 100) / 100;
        tab.isRunning = false;
        if (limited.limitApplied && limited.fetchLimit !== undefined) {
          tab.appliedLimit = limited.fetchLimit;
          tab.pageSize = limited.fetchLimit;
          tab.pageIndex = 0;
          if (result.rows.length > limited.fetchLimit) {
            result.rows = result.rows.slice(0, limited.fetchLimit);
            result.rowCount = limited.fetchLimit;
            tab.hasMoreRows = true;
            tab.paginated = true;
          } else {
            tab.hasMoreRows = false;
            tab.paginated = false;
          }
        }
        tab.result = result;
        this.cancelledTabIds.delete(tab.id);

        const origin = detectSingleTableOrigin(result.columns);
        if (origin) {
          try {
            const details = this.metadataCache
              ? await this.metadataCache.getTableDetails(conn.id, origin.database, origin.table)
              : await session.getTableDetails(origin.database, origin.table);
            if (details) {
              tab.editableTable = evaluateEditableTable(details, result.columns, conn.readOnly);
            }
          } catch {
            // Non-fatal: leave result read-only if metadata lookup fails
          }
        }

        const logEntry: QueryExecutionLogEntry = {
          id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          connectionId: conn.id,
          connectionName: conn.name,
          database: binding.database,
          sql,
          startedAt,
          durationMs,
          rowCount: result.columns.length > 0 ? result.rowCount : undefined,
          affectedRows: result.affectedRows,
          status: 'ok',
        };
        this.logs = [logEntry, ...this.logs].slice(0, 200);
        void this.historyStore.add(logEntry);
        this.emit();
      } catch (err) {
        const durationMs = Math.round((performance.now() - start) * 100) / 100;
        const wasCancelled = this.cancelledTabIds.delete(tab.id);
        const message = err instanceof Error ? err.message : String(err);
        tab.isRunning = false;
        tab.error = wasCancelled ? 'Query cancelled.' : message;

        const logEntry: QueryExecutionLogEntry = {
          id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          connectionId: conn.id,
          connectionName: conn.name,
          database: binding.database,
          sql,
          startedAt,
          durationMs,
          status: wasCancelled ? 'cancelled' : 'error',
          error: tab.error,
        };
        this.logs = [logEntry, ...this.logs].slice(0, 200);
        void this.historyStore.add(logEntry);
        this.emit();
        if (statements.length > 1) {
          break;
        }
      }
    }

    return created;
  }
}
