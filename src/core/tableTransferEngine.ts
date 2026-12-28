import type {
  CellValue,
  TableTransferProgress,
  TableTransferRequest,
} from '../../shared/models.js';
import type { ConnectionManager } from './connectionManager.js';
import type { DriverRegistry } from '../drivers/registry.js';
import type { IDbSession, ISqlDialect } from '../drivers/types.js';

function cellToParam(value: CellValue): unknown {
  if (value.kind === 'null') {
    return null;
  }
  if (value.kind === 'binary') {
    return Buffer.from(value.previewHex, 'hex');
  }
  if (value.kind === 'boolean') {
    return value.value === 'true' || value.value === '1' ? 1 : 0;
  }
  return value.value;
}

export function rewriteCreateTableDdl(
  ddl: string,
  targetTable: string,
  dialect: ISqlDialect,
  resetAutoIncrement: boolean
): string {
  let out = ddl.replace(
    /^(CREATE\s+(?:TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?)(`(?:``|[^`])+`|\S+)/i,
    `$1${dialect.quoteIdentifier(targetTable)}`
  );
  if (resetAutoIncrement) {
    out = out.replace(/\s+AUTO_INCREMENT=\d+/gi, '');
  }
  return out;
}

export async function transferTablesBetweenSessions(
  sourceSession: IDbSession,
  targetSession: IDbSession,
  dialect: ISqlDialect,
  req: TableTransferRequest,
  targetReadOnly: boolean,
  onProgress: (progress: TableTransferProgress) => void,
  signal?: AbortSignal
): Promise<{ totalRowsCopied: number; tablesProcessed: number }> {
  if (targetReadOnly) {
    throw new Error('Target connection is Read-Only. Table copy is blocked.');
  }

  let totalRowsCopied = 0;
  let fkDisabled = false;
  const batchSize = Math.max(50, Math.min(req.batchSize || 1000, 5000));

  try {
    if (req.disableForeignKeyChecks) {
      await targetSession.execute('SET FOREIGN_KEY_CHECKS = 0');
      fkDisabled = true;
    }

    await targetSession.useDatabase(req.targetDatabase);

    for (let i = 0; i < req.tables.length; i++) {
      if (signal?.aborted) {
        throw new Error('Transfer cancelled.');
      }

      const item = req.tables[i];
      const srcTarget = `${dialect.quoteIdentifier(req.sourceDatabase)}.${dialect.quoteIdentifier(item.sourceTable)}`;
      const dstTarget = `${dialect.quoteIdentifier(req.targetDatabase)}.${dialect.quoteIdentifier(item.targetTable)}`;

      onProgress({
        table: item.sourceTable,
        tableIndex: i + 1,
        totalTables: req.tables.length,
        rowsCopied: 0,
        status: 'running',
        message: `Starting ${item.sourceTable} → ${req.targetDatabase}.${item.targetTable}`,
      });

      const includeStructure =
        req.mode === 'structure_and_data' || req.mode === 'structure_only';
      const includeData = req.mode === 'structure_and_data' || req.mode === 'data_only';

      if (includeStructure) {
        if (req.conflictStrategy === 'drop_recreate') {
          await targetSession.execute(`DROP TABLE IF EXISTS ${dstTarget}`);
        }
        const ddl = await sourceSession.getObjectDDL({
          type: 'table',
          database: req.sourceDatabase,
          name: item.sourceTable,
        });
        const rewritten = rewriteCreateTableDdl(
          ddl,
          item.targetTable,
          dialect,
          req.resetAutoIncrement
        );
        if (req.conflictStrategy === 'fail' || req.conflictStrategy === 'drop_recreate') {
          await targetSession.execute(rewritten);
        } else {
          // For truncate / append, ensure table exists without failing if it already does
          const ifNotExists = rewritten.replace(
            /^CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS)/i,
            'CREATE TABLE IF NOT EXISTS '
          );
          await targetSession.execute(ifNotExists);
        }
      }

      if (req.conflictStrategy === 'truncate' && includeData) {
        await targetSession.execute(`TRUNCATE TABLE ${dstTarget}`);
      }

      let tableRows = 0;
      if (includeData) {
        const insertVerb =
          req.conflictStrategy === 'append' ? 'INSERT IGNORE INTO' : 'INSERT INTO';
        await sourceSession.streamQuery(
          `SELECT * FROM ${srcTarget}`,
          [],
          batchSize,
          async (rows, meta) => {
            if (rows.length === 0 || meta.columns.length === 0) return;
            const colList = meta.columns.map((c) => dialect.quoteIdentifier(c.name)).join(', ');
            const rowPlaceholder = `(${meta.columns.map(() => '?').join(', ')})`;
            const placeholders = rows.map(() => rowPlaceholder).join(', ');
            const params: unknown[] = [];
            for (const row of rows) {
              for (let c = 0; c < meta.columns.length; c++) {
                params.push(cellToParam(row[c] ?? { kind: 'null' }));
              }
            }
            await targetSession.execute(
              `${insertVerb} ${dstTarget} (${colList}) VALUES ${placeholders}`,
              params
            );
            tableRows += rows.length;
            totalRowsCopied += rows.length;
            onProgress({
              table: item.sourceTable,
              tableIndex: i + 1,
              totalTables: req.tables.length,
              rowsCopied: tableRows,
              status: 'running',
              message: `Copied ${tableRows.toLocaleString()} row(s) of ${item.sourceTable}`,
            });
          },
          signal,
          { binaryPreviewBytes: Infinity }
        );
      }

      onProgress({
        table: item.sourceTable,
        tableIndex: i + 1,
        totalTables: req.tables.length,
        rowsCopied: tableRows,
        status: 'done',
        message: `Completed ${item.sourceTable} → ${item.targetTable} (${tableRows.toLocaleString()} rows)`,
      });
    }

    return { totalRowsCopied, tablesProcessed: req.tables.length };
  } finally {
    if (fkDisabled) {
      await targetSession.execute('SET FOREIGN_KEY_CHECKS = 1').catch(() => undefined);
    }
  }
}

export async function copyTables(
  connectionManager: ConnectionManager,
  registry: DriverRegistry,
  req: TableTransferRequest,
  onProgress: (progress: TableTransferProgress) => void,
  signal?: AbortSignal
): Promise<{ totalRowsCopied: number; tablesProcessed: number }> {
  const sourceConn = connectionManager.getConnection(req.sourceConnectionId);
  const targetConn = connectionManager.getConnection(req.targetConnectionId);
  if (!sourceConn || !targetConn) {
    throw new Error('Source or target connection no longer exists.');
  }

  const dialect = registry.get(targetConn.driver).dialect;
  if (targetConn.readOnly) {
    throw new Error('Target connection is Read-Only. Table copy is blocked.');
  }

  const sourceSession = await connectionManager.connect(req.sourceConnectionId);
  if (req.sourceConnectionId === req.targetConnectionId) {
    const dedicated = await connectionManager.openDedicatedSession(req.targetConnectionId);
    try {
      return await transferTablesBetweenSessions(
        sourceSession,
        dedicated.session,
        dialect,
        req,
        targetConn.readOnly,
        onProgress,
        signal
      );
    } finally {
      await dedicated.dispose();
    }
  }

  const targetSession = await connectionManager.connect(req.targetConnectionId);
  return transferTablesBetweenSessions(
    sourceSession,
    targetSession,
    dialect,
    req,
    targetConn.readOnly,
    onProgress,
    signal
  );
}
