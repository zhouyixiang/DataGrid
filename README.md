# QueryGrid

Fast, full-featured MySQL database client for VS Code — architected around a database-agnostic driver interface (`IDatabaseDriver` + `ISqlDialect`) for easy multi-database expansion.

## Features

### Connection & Explorer
- **MySQL 5.7 / 8.0 & MariaDB** support with `caching_sha2_password` (default SSL `preferred` with fallback, plus `verify_ca` and `verify_identity` TLS modes).
- **SSH Tunneling** via password, private key (+ passphrase), or SSH agent (Windows OpenSSH pipe & POSIX `SSH_AUTH_SOCK`).
- **Secure Credential Storage** — passwords and passphrases are stored exclusively in VS Code `SecretStorage`, never in plain extension state or CLI arguments.
- **Database Explorer** with compact nullability indicators (`●` NOT NULL, `○` NULL), environment badges (`LOCAL`, `DEV`, `STAGING`, `PROD`), read-only protection, and **per-connection schema visibility filtering** (*Schemas* tab & **Filter Visible Databases...**).
- **Visual Database & Table Designers** — create, modify, truncate, or drop databases and tables with live DDL preview.
- **Go to Table / Object** quick search across tables, views, and routines.

### Query Console & SQL Tooling
- **Persistent per-connection SQL consoles** with inline CodeLens controls (`Run`, `Run All`, connection/database switcher, `Auto`/`Manual` transactions, page size).
- **Smart Execution** (`Ctrl+Enter` / `Cmd+Enter`) runs the active selection or statement at cursor; `Ctrl+Shift+Enter` runs all statements.
- **Automatic Pagination** for large `SELECT`/`WITH` results without an explicit `LIMIT` (configurable via `datagrid.consoleDefaultLimit`, default `500`), plus on-demand **Count rows** (`SELECT COUNT(*)`) and **server-side sorting**.
- **Visual `EXPLAIN` & `EXPLAIN ANALYZE` Viewer** — renders `EXPLAIN FORMAT=JSON` as a tree with total cost, access-type badges, and warnings (`Full Table Scan`, `Using filesort`, `Using temporary`, `No index used`).
- **MySQL Formatter** (`Shift+Alt+F` / `DataGrid: Format SQL`) supporting both document and range formatting while preserving strings, backticks, comments, and `DELIMITER` blocks.
- **Schema-aware autocomplete & hover**, SQL Log, and searchable Query History.

### High-Performance Results Grid & Table Editor
- **2D Virtualized Grid** (SolidJS + `@tanstack/solid-virtual`) with **Rotated (Transposed) View**, **Quick Find (`Ctrl+F`)** with optional row filtering, **Column Chooser** (show/hide/jump), and resizable column headers.
- **Full Keyboard Navigation** (`Arrows`, `Tab`, `Home`/`End`, `Enter`/`F2`, `Delete`/`Backspace` for `NULL`, `Shift+Click`/`Shift+Arrows` rectangular selection).
- **Live Selection Aggregations** (`Cells`, `Non-null`, `NULL`, `Distinct`, `Sum`, `Avg`, `Min`, `Max`) in the grid status bar.
- **Inline Editing** in both the Table Editor and single-table Query Console results — with Value Editor (`TEXT`/`JSON`/`ƒ SQL Expr`/`HEX`), SQL expressions, DML preview/confirmation, transactional submit, and unsaved-changes guards.
- **Interactive Structure View** with 0-based `#` column indices, Column ↔ Composite Index mapping badges (`PK`, `UQ`, `IDX (seq/total)`), and **Foreign Key navigation** (jump directly to referenced table or filtered row).
- **Multi-Format Copy & Export** — `CSV`, `TSV`, `SQL INSERT`, streaming **Excel (`.xlsx`)**, `JSON`, `NDJSON`, `Markdown`, and `HTML`.

### Transfer & Native CLI Tools
- **Copy Tables Between Databases** with structure/data modes, conflict strategies, full-fidelity streaming (including binary/BLOB columns), and safe same-connection handling.
- **`mysqldump` Export & `mysql` Import** wizard — SSH-tunnel aware, `.sql.gz` support, MariaDB compatibility, SSL flag forwarding, and credentials passed strictly via `MYSQL_PWD`.

## Requirements
- VS Code `1.90.0` or newer.
- Optional: `mysqldump` and `mysql` client binaries on `PATH` (or configured via `datagrid.mysql.mysqldumpPath` / `datagrid.mysql.mysqlClientPath`) for dump/import workflows.

## Settings

| Setting | Default | Description |
| :--- | :--- | :--- |
| `datagrid.defaultPageSize` | `500` | Default rows per page in the Table Data Editor. |
| `datagrid.consoleDefaultLimit` | `500` | Default page size for automatic pagination on `SELECT`/`WITH` queries without explicit `LIMIT` (`0` to disable). |
| `datagrid.mysql.mysqldumpPath` | `""` | Custom path to `mysqldump` (auto-detected if empty). |
| `datagrid.mysql.mysqlClientPath` | `""` | Custom path to `mysql` CLI (auto-detected if empty). |

## Keybindings

| Shortcut | Action |
| :--- | :--- |
| `Ctrl+Enter` / `Cmd+Enter` | Run selection or SQL statement at cursor |
| `Ctrl+Shift+Enter` / `Cmd+Shift+Enter` | Run all statements in the active SQL editor |
| `Ctrl+F` / `Cmd+F` | Quick Find in the focused Results/Table grid |
| `Shift+Alt+F` / `Shift+Option+F` | Format SQL document or selection |

## License

[MIT](LICENSE)
