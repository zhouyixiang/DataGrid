import type {
  RpcNotificationMessage,
  RpcRequestMessage,
  RpcResponseMessage,
} from '../../../shared/protocol.js';

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const vscodeApi: VsCodeApi = acquireVsCodeApi();

interface PendingCall {
  resolve(value: unknown): void;
  reject(reason: Error): void;
}

const pending = new Map<string, PendingCall>();
const notificationListeners = new Map<string, Set<(params: unknown) => void>>();
let nextId = 1;

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  const msg = event.data;
  if (typeof msg !== 'object' || msg === null) {
    return;
  }

  const typed = msg as {
    type?: unknown;
    id?: unknown;
    ok?: unknown;
    result?: unknown;
    error?: unknown;
    method?: unknown;
    params?: unknown;
  };
  if (typed.type === 'rpc:response' && typeof typed.id === 'string') {
    const res = msg as RpcResponseMessage;
    const entry = pending.get(res.id);
    if (!entry) {
      return;
    }
    pending.delete(res.id);
    if (res.ok) {
      entry.resolve(res.result);
    } else {
      entry.reject(new Error(res.error ?? 'Unknown RPC error'));
    }
    return;
  }

  if (typed.type === 'rpc:notification' && typeof typed.method === 'string') {
    const note = msg as RpcNotificationMessage;
    const listeners = notificationListeners.get(note.method);
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener(note.params);
        } catch (err) {
          console.error(`RPC notification listener failed for "${note.method}":`, err);
        }
      }
    }
  }
});

export function rpcCall<TResult, TParams = undefined>(
  method: string,
  params?: TParams,
  timeoutMs?: number
): Promise<TResult> {
  const id = String(nextId++);
  const req: RpcRequestMessage = {
    type: 'rpc:request',
    id,
    method,
    params,
  };

  return new Promise<TResult>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (pending.delete(id)) {
          reject(new Error(`RPC call "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
    }
    pending.set(id, {
      resolve: (value: unknown) => {
        if (timer !== undefined) clearTimeout(timer);
        resolve(value as TResult);
      },
      reject: (reason: Error) => {
        if (timer !== undefined) clearTimeout(timer);
        reject(reason);
      },
    });
    vscodeApi.postMessage(req);
  });
}

export function onRpcNotification(
  method: string,
  listener: (params: unknown) => void
): () => void {
  let set = notificationListeners.get(method);
  if (!set) {
    set = new Set();
    notificationListeners.set(method, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}
