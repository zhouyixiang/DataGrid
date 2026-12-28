import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import mysql, { type Connection, type ConnectionOptions, type FieldPacket, type ResultSetHeader } from 'mysql2/promise';
import type {
  CellValue,
  ColumnIndexRef,
  ColumnInfo,
  ConnectionTestResult,
  DatabaseNode,
  DbObjectRef,
  DriverDescriptor,
  ForeignKeyInfo,
  IndexColumnInfo,
  IndexInfo,
  QueryColumn,
  QueryResult,
  ResolvedConnectionConfig,
  RoutineNode,
  TableDetails,
  TableNode,
  ViewNode,
} from '../../../shared/models.js';
import type {
  ConnectEndpointOverride,
  ExecuteOptions,
  IDatabaseDriver,
  IDbSession,
  StreamQueryMeta,
  StreamQueryOptions,
} from '../types.js';
import { MySqlDialect } from './mysqlDialect.js';
import {
  createMysqlTypeCast,
  mapMysqlNativeType,
  resolveMysqlFieldTypeName,
} from './mysqlTypes.js';

const SYSTEM_DATABASES = new Set([
  'information_schema',
  'mysql',
  'performance_schema',
  'sys',
]);

export const MYSQL_DRIVER_DESCRIPTOR: DriverDescriptor = {
  id: 'mysql',
  displayName: 'MySQL',
  defaultPort: 3306,
  capabilities: {
    supportsSchemas: true,
    supportsExplainJson: true,
    supportsQueryCancel: true,
    supportsTransactions: true,
    supportsSshTunnel: true,
    supportsNativeDumpTools: true,
  },
};

function expandHome(filePath: string): string {
  const home = homedir();
  if (filePath === '~') {
    return home;
  }
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(home, filePath.slice(2));
  }
  return filePath;
}

async function buildSslOptions(
  config: ResolvedConnectionConfig['config']
): Promise<ConnectionOptions['ssl'] | undefined> {
  const { mode, caPath, certPath, keyPath } = config.ssl;
  if (mode === 'disabled') {
    return undefined;
  }

  const ssl: NonNullable<Exclude<ConnectionOptions['ssl'], string>> = {
    rejectUnauthorized: mode === 'verify_ca' || mode === 'verify_identity',
  };

  if (mode === 'verify_ca') {
    // Verify CA certificate chain without hostname verification (matches MySQL VERIFY_CA)
    (ssl as Record<string, unknown>).checkServerIdentity = () => undefined;
  }

  if (caPath?.trim()) {
    ssl.ca = await readFile(expandHome(caPath.trim()));
  }
  if (certPath?.trim()) {
    ssl.cert = await readFile(expandHome(certPath.trim()));
  }
  if (keyPath?.trim()) {
    ssl.key = await readFile(expandHome(keyPath.trim()));
  }

  return ssl;
}

export async function buildConnectionOptions(
  resolved: ResolvedConnectionConfig,
  endpointOverride?: ConnectEndpointOverride
): Promise<ConnectionOptions> {
  const { config, secrets } = resolved;
  const ssl = await buildSslOptions(config);
  const serverPublicKey = config.ssl.serverPublicKeyPath?.trim()
    ? await readFile(expandHome(config.ssl.serverPublicKeyPath.trim()))
    : undefined;

  const options: ConnectionOptions = {
    host: endpointOverride?.host ?? config.host,
    port: endpointOverride?.port ?? config.port,
    user: config.username,
    password: secrets.password ?? '',
    database: config.defaultDatabase || undefined,
    connectTimeout: config.connectTimeoutMs || 10000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 30000,
    supportBigNumbers: true,
    bigNumberStrings: true,
    dateStrings: true,
    multipleStatements: false,
    charset: config.charset || undefined,
    timezone: config.timezone || undefined,
    ssl,
    allowPublicKeyRetrieval: Boolean(config.ssl.allowPublicKeyRetrieval),
    serverPublicKey,
  };

  return options;
}

