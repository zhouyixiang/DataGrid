import type {
  CellValue,
  ConnectionConfig,
  ConnectionSecretUpdates,
  ConnectionTestResult,
  DriverDescriptor,
  ExportOptions,
  ExportScope,
  QueryColumn,
  QueryExecutionLogEntry,
  ResultTabData,
  SavedSecretFlags,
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
