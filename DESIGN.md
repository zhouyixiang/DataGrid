# DataGrid — Design Document

**DataGrid** is a DataGrip-inspired database extension for Visual Studio Code. Version 1.0 focuses on **MySQL**, while cleanly isolating all database-specific I/O and SQL syntax behind driver and dialect interfaces so additional engines (PostgreSQL, SQLite, MariaDB, SQL Server) can be added without modifying the core or UI.

---

## 1. UX Philosophy: DataGrip in VS Code

DataGrid maps DataGrip's core workflows onto native VS Code primitives:

| DataGrip Concept | VS Code Primitive in DataGrid | Rationale |
| :--- | :--- | :--- |
| **Database Explorer** | Activity Bar `TreeView` | Native speed, keyboard navigation, filter-as-you-type, context menus, and theme integration. |
| **Query Console** | Standard `.sql` Text Editor (`untitled:` or scratch files) | Keeps VS Code keybindings, Vim mode, multi-cursor, snippets, Git, and themes while binding the file to a connection and database. |
| **Services / Results Window** | Bottom Panel `WebviewView` (tabbed) | Multi-tab result grids, execution log, and errors right next to Terminal/Output, with option to pop out to an Editor Tab. |
| **Table Data Editor** | Editor Tab `WebviewPanel` (`[Data \| Structure \| DDL]`) | Full-width high-density data grid with inline editing, structure + index mapping, and DDL inspection. |
| **Connection & Active Schema** | Status Bar + Editor Title Toolbar | Always-visible active connection (with environment badge/color), database selector, transaction mode, and Run/Stop buttons. |

---

## 2. Performance-First Webview Stack

| Layer | Choice | Rationale |
| :--- | :--- | :--- |
| **UI Framework** | **SolidJS + TypeScript** | Zero Virtual DOM overhead and fine-grained reactivity; editing/selecting a cell updates only that DOM node. Tiny runtime (~7 KB gzipped) for fast webview startup. |
| **Grid Rendering** | **2D Virtualization (`@tanstack/solid-virtual`)** | Virtualizes both rows and columns simultaneously so large result sets (500–100,000 rows, 150+ columns) keep only visible cells in the DOM. Supports O(1) rotated view. |
| **Extension Bundler** | **esbuild** (Host) + **Vite** (Webview) | Sub-second builds and minimal bundle footprint. |
| **IPC & Large Cells** | **Chunked IPC + Lazy Cell Loading** | Large `TEXT`/`BLOB` cells travel as truncated previews (e.g., 256 bytes/chars) and load in full only when opened in the Value Inspector. |
| **Streaming I/O** | **Node Streams (`mysql2` + `exceljs` + `zlib`)** | Exports, Excel generation, table copies, and `mysqldump`/`mysql` operations stream in the Extension Host with constant low memory. |

---

## 3. Feature Set (v1.0 — MySQL)

### A. Connection Management & SSH Tunneling
- **Connection Dialog (SolidJS Webview):** Tabbed form with:
  - *General:* Name, Host, Port (default `3306`), User, Password, Default Database, Environment Tag (`local`, `dev`, `staging`, `prod`), Read-Only toggle.
  - *SSH Tunnel (`ssh2`):* Enable toggle, SSH Host/Port/User, Auth Method (`password`, `privateKey` + optional passphrase, `agent` via `SSH_AUTH_SOCK`).
  - *SSL / TLS:* Mode (`disabled`, `preferred`, `required`, `verify_ca`, `verify_identity`), optional CA, Client Cert, and Client Key file paths.
  - *Advanced:* Connect timeout, charset, timezone.
- **Test Connection:** Returns MySQL server version and round-trip latency (or clear error message).
- **Secure Storage:** All passwords and SSH passphrases live exclusively in VS Code `SecretStorage`. Non-secret connection configs live in `globalState`. Editing a connection preserves stored secrets unless explicitly replaced or cleared.
- **Ephemeral Local Port Forwarding:** SSH tunnels bind `127.0.0.1:<randomPort>` and forward to `<remoteHost>:<remotePort>`. Because it is a real local TCP socket, **`mysql2`, cross-DB transfers, and `mysqldump`/`mysql` CLI tools all work over SSH tunnels automatically.**

### B. Database Explorer (Sidebar)
- Lazy-loaded hierarchical `TreeView`:
  `Connection` → `Database` → `Tables`, `Views`, `Routines (Procedures/Functions)`
