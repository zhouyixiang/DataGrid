# Changelog

## 0.1.0 - 2026-12-28

Initial release of **QueryGrid**:

- MySQL / MariaDB connection management with `SecretStorage`, SSH tunneling, and SSL/TLS modes (`preferred`, `required`, `verify_ca`, `verify_identity`).
- Database Explorer with compact nullability indicators, schema visibility filtering, visual Database & Table Designers, and Go to Object.
- Persistent per-connection Query Consoles with CodeLens, automatic pagination, server-side sorting, on-demand `COUNT(*)`, SQL formatter, visual `EXPLAIN` / `EXPLAIN ANALYZE` viewer, Query History, and SQL Log.
- 2D virtualized Results Grid & Table Editor with Rotated View, Quick Find, Column Chooser, rectangular selection with live aggregations, inline editing (with Value Editor & SQL expressions), Column ↔ Composite Index mapping, FK row navigation, and multi-format export (CSV, TSV, SQL INSERT, streaming `.xlsx`, JSON, NDJSON, Markdown, HTML).
- Cross-database Table Transfer engine and SSH-aware `mysqldump`/`mysql` export & import wizard.