async function openMysqlConnection(
  resolved: ResolvedConnectionConfig,
  endpointOverride?: ConnectEndpointOverride
): Promise<{ connection: Connection; effectiveOptions: ConnectionOptions }> {
  const options = await buildConnectionOptions(resolved, endpointOverride);
  try {
    const connection = await mysql.createConnection(options);
    return { connection, effectiveOptions: options };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (resolved.config.ssl.mode === 'preferred' && code === 'HANDSHAKE_NO_SSL_SUPPORT') {
      const fallbackOptions: ConnectionOptions = { ...options, ssl: undefined };
      const connection = await mysql.createConnection(fallbackOptions);
      return { connection, effectiveOptions: fallbackOptions };
    }
    throw err;
  }
}

function cellText(cell: CellValue | undefined): string {
  if (!cell || cell.kind === 'null') {
    return '';
  }
  if (cell.kind === 'binary') {
    return cell.previewHex;
  }
  return cell.value;
}

function cellStringOrNull(cell: CellValue | undefined): string | null {
  if (!cell || cell.kind === 'null') {
    return null;
  }
  if (cell.kind === 'binary') {
    return cell.previewHex;
  }
  return cell.value;
}

function cellNumberOrUndefined(cell: CellValue | undefined): number | undefined {
  if (!cell || cell.kind === 'null' || cell.kind === 'binary') {
    return undefined;
  }
  const n = Number(cell.value);
  return Number.isFinite(n) ? n : undefined;
}

function readRowValue(row: Record<string, unknown>, key: string): string {
  const val = row[key] ?? row[key.toLowerCase()] ?? row[key.toUpperCase()];
  if (val === null || val === undefined) {
    return '';
  }
  return String(val);
}

function readRowNullable(row: Record<string, unknown>, key: string): string | null {
  const val = row[key] ?? row[key.toLowerCase()] ?? row[key.toUpperCase()];
  if (val === null || val === undefined) {
    return null;
  }
  return String(val);
}

