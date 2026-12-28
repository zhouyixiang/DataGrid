export type DriverId = 'mysql';

export type EnvironmentTag = 'local' | 'dev' | 'staging' | 'prod';

export type SslMode =
  | 'disabled'
  | 'preferred'
  | 'required'
  | 'verify_ca'
  | 'verify_identity';

export type SshAuthMethod = 'password' | 'privateKey' | 'agent';

export interface SshTunnelConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  privateKeyPath?: string;
}

export interface SslConfig {
  mode: SslMode;
  caPath?: string;
  certPath?: string;
  keyPath?: string;
  allowPublicKeyRetrieval?: boolean;
  serverPublicKeyPath?: string;
}

/** Non-sensitive connection configuration persisted in globalState. */
export interface ConnectionConfig {
  id: string;
  name: string;
  driver: DriverId;
  host: string;
  port: number;
  username: string;
  defaultDatabase?: string;
  environment: EnvironmentTag;
  readOnly: boolean;
  ssh: SshTunnelConfig;
  ssl: SslConfig;
  connectTimeoutMs: number;
  charset?: string;
  timezone?: string;
  hideSystemDatabases?: boolean;
  visibleDatabases?: string[];
}

/** Sensitive credentials persisted exclusively in VS Code SecretStorage. */
export interface ConnectionSecrets {
  password?: string;
  sshPassword?: string;
  sshPassphrase?: string;
}

/**
 * Tri-state update descriptor sent from the Connection Dialog:
 * - undefined / omitted: keep existing stored secret untouched
 * - string: replace stored secret with this value (empty string clears it)
 * - null: explicitly clear stored secret
 */
export interface ConnectionSecretUpdates {
  password?: string | null;
  sshPassword?: string | null;
  sshPassphrase?: string | null;
}

export interface SavedSecretFlags {
  hasPassword: boolean;
  hasSshPassword: boolean;
  hasSshPassphrase: boolean;
}

export interface ResolvedConnectionConfig {
  config: ConnectionConfig;
  secrets: ConnectionSecrets;
}

export type CanonicalType =
  | 'string'
  | 'number'
  | 'bigint'
  | 'decimal'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'time'
  | 'json'
  | 'binary'
  | 'unknown';

export type CellValue =
  | { kind: 'null' }
  | {
      kind: 'text' | 'number' | 'bigint' | 'decimal' | 'boolean' | 'datetime' | 'json' | 'expression';
      value: string;
    }
  | { kind: 'binary'; previewHex: string; byteLength: number };

export interface DatabaseNode {
  name: string;
  isSystem: boolean;
  charset?: string;
  collation?: string;
}

export interface TableNode {
  database: string;
  name: string;
  engine?: string;
  rowCountEstimate?: number;
  comment?: string;
}

export interface ViewNode {
  database: string;
  name: string;
}

export interface RoutineNode {
  database: string;
  name: string;
  type: 'procedure' | 'function';
  comment?: string;
}

export interface ColumnIndexRef {
  indexName: string;
  isPrimary: boolean;
  isUnique: boolean;
  indexType: string;
  seqInIndex: number;
  totalColumnsInIndex: number;
}

export interface ColumnInfo {
  name: string;
  nativeType: string;
  canonicalType: CanonicalType;
  nullable: boolean;
  defaultValue: string | null;
  isPrimaryKey: boolean;
  isAutoIncrement: boolean;
  extra?: string;
  comment?: string;
  indexes: ColumnIndexRef[];
}

export interface IndexColumnInfo {
  columnName: string;
  seqInIndex: number;
  subPart?: number;
  cardinality?: number;
}

export interface IndexInfo {
  name: string;
  isPrimary: boolean;
  isUnique: boolean;
  type: string;
  columns: IndexColumnInfo[];
  comment?: string;
}

export interface ForeignKeyInfo {
  name: string;
  columnName: string;
  referencedDatabase: string;
  referencedTable: string;
  referencedColumn: string;
  onUpdate: string;
  onDelete: string;
}

export interface TableDetails {
  database: string;
  table: string;
  engine?: string;
  collation?: string;
  rowCountEstimate?: number;
  comment?: string;
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  foreignKeys: ForeignKeyInfo[];
}

export interface DbObjectRef {
  type: 'table' | 'view' | 'procedure' | 'function';
  database: string;
  name: string;
}

export interface DriverCapabilities {
  supportsSchemas: boolean;
  supportsExplainJson: boolean;
  supportsQueryCancel: boolean;
  supportsTransactions: boolean;
  supportsSshTunnel: boolean;
  supportsNativeDumpTools: boolean;
}

export interface DriverDescriptor {
  id: DriverId;
  displayName: string;
  defaultPort: number;
  capabilities: DriverCapabilities;
}

export interface ConnectionTestResult {
  ok: boolean;
  serverVersion?: string;
  latencyMs?: number;
  error?: string;
}

export interface QueryColumn {
  name: string;
  nativeType: string;
  canonicalType: CanonicalType;
  table?: string;
  database?: string;
}

export interface QueryResult {
  columns: QueryColumn[];
  rows: CellValue[][];
  rowCount: number;
  affectedRows?: number;
  insertId?: string;
  message?: string;
  durationMs: number;
}

export type ExportFormat =
  | 'csv'
  | 'tsv'
  | 'sql_insert'
  | 'xlsx'
  | 'json'
  | 'ndjson'
  | 'markdown'
  | 'html';

