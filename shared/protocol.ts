import type {
  ConnectionConfig,
  ConnectionSecretUpdates,
  ConnectionTestResult,
  DriverDescriptor,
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
