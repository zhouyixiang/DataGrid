import type * as vscode from 'vscode';
import type { RpcRequestMessage, RpcResponseMessage } from '../../shared/protocol.js';

type RpcHandler = (params: unknown) => Promise<unknown> | unknown;

function isRpcRequest(msg: unknown): msg is RpcRequestMessage {
  return (
    typeof msg === 'object' &&
    msg !== null &&
    (msg as { type?: unknown }).type === 'rpc:request' &&
    typeof (msg as { id?: unknown }).id === 'string' &&
    typeof (msg as { method?: unknown }).method === 'string'
  );
}

export class WebviewRpcHost implements vscode.Disposable {
  private readonly handlers = new Map<string, RpcHandler>();
  private readonly subscription: vscode.Disposable;
  private disposed = false;

  constructor(private readonly webview: vscode.Webview) {
    this.subscription = webview.onDidReceiveMessage((raw) => {
      void this.handleMessage(raw);
    });
  }

  handle<TParams, TResult>(
    method: string,
    handler: (params: TParams) => Promise<TResult> | TResult
  ): void {
    this.handlers.set(method, handler as RpcHandler);
  }

  notify(method: string, params?: unknown): Thenable<boolean> {
    if (this.disposed) {
      return Promise.resolve(false);
    }
    return this.webview.postMessage({
      type: 'rpc:notification',
      method,
      params,
    });
  }

  private async safePost(message: RpcResponseMessage): Promise<void> {
    if (this.disposed) {
      return;
    }
    try {
      await this.webview.postMessage(message);
    } catch {
      // Webview was disposed while an async handler was running
    }
  }

  private async handleMessage(raw: unknown): Promise<void> {
    if (this.disposed || !isRpcRequest(raw)) {
      return;
    }

    const handler = this.handlers.get(raw.method);
    if (!handler) {
      await this.safePost({
        type: 'rpc:response',
        id: raw.id,
        ok: false,
        error: `Unknown RPC method: ${raw.method}`,
      });
      return;
    }

    try {
      const result = await handler(raw.params);
      await this.safePost({
        type: 'rpc:response',
        id: raw.id,
        ok: true,
        result,
      });
    } catch (err) {
      await this.safePost({
        type: 'rpc:response',
        id: raw.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    this.handlers.clear();
  }
}
