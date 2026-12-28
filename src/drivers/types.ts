import type {
  CanonicalType,
  CellValue,
  ChangesetPreview,
  ConnectionTestResult,
  DatabaseNode,
  DatabaseSpec,
  DbObjectRef,
  DriverDescriptor,
  GridChangeset,
  QueryColumn,
  QueryResult,
  ResolvedConnectionConfig,
  RoutineNode,
  TableDesignDraft,
  TableDetails,
  TableNode,
  ViewNode,
} from '../../shared/models.js';

export interface SqlStatementSpan {
  sql: string;
  startOffset: number;
  endOffset: number;
}

export interface TableDataRequest {
  database: string;
  table: string;
  where?: string;
  orderBy?: string;
  limit: number;
  offset: number;
}

export interface ExecuteOptions {
  maxRows?: number;
  timeoutMs?: number;
}

export interface ConnectEndpointOverride {
  host: string;
  port: number;
}

export interface ISqlDialect {
  quoteIdentifier(name: string): string;
  splitStatements(sql: string): SqlStatementSpan[];
  mapColumnType(nativeType: string): CanonicalType;
  buildSelectQuery(req: TableDataRequest): { sql: string; params: unknown[] };
  buildMutations(table: TableDetails, changeset: GridChangeset): ChangesetPreview;
  buildCreateDatabaseSql(spec: DatabaseSpec): string;
  buildAlterDatabaseSql(spec: DatabaseSpec): string;
  buildDropDatabaseSql(database: string): string;
  buildDropTableSql(database: string, table: string): string;
  buildTruncateTableSql(database: string, table: string): string;
  buildCreateTableSql(draft: TableDesignDraft): string;
  buildAlterTableSql(original: TableDetails, draft: TableDesignDraft): string[];
  formatLiteral(value: CellValue): string;
}

export interface StreamQueryMeta {
  columns: QueryColumn[];
}

export interface StreamQueryOptions {
  binaryPreviewBytes?: number;
}

export interface IDbSession {
  execute(sql: string, params?: unknown[], options?: ExecuteOptions): Promise<QueryResult>;
  streamQuery(
    sql: string,
    params: unknown[],
    batchSize: number,
    onBatch: (rows: CellValue[][], meta: StreamQueryMeta) => Promise<void>,
    signal?: AbortSignal,
    options?: StreamQueryOptions
  ): Promise<number>;
  isAlive?(): boolean;
  onDidClose?(listener: () => void): { dispose(): void };
  cancelCurrentQuery(): Promise<void>;
  useDatabase(database: string): Promise<void>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;

  listDatabases(): Promise<DatabaseNode[]>;
  listTables(database: string): Promise<TableNode[]>;
  getTableDetails(database: string, table: string): Promise<TableDetails>;
  listViews(database: string): Promise<ViewNode[]>;
  listRoutines(database: string): Promise<RoutineNode[]>;
  getObjectDDL(ref: DbObjectRef): Promise<string>;
  close(): Promise<void>;
}

export interface IDatabaseDriver {
  readonly descriptor: DriverDescriptor;
  readonly dialect: ISqlDialect;

  connect(
    config: ResolvedConnectionConfig,
    endpointOverride?: ConnectEndpointOverride
  ): Promise<IDbSession>;

  testConnection(
    config: ResolvedConnectionConfig,
    endpointOverride?: ConnectEndpointOverride
  ): Promise<ConnectionTestResult>;
}
