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
    return this.webview.postMessage({
      type: 'rpc:notification',
      method,
      params,
    });
  }

  private async handleMessage(raw: unknown): Promise<void> {
    if (!isRpcRequest(raw)) {
      return;
    }

    const handler = this.handlers.get(raw.method);
    if (!handler) {
      const res: RpcResponseMessage = {
        type: 'rpc:response',
        id: raw.id,
        ok: false,
        error: `Unknown RPC method: ${raw.method}`,
      };
      await this.webview.postMessage(res);
      return;
    }

    try {
      const result = await handler(raw.params);
      const res: RpcResponseMessage = {
        type: 'rpc:response',
        id: raw.id,
        ok: true,
        result,
      };
      await this.webview.postMessage(res);
    } catch (err) {
      const res: RpcResponseMessage = {
        type: 'rpc:response',
        id: raw.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      await this.webview.postMessage(res);
    }
  }

  dispose(): void {
    this.subscription.dispose();
    this.handlers.clear();
  }
}
