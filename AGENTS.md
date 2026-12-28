---
description: Architecture, UX, MySQL driver, SolidJS grid, and VS Code webview guardrails for the DataGrid extension.
---

# DataGrid Project Rules

## Architecture & Security Invariants
- Keep core code database-agnostic behind `IDatabaseDriver` + `ISqlDialect` (`src/drivers/types.ts`); MySQL is v1.
- Never store passwords, passphrases, or tokens in `globalState`, logs, or CLI `argv`. Use VS Code `SecretStorage` and pass CLI credentials strictly via `env.MYSQL_PWD` (omitting `MYSQL_PWD` when empty).
- Always validate DDL tokens (`charset`, `collation`, `engine`, index types, FK actions, positive integer `subPart`) in `MySqlDialect` and place `--` before positional DB/table args in `mysqldump`/`mysql`.
- Always render webview HTML through `buildWebviewHtml` (`src/ui/webviewHtml.ts`) so titles/attributes are HTML-escaped and CSP stays consistent.
- Enforce `connection.readOnly` across every mutating path (SQL execution, grid edits, DDL dialogs, table transfer, dump import).
- Log every executed grid DML statement and DDL action via `ExecutionEngine.recordLog` so SQL Log and Query History remain complete.

## MySQL Driver (`mysql2`) Guardrails
- `FieldPacket.type` can be a numeric wire-protocol code; always normalize via `resolveMysqlFieldTypeName(rawType, characterSet ?? charsetNr)` before string operations.
- Inside `mysql2`'s `typeCast` callback, `charsetNr`/`characterSet` is not reliably exposed. Delegate `BLOB`/`TEXT`/`VAR_STRING`/`STRING` to `next()` so `mysql2` decodes UTF-8/CJK text accurately and returns `Buffer` only for genuine binary columns.
- Keep default SSL mode at `'preferred'` with `HANDSHAKE_NO_SSL_SUPPORT` fallback (supports MySQL 8 `caching_sha2_password`), and preserve the distinction between `verify_ca` (`checkServerIdentity: () => undefined`) and `verify_identity`.
- `streamQuery` defaults to 256-byte binary previews; any table transfer or full-table export MUST pass `{ binaryPreviewBytes: Infinity }`.
- When transferring tables between databases on the same connection, open a dedicated target session (`ConnectionManager.openDedicatedSession`) rather than reusing the streaming source session.
- Always qualify `REFERENTIAL_CONSTRAINTS` joins with `kcu.TABLE_NAME = rc.TABLE_NAME`.
- Keep MariaDB CLI compatibility: skip `--set-gtid-purged=OFF` and use `--skip-ssl` when `detectDumpFlavor` returns `'mariadb'`.

## SolidJS & VS Code Webview Guardrails
- **`@tanstack/solid-virtual` reactivity:** Virtual item objects are reused across updates. Inside `<For each={virtualizer.getVirtualItems()}>`, wrap all reactive reads (`props.rows`, `props.columns`, `orderedIndices()`, `activeCell()`, etc.) in accessor functions (`() => ...`).
- **No TDZ in `createVirtualizer`:** `estimateSize` runs synchronously during setup; declare every helper/memo it references *above* `createVirtualizer(...)`.
- **Multi-entry Vite CSP:** Keep `base: './'` in `webview-ui/vite.config.ts` and include `${webview.cspSource}` in `script-src` so shared ES chunks (`chunks/*.js`) load under VS Code's webview CSP.
- **Clipboard:** Never rely on `navigator.clipboard.writeText` inside webviews; route clipboard writes through Extension Host RPC (`vscode.env.clipboard.writeText`).
- **Native `<dialog>` CSS:** Never set `display` unconditionally on `dialog`; scope flex/layout to `dialog[open]` and apply `overscroll-behavior: contain` on `dialog:modal` and `dialog::backdrop`.

## DataGrip UX Conventions
- Explorer columns use compact nullability indicators (`●` NOT NULL, `○` NULL) rather than verbose text.
- Result grid headers show column name + muted secondary type, a 3-state sort indicator (`▲` / `▼` / off), and a hover popover with full column metadata.
- Structure tab displays a 0-based `#` index and interactive Column ↔ Composite Index badges (`PK`, `UQ`, `IDX (seq/total)`).
- Grid editing supports inline `Esc` cancel, Value Editor (`TEXT`/`JSON`/`ƒ SQL Expr`/`HEX`), SQL expressions (`{ kind: 'expression' }`), DML confirmation before Submit, and unsaved-changes confirmation before page/filter reload.
- Query Consoles apply `datagrid.consoleDefaultLimit` (default `500`) to top-level `SELECT`/`WITH` without explicit `LIMIT`, execute selection or statement at cursor on `Ctrl+Enter`, and reveal Results with `preserveFocus = true`.
- Support `Esc` dismissal on dialogs while guarding `Esc` inside active `<input>`/`<select>`/`<textarea>` controls in complex designers.