- Expanding a Table reveals `Columns`, `Indexes`, and `Foreign Keys`.
  - **Column nodes** display data type, nullability, PK icon, AND inline **index badges** showing composite key positions (e.g. `PK, idx_org_user (1/2)`).
- Context actions:
  - Connect / Disconnect / Edit / Delete connection
  - New Query Console (bound to connection/database)
  - Request **Show DDL** / **Copy DDL** for tables, views, procedures, and functions
  - Targeted Refresh at any tree level

### C. Query Console & Execution *(Milestone 2)*
- Each `.sql` tab binds to `(connectionId, database)`.
- Smart execution (`Ctrl+Enter` / `Cmd+Enter`): runs selection if non-empty, otherwise runs the statement at the caret using a MySQL-aware statement splitter (`DELIMITER`, strings, escapes, comments).
- Cancel query via a control connection issuing `KILL QUERY <threadId>`.
- Transaction mode toggle (`Auto-Commit` vs `Manual`: `BEGIN`/`COMMIT`/`ROLLBACK`).
- Safety prompts on destructive queries (`DROP`, `TRUNCATE`, `UPDATE`/`DELETE` without `WHERE`) especially on `prod`-tagged connections.

### D. 2D Virtualized Result Grid, Rotated View & Multi-Format Export *(Milestone 2)*
- **Multi-Tab Results Panel** with pinning, row count, duration, and SQL execution log.
- **Rotated (Transposed) View:** One-click toggle that flips rows and columns in O(1) inside the virtualizer adapter—frozen left column shows column names & types while rows scroll horizontally.
- **Value Inspector Drawer:** Clean editor/viewer for long `TEXT`, formatted `JSON`, and hex/UTF-8 `BLOB` cells.
- **Multi-Format Export & Copy to Clipboard (`DataExporter`):**
  - Formats: **CSV**, **TSV**, **SQL `INSERT` Statements** (dialect-quoted, single/multi-row batch, optional `INSERT IGNORE`), **Excel (`.xlsx`)** via streaming `exceljs`, **JSON** / NDJSON, **Markdown Table**, and **HTML Table**.
  - Quick Extractor dropdown in the grid toolbar so `Ctrl+C` copies in your chosen format.
  - Export dialog with scope selector (*Selection*, *Current Page*, *Full Result/Table* streamed from DB), live 10-line preview, Copy to Clipboard, or Save to File.

### E. Unified Table Editor: `[ Data | Structure | DDL ]` *(Milestone 3)*
1. **Data:** Editable 2D virtualized grid, `WHERE`/`ORDER BY` filter bar, pagination (default `500` rows/page), inline edits + staged changes (`+`/`-`/clone/`NULL`), `Preview DML`, transactional `Submit`, and `Revert`.
2. **Structure (Column ↔ Index Mapping):**
   - Columns table includes a dedicated **`Indexes`** column displaying inline badges for every index covering each column with composite order (e.g., `PK`, `UQ idx_email`, `IDX idx_org_created (1/2)`).
   - Interactive cross-highlighting between the Columns table and the Indexes table.
   - Foreign Keys table with outgoing/incoming references and click-to-jump navigation.
3. **DDL:** Formatted `SHOW CREATE TABLE` output with syntax highlighting, Copy, and Open in Query Console.

### F. Cross-DB Copy, `mysqldump`/Import & SQL Intelligence *(Milestone 4)*
- **Copy Table(s) & Data Between Databases (`TableTransferEngine`):** Same or different connections (including SSH tunnels). Modes: *Structure + Data*, *Structure Only*, *Data Only*. Conflict strategies: *Fail*, *Drop & Recreate*, *Truncate & Insert*, *Append*. Streams via batched parameterized inserts with progress and cancel.
- **Export / Import via `mysqldump` & `mysql` (`NativeToolsRunner`):**
  - Auto-detects binaries on `PATH` with configurable settings (`datagrid.mysql.mysqldumpPath`, `datagrid.mysql.mysqlClientPath`).
  - Export supports table selection, `--single-transaction`, `--routines`, `--triggers`, `--events`, `--add-drop-table`, `--hex-blob`, `--set-gtid-purged=OFF`, `.sql.gz` streaming compression, live command preview, and passes passwords exclusively via `MYSQL_PWD`.
  - Import streams `.sql` / `.sql.gz` with byte-based progress, live output log, and cancel.
