import type { ChangesetPreview, GridChangeset, TableDetails } from '../../shared/models.js';
import type { IDatabaseDriver, IDbSession } from '../drivers/types.js';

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
  readOnly: boolean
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
      const res = await session.execute(stmt.sql, stmt.params);
      affectedRows += res.affectedRows ?? 0;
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
