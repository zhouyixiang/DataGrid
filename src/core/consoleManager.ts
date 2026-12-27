import type { TransactionMode } from '../../shared/models.js';
import type { ISqlDialect, SqlStatementSpan } from '../drivers/types.js';
import type { ConnectionManager } from './connectionManager.js';

export interface ConsoleBinding {
  connectionId: string;
  database?: string;
  txMode: TransactionMode;
  inTransaction: boolean;
}

/**
 * Finds the SQL statement containing `offset`, or the nearest preceding statement
 * if the cursor is positioned in trailing whitespace or right after a semicolon.
 */
export function findStatementAtOffset(
  dialect: ISqlDialect,
  sql: string,
  offset: number
): SqlStatementSpan | undefined {
  const spans = dialect.splitStatements(sql);
  if (spans.length === 0) {
    return undefined;
  }

  const clamped = Math.max(0, Math.min(offset, sql.length));

  // Direct hit inside a statement span (inclusive of endOffset)
  for (const span of spans) {
    if (clamped >= span.startOffset && clamped <= span.endOffset) {
      return span;
    }
  }

  // Trailing whitespace / semicolon after a statement -> pick the closest preceding one
  let preceding: SqlStatementSpan | undefined;
  for (const span of spans) {
    if (span.endOffset < clamped) {
      preceding = span;
    } else {
      break;
    }
  }
  return preceding ?? spans[0];
}

export class ConsoleManager {
  private readonly bindings = new Map<string, ConsoleBinding>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly connectionManager: ConnectionManager) {}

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

  bind(uri: string, binding: ConsoleBinding): void {
    this.bindings.set(uri, { ...binding });
    this.emit();
  }

  update(uri: string, patch: Partial<ConsoleBinding>): ConsoleBinding | undefined {
    const existing = this.resolveBinding(uri);
    if (!existing) {
      return undefined;
    }
    const next: ConsoleBinding = { ...existing, ...patch };
    this.bindings.set(uri, next);
    this.emit();
    return next;
  }

  getBinding(uri: string): ConsoleBinding | undefined {
    const b = this.bindings.get(uri);
    return b ? { ...b } : undefined;
  }

  resolveBinding(uri: string): ConsoleBinding | undefined {
    const existing = this.bindings.get(uri);
    if (existing) {
      // Ensure connection still exists
      if (this.connectionManager.getConnection(existing.connectionId)) {
        return { ...existing };
      }
      this.bindings.delete(uri);
    }

    const activeId = this.connectionManager.getActiveConnectionId();
    if (!activeId) {
      const first = this.connectionManager.listConnections()[0];
      if (!first) {
        return undefined;
      }
      return {
        connectionId: first.id,
        database: first.defaultDatabase,
        txMode: 'auto',
        inTransaction: false,
      };
    }

    const conn = this.connectionManager.getConnection(activeId);
    if (!conn) {
      return undefined;
    }
    return {
      connectionId: conn.id,
      database: conn.defaultDatabase,
      txMode: 'auto',
      inTransaction: false,
    };
  }

  unbind(uri: string): void {
    if (this.bindings.delete(uri)) {
      this.emit();
    }
  }
}