- **Schema-Aware SQL Intelligence:** Fault-tolerant SQL tokenizer with alias-aware completion, FK `JOIN ... ON` hints, hover metadata, `Go to Table / Object`, and searchable Query History.

### Post-v1 Roadmap
- Visual Modify Table designer (`ALTER TABLE` preview)
- ER Diagram viewer from FK metadata
- Visual `EXPLAIN FORMAT=JSON` tree
- Additional drivers: PostgreSQL, SQLite, MariaDB, SQL Server

---

## 4. Architecture (Multi-Database Ready)

Database-specific code is split into two narrow abstractions:
1. **`IDatabaseDriver`** — Runtime I/O (connections, sessions, query execution, cancellation, schema introspection, DDL).
2. **`ISqlDialect`** — Pure, stateless syntax & semantics (identifier quoting, statement splitting, type mapping, query builders, literal formatting).

```mermaid
flowchart TB
    subgraph VSCode["VS Code UI Layer"]
        Tree["Database Explorer & History (TreeView)"]
        Editor["SQL Query Consoles (.sql + Language Providers)"]
        Panel["Results Panel (WebviewView - SolidJS)"]
        Tab["Table Editor & Connection Dialog (WebviewPanel - SolidJS)"]
    end

    subgraph Core["Extension Host Core (DB-Agnostic)"]
        RPC["Typed Webview RPC Bridge"]
        ConnMgr["Connection Manager (SecretStorage)"]
        SSH["SSH Tunnel Manager (ssh2 -> 127.0.0.1:port)"]
        Exec["Execution Engine (TX, Cancel, History)"]
        Export["DataExporter & TableTransferEngine"]
        Tools["NativeToolsRunner (mysqldump / mysql)"]
        Cache["Metadata Cache (Normalized Schema Graph)"]
    end

    subgraph Registry["Driver Registry"]
        IFace["IDatabaseDriver + ISqlDialect + DriverCapabilities"]
        MySQL["MySQL Driver (mysql2) [v1]"]
        PG["PostgreSQL Driver [Future]"]
        SQLite["SQLite Driver [Future]"]
    end

    Tree --> ConnMgr
    Tree --> Cache
    Editor --> Exec
    Panel <--> RPC
    Tab <--> RPC
    RPC --> ConnMgr
    RPC --> Exec
    RPC --> Export
    RPC --> Tools
    ConnMgr --> SSH
    ConnMgr --> IFace
    Exec --> IFace
    Export --> IFace
    Tools --> SSH
    Cache --> IFace
    IFace --- MySQL
    IFace -.- PG
    IFace -.- SQLite
```

### Core Interfaces

```ts
export interface IDatabaseDriver {
  readonly descriptor: DriverDescriptor;
  readonly dialect: ISqlDialect;

  connect(config: ResolvedConnectionConfig, endpointOverride?: ConnectEndpointOverride): Promise<IDbSession>;
  testConnection(config: ResolvedConnectionConfig, endpointOverride?: ConnectEndpointOverride): Promise<ConnectionTestResult>;
}

export interface IDbSession {
  execute(sql: string, params?: unknown[], options?: ExecuteOptions): Promise<QueryResult>;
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

export interface ISqlDialect {
  quoteIdentifier(name: string): string;
  splitStatements(sql: string): SqlStatementSpan[];
  mapColumnType(nativeType: string): CanonicalType;
  buildSelectQuery(req: TableDataRequest): { sql: string; params: unknown[] };
  formatLiteral(value: CellValue): string;
}
```

Future drivers can optionally expose `INativeDumpTools` (e.g., `pg_dump` / `psql`) so the Export/Import UI stays driver-agnostic.

---

## 5. Key Engineering Mitigations

1. **MySQL Precision & Timezone Safety (`mysql2`)**
   - Configured with `supportBigNumbers: true`, `bigNumberStrings: true`, `dateStrings: true`, and a custom `typeCast` returning a typed `CellValue` discriminated union so 64-bit `BIGINT` values never lose precision and `DATETIME`/`TIMESTAMP` values never drift across timezones.
   - Binary/BLOB values return hex previews capped at 256 bytes with exact `byteLength`.