function readRowNumber(row: Record<string, unknown>, key: string): number | undefined {
  const val = row[key] ?? row[key.toLowerCase()] ?? row[key.toUpperCase()];
  if (val === null || val === undefined) {
    return undefined;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function isResultSetHeader(value: unknown): value is ResultSetHeader {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'affectedRows' in value
  );
}

export class MySqlSession implements IDbSession {
  private readonly dialect = new MySqlDialect();
  private readonly cast = createMysqlTypeCast(256);
  private readonly closeListeners = new Set<() => void>();
  private closed = false;

  constructor(
    private readonly connection: Connection,
    private readonly baseOptions: ConnectionOptions
  ) {
    const markClosed = () => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      for (const listener of this.closeListeners) {
        listener();
      }
      this.closeListeners.clear();
    };

    const attach = (emitter: unknown) => {
      if (emitter && typeof (emitter as { on?: unknown }).on === 'function') {
        const ee = emitter as { on(event: string, fn: (...args: unknown[]) => void): void };
        ee.on('error', () => markClosed());
        ee.on('end', () => markClosed());
      }
    };
    attach(connection);
    attach((connection as unknown as { connection?: unknown }).connection);
  }

  isAlive(): boolean {
    return !this.closed;
  }

  onDidClose(listener: () => void): { dispose(): void } {
    if (this.closed) {
      listener();
      return { dispose: () => undefined };
    }
    this.closeListeners.add(listener);
    return {
      dispose: () => {
        this.closeListeners.delete(listener);
      },
    };
  }

  get threadId(): number | undefined {
    return this.connection.threadId;
  }

  async execute(
    sql: string,
    params?: unknown[],
    options?: ExecuteOptions
  ): Promise<QueryResult> {
    const start = performance.now();
    const [rawResult, fields] = await this.connection.query({
      sql,
      values: params,
      rowsAsArray: true,
      timeout: options?.timeoutMs,
      typeCast: this.cast as unknown as (field: unknown, next: () => unknown) => unknown,
    });
    const durationMs = Math.round((performance.now() - start) * 100) / 100;

    if (isResultSetHeader(rawResult)) {
      return {
        columns: [],
        rows: [],
        rowCount: 0,
        affectedRows: rawResult.affectedRows,
        insertId:
          rawResult.insertId !== undefined && rawResult.insertId !== 0
            ? String(rawResult.insertId)
            : undefined,
        message: rawResult.info || `Affected rows: ${rawResult.affectedRows}`,
        durationMs,
      };
    }

    const fieldPackets = (fields ?? []) as FieldPacket[];
    const columns: QueryColumn[] = fieldPackets.map((f) => {
      const mysqlField = f as unknown as {
        type?: string | number;
        columnType?: number;
        characterSet?: number;
        charsetNr?: number;
        orgTable?: string;
        schema?: string;
      };
      const rawType = mysqlField.type ?? mysqlField.columnType;
      const charsetNr = mysqlField.characterSet ?? mysqlField.charsetNr;
      const nativeType = resolveMysqlFieldTypeName(rawType, charsetNr);
      return {
        name: f.name,
        nativeType,
        canonicalType: mapMysqlNativeType(nativeType, charsetNr),
        table: mysqlField.orgTable || f.table || undefined,
        database: mysqlField.schema || f.db || undefined,
      };
    });

    const allRows = rawResult as unknown as CellValue[][];
    const limitedRows =
      options?.maxRows !== undefined && allRows.length > options.maxRows
        ? allRows.slice(0, options.maxRows)
        : allRows;

    return {
      columns,
      rows: limitedRows,
      rowCount: allRows.length,
      durationMs,
    };
  }

  async streamQuery(
    sql: string,
    params: unknown[],
    batchSize: number,
    onBatch: (rows: CellValue[][], meta: StreamQueryMeta) => Promise<void>,
    signal?: AbortSignal,
    options?: StreamQueryOptions
  ): Promise<number> {
    const rawConn = (
      this.connection as unknown as {
        connection: {
          query(opts: Record<string, unknown>): {
            on(ev: string, fn: (...args: unknown[]) => void): unknown;
            stream(opts?: Record<string, unknown>): NodeJS.ReadableStream;
          };
        };
      }
    ).connection;

    const castFn =
      options?.binaryPreviewBytes !== undefined
        ? createMysqlTypeCast(options.binaryPreviewBytes)
        : this.cast;

    const queryObj = rawConn.query({
      sql,
      values: params,
      rowsAsArray: true,
      typeCast: castFn as unknown as (field: unknown, next: () => unknown) => unknown,
    });

    let columns: QueryColumn[] = [];
    queryObj.on('fields', (fields: unknown) => {
      const packets = (fields ?? []) as FieldPacket[];
      columns = packets.map((f) => {
        const mf = f as unknown as {
          type?: string | number;
          columnType?: number;
          characterSet?: number;
          charsetNr?: number;
          orgTable?: string;
          schema?: string;
        };
        const rawType = mf.type ?? mf.columnType;
        const charsetNr = mf.characterSet ?? mf.charsetNr;
        const nativeType = resolveMysqlFieldTypeName(rawType, charsetNr);
        return {
          name: f.name,
          nativeType,
          canonicalType: mapMysqlNativeType(nativeType, charsetNr),
          table: mf.orgTable || f.table || undefined,
          database: mf.schema || f.db || undefined,
        };
      });
    });

    const stream = queryObj.stream({ highWaterMark: Math.max(100, batchSize) });
    let batch: CellValue[][] = [];
    let total = 0;

    return new Promise<number>((resolve, reject) => {
      let failed = false;
      const fail = (err: Error) => {
        if (failed) return;
        failed = true;
        if ('destroy' in stream && typeof stream.destroy === 'function') {
          stream.destroy();
        }
        reject(err);
      };

      const onAbort = () => {
        void this.cancelCurrentQuery().catch(() => undefined);
        fail(new Error('Operation cancelled.'));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      stream.on('data', (chunk: unknown) => {
        if (failed) return;
        batch.push(chunk as CellValue[]);
        if (batch.length >= batchSize) {
          const toFlush = batch;
          batch = [];
          stream.pause();
          total += toFlush.length;
          void onBatch(toFlush, { columns })
            .then(() => {
              if (!failed) stream.resume();
            })
            .catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
        }
      });

      stream.on('error', (err: unknown) => {
        signal?.removeEventListener('abort', onAbort);
        fail(err instanceof Error ? err : new Error(String(err)));
      });

      stream.on('end', () => {
        signal?.removeEventListener('abort', onAbort);
        if (failed) return;
        if (batch.length > 0) {
          const toFlush = batch;
          batch = [];
          total += toFlush.length;
          void onBatch(toFlush, { columns })
            .then(() => resolve(total))
            .catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
        } else {
          resolve(total);
        }
      });
    });
  }

  async cancelCurrentQuery(): Promise<void> {
    const tid = this.connection.threadId;
    if (!tid || !Number.isInteger(tid) || tid <= 0) {
      return;
    }
    const control = await mysql.createConnection({
      ...this.baseOptions,
      database: undefined,
      connectTimeout: 5000,
    });
    try {
      await control.query(`KILL QUERY ${tid}`);
    } finally {
      await control.end().catch(() => undefined);
    }
  }

  async useDatabase(database: string): Promise<void> {
    await this.connection.query(`USE ${this.dialect.quoteIdentifier(database)}`);
  }

  async beginTransaction(): Promise<void> {
    await this.connection.beginTransaction();
  }

  async commit(): Promise<void> {
    await this.connection.commit();
  }

  async rollback(): Promise<void> {
    await this.connection.rollback();
  }

  async listDatabases(): Promise<DatabaseNode[]> {
    const [rows] = await this.connection.query(
      `SELECT SCHEMA_NAME, DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME
       FROM information_schema.SCHEMATA
       ORDER BY SCHEMA_NAME`
    );
    return (rows as Record<string, unknown>[]).map((row) => {
      const name = readRowValue(row, 'SCHEMA_NAME');
      return {
        name,
        isSystem: SYSTEM_DATABASES.has(name.toLowerCase()),
        charset: readRowValue(row, 'DEFAULT_CHARACTER_SET_NAME') || undefined,
        collation: readRowValue(row, 'DEFAULT_COLLATION_NAME') || undefined,
      };
    });
  }

  async listTables(database: string): Promise<TableNode[]> {
    const [rows] = await this.connection.query(
      `SELECT TABLE_NAME, ENGINE, TABLE_ROWS, TABLE_COMMENT
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
       ORDER BY TABLE_NAME`,
      [database]
    );
    return (rows as Record<string, unknown>[]).map((row) => ({
      database,
      name: readRowValue(row, 'TABLE_NAME'),
      engine: readRowValue(row, 'ENGINE') || undefined,
      rowCountEstimate: readRowNumber(row, 'TABLE_ROWS'),
      comment: readRowValue(row, 'TABLE_COMMENT') || undefined,
    }));
  }

  async getTableDetails(database: string, table: string): Promise<TableDetails> {
    const [tableRows] = await this.connection.query(
      `SELECT ENGINE, TABLE_COLLATION, TABLE_ROWS, TABLE_COMMENT
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, table]
    );
    const tableMeta = (tableRows as Record<string, unknown>[])[0];

    const [colRows] = await this.connection.query(
      `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY ORDINAL_POSITION`,
      [database, table]
    );

    const [statRows] = await this.connection.query(
      `SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, SUB_PART, CARDINALITY, INDEX_TYPE, INDEX_COMMENT
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      [database, table]
    );

    const [fkRows] = await this.connection.query(
      `SELECT
         kcu.CONSTRAINT_NAME,
         kcu.COLUMN_NAME,
         kcu.REFERENCED_TABLE_SCHEMA,
         kcu.REFERENCED_TABLE_NAME,
         kcu.REFERENCED_COLUMN_NAME,
         rc.UPDATE_RULE,
         rc.DELETE_RULE
       FROM information_schema.KEY_COLUMN_USAGE kcu
       JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
         ON kcu.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA
        AND kcu.TABLE_NAME = rc.TABLE_NAME
        AND kcu.CONSTRAINT_NAME = rc.CONSTRAINT_NAME
       WHERE kcu.TABLE_SCHEMA = ?
         AND kcu.TABLE_NAME = ?
         AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`,
      [database, table]
    );

    // Group index rows by index name
    const indexMap = new Map<string, IndexInfo>();
    for (const row of statRows as Record<string, unknown>[]) {
      const name = readRowValue(row, 'INDEX_NAME');
      const nonUnique = readRowNumber(row, 'NON_UNIQUE') ?? 1;
      const seqInIndex = readRowNumber(row, 'SEQ_IN_INDEX') ?? 1;
      const colName = readRowValue(row, 'COLUMN_NAME');
      const subPart = readRowNumber(row, 'SUB_PART');
      const cardinality = readRowNumber(row, 'CARDINALITY');
      const type = readRowValue(row, 'INDEX_TYPE') || 'BTREE';
      const comment = readRowValue(row, 'INDEX_COMMENT') || undefined;

      let idx = indexMap.get(name);
      if (!idx) {
        idx = {
          name,
          isPrimary: name === 'PRIMARY',
          isUnique: nonUnique === 0,
          type,
          columns: [],
          comment,
        };
        indexMap.set(name, idx);
      }
      const colRef: IndexColumnInfo = {
        columnName: colName,
        seqInIndex,
        subPart,
        cardinality,
      };
      idx.columns.push(colRef);
    }

    // Build ordered index list (PRIMARY first, then unique, then alphabetical)
    const indexes = Array.from(indexMap.values()).sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) {
        return a.isPrimary ? -1 : 1;
      }
      if (a.isUnique !== b.isUnique) {
        return a.isUnique ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });

    // Build per-column index references with composite position (seq / total)
    const colIndexesMap = new Map<string, ColumnIndexRef[]>();
    for (const idx of indexes) {
      const totalColumnsInIndex = idx.columns.length;
      for (const col of idx.columns) {
        let list = colIndexesMap.get(col.columnName);
        if (!list) {
          list = [];
          colIndexesMap.set(col.columnName, list);
        }
        list.push({
          indexName: idx.name,
          isPrimary: idx.isPrimary,
          isUnique: idx.isUnique,
          indexType: idx.type,
          seqInIndex: col.seqInIndex,
          totalColumnsInIndex,
        });
      }
    }

    const columns: ColumnInfo[] = (colRows as Record<string, unknown>[]).map((row) => {
      const name = readRowValue(row, 'COLUMN_NAME');
      const nativeType = readRowValue(row, 'COLUMN_TYPE');
      const isNullable = readRowValue(row, 'IS_NULLABLE').toUpperCase() === 'YES';
      const defaultValue = readRowNullable(row, 'COLUMN_DEFAULT');
      const columnKey = readRowValue(row, 'COLUMN_KEY').toUpperCase();
      const extra = readRowValue(row, 'EXTRA') || undefined;
      const comment = readRowValue(row, 'COLUMN_COMMENT') || undefined;

      return {
        name,
        nativeType,
        canonicalType: mapMysqlNativeType(nativeType),
        nullable: isNullable,
        defaultValue,
        isPrimaryKey: columnKey === 'PRI',
        isAutoIncrement: (extra ?? '').toLowerCase().includes('auto_increment'),
        extra,
        comment,
        indexes: colIndexesMap.get(name) ?? [],
      };
    });

    const foreignKeys: ForeignKeyInfo[] = (fkRows as Record<string, unknown>[]).map((row) => ({
      name: readRowValue(row, 'CONSTRAINT_NAME'),
      columnName: readRowValue(row, 'COLUMN_NAME'),
      referencedDatabase: readRowValue(row, 'REFERENCED_TABLE_SCHEMA'),
      referencedTable: readRowValue(row, 'REFERENCED_TABLE_NAME'),
      referencedColumn: readRowValue(row, 'REFERENCED_COLUMN_NAME'),
      onUpdate: readRowValue(row, 'UPDATE_RULE') || 'RESTRICT',
      onDelete: readRowValue(row, 'DELETE_RULE') || 'RESTRICT',
    }));

    return {
      database,
      table,
      engine: tableMeta ? readRowValue(tableMeta, 'ENGINE') || undefined : undefined,
      collation: tableMeta ? readRowValue(tableMeta, 'TABLE_COLLATION') || undefined : undefined,
      rowCountEstimate: tableMeta ? readRowNumber(tableMeta, 'TABLE_ROWS') : undefined,
      comment: tableMeta ? readRowValue(tableMeta, 'TABLE_COMMENT') || undefined : undefined,
      columns,
      indexes,
      foreignKeys,
    };
  }

  async listViews(database: string): Promise<ViewNode[]> {
    const [rows] = await this.connection.query(
      `SELECT TABLE_NAME
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'VIEW'
       ORDER BY TABLE_NAME`,
      [database]
    );
    return (rows as Record<string, unknown>[]).map((row) => ({
      database,
      name: readRowValue(row, 'TABLE_NAME'),
    }));
  }

  async listRoutines(database: string): Promise<RoutineNode[]> {
    const [rows] = await this.connection.query(
      `SELECT ROUTINE_NAME, ROUTINE_TYPE, ROUTINE_COMMENT
       FROM information_schema.ROUTINES
       WHERE ROUTINE_SCHEMA = ?
       ORDER BY ROUTINE_TYPE, ROUTINE_NAME`,
      [database]
    );
    return (rows as Record<string, unknown>[]).map((row) => ({
      database,
      name: readRowValue(row, 'ROUTINE_NAME'),
      type:
        readRowValue(row, 'ROUTINE_TYPE').toUpperCase() === 'FUNCTION'
          ? 'function'
          : 'procedure',
      comment: readRowValue(row, 'ROUTINE_COMMENT') || undefined,
    }));
  }

  async getObjectDDL(ref: DbObjectRef): Promise<string> {
    const target = `${this.dialect.quoteIdentifier(ref.database)}.${this.dialect.quoteIdentifier(ref.name)}`;
    let keyword: string;
    let ddlColumn: string;

    switch (ref.type) {
      case 'table':
        keyword = 'TABLE';
        ddlColumn = 'Create Table';
        break;
      case 'view':
        keyword = 'VIEW';
        ddlColumn = 'Create View';
        break;
      case 'procedure':
        keyword = 'PROCEDURE';
        ddlColumn = 'Create Procedure';
        break;
      case 'function':
        keyword = 'FUNCTION';
        ddlColumn = 'Create Function';
        break;
    }

    const res = await this.execute(`SHOW CREATE ${keyword} ${target}`);
    const row = res.rows[0];
    if (!row) {
      throw new Error(`No DDL returned for ${ref.type} ${ref.database}.${ref.name}`);
    }

    const colIdx = res.columns.findIndex(
      (c) => c.name.toLowerCase() === ddlColumn.toLowerCase()
    );
    if (colIdx >= 0) {
      return cellText(row[colIdx]);
    }
    // Fallback to the second/third column depending on SHOW CREATE format
    return cellStringOrNull(row[1]) ?? cellStringOrNull(row[2]) ?? '';
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.connection.end().catch(() => undefined);
  }
}

