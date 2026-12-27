import type { ChangesetPreview, GridChangeset, TableDetails } from '../../shared/models.js';
import type { IDatabaseDriver, IDbSession } from '../drivers/types.js';

export interface ChangesetStatementEvent {
  previewSql: string;
  startedAt: string;
  durationMs: number;
  affectedRows?: number;
  status: 'ok' | 'error';
  error?: string;
}

export function previewChangeset(
  driver: IDatabaseDriver,
  tableDetails: TableDetails,
  changeset: GridChangeset
): ChangesetPreview {
  return driver.dialect.buildMutations(tableDetails, changeset);
}

export async function commitChangeset(
  driver: IDatabaseDriver,
  session: IDbSession,
  tableDetails: TableDetails,
  changeset: GridChangeset,
  readOnly: boolean,
  onStatementExecuted?: (event: ChangesetStatementEvent) => void
): Promise<{ executedStatements: number; affectedRows: number }> {
  if (readOnly) {
    throw new Error('This connection is Read-Only. Edits cannot be submitted.');
  }

  const preview = driver.dialect.buildMutations(tableDetails, changeset);
  if (preview.statements.length === 0) {
    return { executedStatements: 0, affectedRows: 0 };
  }

  let affectedRows = 0;
  await session.beginTransaction();
  try {
    for (const stmt of preview.statements) {
      const startedAt = new Date().toISOString();
      const start = performance.now();
      try {
        const res = await session.execute(stmt.sql, stmt.params);
        const durationMs =
          res.durationMs ?? Math.round((performance.now() - start) * 100) / 100;
        affectedRows += res.affectedRows ?? 0;
        onStatementExecuted?.({
          previewSql: stmt.previewSql,
          startedAt,
          durationMs,
          affectedRows: res.affectedRows,
          status: 'ok',
        });
      } catch (err) {
        const durationMs = Math.round((performance.now() - start) * 100) / 100;
        const message = err instanceof Error ? err.message : String(err);
        onStatementExecuted?.({
          previewSql: stmt.previewSql,
          startedAt,
          durationMs,
          status: 'error',
          error: message,
        });
        throw err;
      }
    }
    await session.commit();
    return {
      executedStatements: preview.statements.length,
      affectedRows,
    };
  } catch (err) {
    await session.rollback().catch(() => undefined);
    throw err;
  }
}
