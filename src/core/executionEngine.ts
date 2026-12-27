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

  async cancelTab(tabId: string): Promise<void> {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab || !tab.isRunning) {
      return;
    }
    this.cancelledTabIds.add(tabId);
    const session = this.connectionManager.getSession(tab.connectionId);
    if (session) {
      await session.cancelCurrentQuery().catch(() => undefined);
    }
  }

  async executeStatements(
    binding: ConsoleBinding,
    statements: string[]
  ): Promise<ResultTabData[]> {
    const conn = this.connectionManager.getConnection(binding.connectionId);
    if (!conn) {
      throw new Error('Active connection no longer exists.');
    }

    const session = await this.connectionManager.connect(binding.connectionId);
    if (binding.database) {
      await session.useDatabase(binding.database);
    }

    const created: ResultTabData[] = [];
    const reuseSingle = statements.length === 1;

    for (const rawSql of statements) {
      const sql = rawSql.trim();
      if (!sql) {
        continue;
      }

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
        tab.result = undefined;
        tab.error = undefined;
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
        const result = await session.execute(sql);
        const durationMs = result.durationMs ?? Math.round((performance.now() - start) * 100) / 100;
        tab.isRunning = false;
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