export class MySqlDriver implements IDatabaseDriver {
  readonly descriptor = MYSQL_DRIVER_DESCRIPTOR;
  readonly dialect = new MySqlDialect();

  async connect(
    resolved: ResolvedConnectionConfig,
    endpointOverride?: ConnectEndpointOverride
  ): Promise<IDbSession> {
    const { connection, effectiveOptions } = await openMysqlConnection(resolved, endpointOverride);
    return new MySqlSession(connection, effectiveOptions);
  }

  async testConnection(
    resolved: ResolvedConnectionConfig,
    endpointOverride?: ConnectEndpointOverride
  ): Promise<ConnectionTestResult> {
    const start = performance.now();
    let connection: Connection | undefined;
    try {
      const opened = await openMysqlConnection(resolved, endpointOverride);
      connection = opened.connection;
      const [rows] = await connection.query('SELECT VERSION() AS version');
      const latencyMs = Math.round(performance.now() - start);
      const row = (rows as Record<string, unknown>[])[0];
      const serverVersion = row ? readRowValue(row, 'version') : 'unknown';
      return {
        ok: true,
        serverVersion,
        latencyMs,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (connection) {
        await connection.end().catch(() => undefined);
      }
    }
  }
}

// Re-export helper so tests can assert numeric conversions if needed
export { cellNumberOrUndefined };
