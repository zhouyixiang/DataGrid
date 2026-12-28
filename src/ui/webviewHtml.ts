import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function createNonce(): string {
  return randomBytes(16).toString('base64');
}

function resolveStylesheetUri(
  webview: vscode.Webview,
  extensionUri: vscode.Uri
): vscode.Uri | undefined {
  const webviewDir = path.join(extensionUri.fsPath, 'dist', 'webview');
  if (!existsSync(webviewDir)) {
    return undefined;
  }
  const files = readdirSync(webviewDir);
  const cssFile = files.find((f) => f === 'style.css') ?? files.find((f) => f.endsWith('.css'));
  if (!cssFile) {
    return undefined;
  }
  return webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview', cssFile));
}

export function buildWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  opts: { entryScript: string; title: string; bodyClass?: string }
): string {
  const nonce = createNonce();
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview', opts.entryScript)
  );
  const styleUri = resolveStylesheetUri(webview, extensionUri);
  const styleTag = styleUri ? `<link rel="stylesheet" href="${styleUri.toString()}" />` : '';
  const bodyAttr = opts.bodyClass ? ` class="${escapeHtml(opts.bodyClass)}"` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource}; img-src ${webview.cspSource} data:;" />
  <title>${escapeHtml(opts.title)}</title>
  ${styleTag}
</head>
<body${bodyAttr}>
  <div id="app"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
}