export type ExportScope = 'selection' | 'page' | 'all';

export interface ExportOptions {
  format: ExportFormat;
  includeHeaders: boolean;
  delimiter: string;
  nullText: string;
  tableName: string;
  batchSize: number;
  insertIgnore: boolean;
  prettyJson: boolean;
  utf8Bom: boolean;
}

export type TransactionMode = 'auto' | 'manual';

export interface QueryExecutionLogEntry {
  id: string;
  connectionId: string;
  connectionName: string;
  database?: string;
  sql: string;
  startedAt: string;
  durationMs: number;
  rowCount?: number;
  affectedRows?: number;
  status: 'ok' | 'error' | 'cancelled';
  error?: string;
}

export interface EditableResultTable {
  database: string;
  table: string;
  details: TableDetails;
  canEdit: boolean;
  reason?: string;
}

export interface ExplainPlanNode {
  id: string;
  operation: string;
  table?: string;
  alias?: string;
  accessType?: string;
  key?: string;
  possibleKeys?: string[];
  keyLength?: string;
  rowsExamined?: number;
  rowsProduced?: number;
  filtered?: number;
  cost?: number;
  attachedCondition?: string;
  warnings: string[];
  children: ExplainPlanNode[];
}

export interface ExplainPlanData {
  format: 'json' | 'tree';
  raw: string;
  root?: ExplainPlanNode;
  queryCost?: number;
  sql: string;
}

export interface ResultTabData {
  id: string;
  title: string;
  sql: string;
  connectionId: string;
  connectionName: string;
  database?: string;
  pinned: boolean;
  isRunning: boolean;
  result?: QueryResult;
  error?: string;
  executedAt: string;
  appliedLimit?: number;
  hasMoreRows?: boolean;
  paginated?: boolean;
  pageIndex?: number;
  pageSize?: number;
  isPaging?: boolean;
  totalRowCount?: number;
  isCounting?: boolean;
  sortColumn?: string;
  sortDirection?: 'asc' | 'desc';
  editableTable?: EditableResultTable;
  explainPlan?: ExplainPlanData;
}

export type RowKey = Record<string, CellValue>;

export interface RowUpdate {
  rowIndex: number;
  key: RowKey;
  changes: Record<string, CellValue>;
}

export interface RowInsert {
  tempId: string;
  values: Record<string, CellValue>;
}

export interface RowDelete {
  rowIndex: number;
  key: RowKey;
}

export interface GridChangeset {
  database: string;
  table: string;
  updates: RowUpdate[];
  inserts: RowInsert[];
  deletes: RowDelete[];
}

export interface ParameterizedStatement {
  sql: string;
  params: unknown[];
  previewSql: string;
}

export interface ChangesetPreview {
  statements: ParameterizedStatement[];
  warnings: string[];
}

export type TransferMode = 'structure_and_data' | 'structure_only' | 'data_only';

export type TransferConflictStrategy = 'fail' | 'drop_recreate' | 'truncate' | 'append';

export interface TableTransferItem {
  sourceTable: string;
  targetTable: string;
}

export interface TableTransferRequest {
  sourceConnectionId: string;
  sourceDatabase: string;
  targetConnectionId: string;
  targetDatabase: string;
  tables: TableTransferItem[];
  mode: TransferMode;
  conflictStrategy: TransferConflictStrategy;
  disableForeignKeyChecks: boolean;
  resetAutoIncrement: boolean;
  batchSize: number;
}

export interface TableTransferProgress {
  table: string;
  tableIndex: number;
  totalTables: number;
  rowsCopied: number;
  status: 'pending' | 'running' | 'done' | 'error' | 'cancelled';
  message: string;
}

export interface MysqldumpOptions {
  database: string;
  tables: string[];
  mode: TransferMode;
  singleTransaction: boolean;
  routines: boolean;
  triggers: boolean;
  events: boolean;
  addDropTable: boolean;
  hexBlob: boolean;
  disableGtidPurged: boolean;
  gzip: boolean;
  extraArgs: string;
}

export interface MysqlImportOptions {
  database: string;
  force: boolean;
  charset: string;
  extraArgs: string;
}

export interface DatabaseSpec {
  name: string;
  charset?: string;
  collation?: string;
}

export interface EditableColumn {
  id: string;
  originalName?: string;
  name: string;
  type: string;
  nullable: boolean;
  defaultValue: string | null;
  defaultIsExpression?: boolean;
  isPrimaryKey: boolean;
  isAutoIncrement: boolean;
  comment: string;
}

export interface EditableIndex {
  id: string;
  originalName?: string;
  name: string;
  isUnique: boolean;
  type: string;
  columns: Array<{ columnName: string; subPart?: number }>;
  comment: string;
}

export interface EditableForeignKey {
  id: string;
  originalName?: string;
  name: string;
  columnName: string;
  referencedDatabase: string;
  referencedTable: string;
  referencedColumn: string;
  onUpdate: string;
  onDelete: string;
}

export interface TableDesignDraft {
  database: string;
  originalTableName?: string;
  tableName: string;
  engine: string;
  charset?: string;
  collation?: string;
  comment: string;
  columns: EditableColumn[];
  indexes: EditableIndex[];
  foreignKeys: EditableForeignKey[];
}
