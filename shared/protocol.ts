import type {
  CellValue,
  ChangesetPreview,
  ConnectionConfig,
  ConnectionSecretUpdates,
  ConnectionTestResult,
  DatabaseNode,
  DriverDescriptor,
  ExportOptions,
  ExportScope,
  GridChangeset,
  QueryColumn,
  QueryExecutionLogEntry,
  QueryResult,
  ResultTabData,
  SavedSecretFlags,
  TableDetails,
} from './models.js';

export interface RpcRequestMessage {
  type: 'rpc:request';
  id: string;
  method: string;
  params?: unknown;
}

export interface RpcResponseMessage {
  type: 'rpc:response';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface RpcNotificationMessage {
  type: 'rpc:notification';
  method: string;
  params?: unknown;
}

export type RpcMessage =
  | RpcRequestMessage
  | RpcResponseMessage
  | RpcNotificationMessage;

export interface ConnectionInitialState {
  mode: 'create' | 'edit';
  drivers: DriverDescriptor[];
  connection?: ConnectionConfig;
  secretFlags: SavedSecretFlags;
}

export interface ConnectionTestRequest {
  connection: ConnectionConfig;
  secretUpdates: ConnectionSecretUpdates;
}

export interface ConnectionSaveRequest {
  connection: ConnectionConfig;
  secretUpdates: ConnectionSecretUpdates;
}

export interface ConnectionSaveResult {
  saved: ConnectionConfig;
}

export interface BrowseFileRequest {
  title: string;
  filters?: Record<string, string[]>;
}

export interface BrowseFileResult {
  path: string | null;
}

export type ConnectionRpcMap = {
  'connection/getInitialState': {
    params: undefined;
    result: ConnectionInitialState;
  };
  'connection/test': {
    params: ConnectionTestRequest;
    result: ConnectionTestResult;
  };
  'connection/listDatabases': {
    params: ConnectionTestRequest;
    result: { databases: DatabaseNode[]; error?: string };
  };
  'connection/save': {
    params: ConnectionSaveRequest;
    result: ConnectionSaveResult;
  };
  'connection/browseFile': {
    params: BrowseFileRequest;
    result: BrowseFileResult;
  };
  'connection/cancel': {
    params: undefined;
    result: void;
  };
};

export interface ResultsStatePayload {
  tabs: ResultTabData[];
  activeTabId?: string;
  logs: QueryExecutionLogEntry[];
  popoutTabId?: string;
}

export interface ResultsCopyRequest {
  columns: QueryColumn[];
  rows: CellValue[][];
  options: ExportOptions;
}

export interface ResultsExportRequest {
  tabId: string;
  columns: QueryColumn[];
  rows: CellValue[][];
  scope: ExportScope;
  options: ExportOptions;
}

export interface ExportFileResult {
  ok: boolean;
  filePath?: string;
  rowCount?: number;
  cancelled?: boolean;
  error?: string;
}

export type ResultsRpcMap = {
  'results/getState': {
    params: undefined;
    result: ResultsStatePayload;
  };
  'results/setActiveTab': {
    params: { tabId: string };
    result: void;
  };
  'results/closeTab': {
    params: { tabId: string };
    result: void;
  };
  'results/togglePin': {
    params: { tabId: string };
    result: void;
  };
  'results/cancelQuery': {
    params: { tabId: string };
    result: void;
  };
  'results/loadPage': {
    params: {
      tabId: string;
      pageIndex: number;
      pageSize?: number;
      sortColumn?: string | null;
      sortDirection?: 'asc' | 'desc' | null;
    };
    result: void;
  };
  'results/countRows': {
    params: { tabId: string };
    result: { totalRowCount: number };
  };
  'results/previewChanges': {
    params: { tabId: string; changeset: GridChangeset };
    result: ChangesetPreview;
  };
  'results/submitChanges': {
    params: { tabId: string; changeset: GridChangeset };
    result: { ok: boolean; executedStatements: number; affectedRows: number };
  };
  'results/openForeignKeyRow': {
    params: {
      connectionId: string;
      database: string;
      table: string;
      column: string;
      value: CellValue;
    };
    result: void;
  };
  'results/copyFormatted': {
    params: ResultsCopyRequest;
    result: { ok: boolean; bytes: number };
  };
  'results/exportToFile': {
    params: ResultsExportRequest;
    result: ExportFileResult;
  };
  'results/popOutTab': {
    params: { tabId: string };
    result: void;
  };
  'results/clearLogs': {
    params: undefined;
    result: void;
  };
};

export interface TableInitialData {
  connectionId: string;
  connectionName: string;
  readOnly: boolean;
  details: TableDetails;
  ddl: string;
  pageSize: number;
  page: QueryResult;
  pageIndex: number;
  where: string;
  orderBy: string;
}

export interface TableLoadPageRequest {
  where: string;
  orderBy: string;
  limit: number;
  offset: number;
}

export interface TableExportRequest {
  columns: QueryColumn[];
  rows: CellValue[][];
  scope: ExportScope;
  where: string;
  orderBy: string;
  options: ExportOptions;
}

export type TableEditorRpcMap = {
  'table/getInitialData': {
    params: undefined;
    result: TableInitialData;
  };
  'table/loadPage': {
    params: TableLoadPageRequest;
    result: { page: QueryResult };
  };
  'table/refreshStructure': {
    params: undefined;
    result: { details: TableDetails; ddl: string };
  };
  'table/previewChanges': {
    params: { changeset: GridChangeset };
    result: ChangesetPreview;
  };
  'table/submitChanges': {
    params: { changeset: GridChangeset };
    result: { ok: boolean; executedStatements: number; affectedRows: number };
  };
  'table/copyFormatted': {
    params: ResultsCopyRequest;
    result: { ok: boolean; bytes: number };
  };
  'table/exportToFile': {
    params: TableExportRequest;
    result: ExportFileResult;
  };
  'table/openForeignKeyTarget': {
    params: { database: string; table: string };
    result: void;
  };
  'table/openForeignKeyRow': {
    params: { database: string; table: string; column: string; value: CellValue };
    result: void;
  };
  'table/countRows': {
    params: { where: string };
    result: { totalRowCount: number };
  };
  'table/openDdlInConsole': {
    params: undefined;
    result: void;
  };
  'table/copyDdl': {
    params: undefined;
    result: void;
  };
};