2. **Reliable Query Cancellation**
   - Captures `connection.threadId` on connect; cancellation opens a short-lived control connection (through the same SSH tunnel/TLS settings) and issues `KILL QUERY ?`.
3. **SSH Tunnel Lifecycle**
   - Tracks all active forwarded TCP sockets and tears them down cleanly on disconnect, test completion, error, or extension deactivation.
4. **Fault-Tolerant SQL Lexing**
   - Statement splitter handles `'...'`, `"..."`, `` `...` ``, backslash escapes, `-- `, `#`, `/* ... */` comments, and `DELIMITER <token>` blocks, returning exact character offsets for caret execution.
5. **Security & Isolation**
   - Credentials never touch `globalState`, logs, or command-line arguments (`MYSQL_PWD` used for CLI tools).
   - Webviews run under strict Content Security Policy with nonce-protected scripts and communicate strictly via typed RPC.

---

## 6. Repository Layout

```text
DataGrid/
├── DESIGN.md
├── package.json                  # Extension manifest & host dependencies
├── tsconfig.json
├── esbuild.config.mjs            # Bundles src/extension.ts -> dist/extension.js
├── vitest.config.ts
├── media/
│   └── datagrid-icon.svg         # Activity Bar icon
├── shared/                       # Shared between Extension Host & Webviews
│   ├── models.ts                 # ConnectionConfig, TableDetails, CellValue, etc.
│   └── protocol.ts               # Typed Webview <-> Host RPC definitions
├── src/
│   ├── extension.ts              # Activation & command registration
│   ├── core/
│   │   ├── sshTunnel.ts          # ssh2 local ephemeral TCP forwarder
│   │   ├── connectionManager.ts  # globalState + SecretStorage + active sessions
│   │   └── webviewRpc.ts         # Host-side typed RPC router
│   ├── drivers/
│   │   ├── types.ts              # IDatabaseDriver, ISqlDialect contracts
│   │   ├── registry.ts           # DriverRegistry
│   │   └── mysql/
│   │       ├── mysqlTypes.ts     # Canonical type mapping & precision-safe typeCast
│   │       ├── mysqlDialect.ts   # Backtick quoting, DELIMITER splitter, query builder
│   │       └── mysqlDriver.ts    # mysql2 session, introspection, DDL, KILL QUERY
│   ├── ui/
│   │   ├── explorerProvider.ts   # Database Explorer TreeView
│   │   ├── statusBar.ts          # Active connection status bar item
│   │   └── connectionPanel.ts    # Connection Dialog WebviewPanel
│   └── test/                     # Vitest unit tests
└── webview-ui/                   # SolidJS + Vite frontend
    ├── package.json
    ├── tsconfig.json
    ├── vite.config.ts
    └── src/
        ├── entries/connection.tsx
        ├── lib/rpc.ts
        ├── styles/theme.css
        └── views/ConnectionForm.tsx
```

---

## 7. Implementation Milestones

1. **Milestone 1 — Core, Driver, SSH & Explorer** *(Current)*
   - Scaffolding (`esbuild` + `Vite`/SolidJS), shared models/RPC, `IDatabaseDriver`/`ISqlDialect`, MySQL driver, `ssh2` tunnel manager, `SecretStorage` `ConnectionManager`, SolidJS Connection Dialog, Database Explorer `TreeView`, Status Bar, DDL Viewer/Copy, and unit tests.
2. **Milestone 2 — Query Console, Results Grid & Rotated View**
   - `.sql` console binding, Execution Engine (`Ctrl+Enter`, `KILL QUERY`, transactions), Bottom Panel 2D virtualized SolidJS Grid, Rotated View, Value Inspector, and Multi-Format Export/Copy (CSV, TSV, SQL Insert, Excel `.xlsx`, JSON, Markdown, HTML).
3. **Milestone 3 — Table Editor, Structure (Column ↔ Index) & DDL**
   - Unified `[Data | Structure | DDL]` tab, filter/sort bar, pagination, staged inline edits (`Preview DML` / `Submit` / `Revert`), Structure view with interactive Column ↔ Index mapping badges, and DDL tab.
4. **Milestone 4 — Transfers, `mysqldump`/Import & SQL Intelligence**
   - Cross-DB table & data copy (`TableTransferEngine`), `mysqldump` export & `mysql` import (`NativeToolsRunner`), metadata cache, alias/FK-aware SQL autocomplete & hover, Go to Table, and Query History.
