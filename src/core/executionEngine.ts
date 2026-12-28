import type { QueryExecutionLogEntry, ResultTabData } from '../../shared/models.js';
import type { ConnectionManager } from './connectionManager.js';
import type { ConsoleBinding } from './consoleManager.js';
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

export class ExecutionEngine {
  private tabs: ResultTabData[] = [];
  private activeTabId: string | undefined;
  private logs: QueryExecutionLogEntry[] = [];
  private readonly cancelledTabIds = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private tabCounter = 1;

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly historyStore: QueryHistoryStore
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
    nextPageSize?: number
  ): Promise<void> {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab || tab.isRunning || tab.isPaging) {
      return;
    }

    const pageSize = Math.max(
      1,
      Math.floor(nextPageSize ?? tab.pageSize ?? tab.appliedLimit ?? 500)
    );
    const safePageIndex = Math.max(0, Math.floor(pageIndex));
    const offset = safePageIndex * pageSize;
    const limited = applyDefaultLimit(tab.sql, pageSize, offset);
    if (!limited.limitApplied) {
      return;
    }

    const conn = this.connectionManager.getConnection(tab.connectionId);
    if (!conn) {
      tab.error = 'Connection no longer exists.';
      this.emit();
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
