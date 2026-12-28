import { createEffect, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import type {
  EditableColumn,
  EditableForeignKey,
  EditableIndex,
  TableDesignDraft,
} from '../../../shared/models.js';
import { rpcCall } from '../lib/rpc.js';

type DesignerTab = 'columns' | 'indexes' | 'fks' | 'general';

interface DesignerInitState {
  mode: 'create' | 'edit';
  connectionName: string;
  readOnly: boolean;
  draft: TableDesignDraft;
  availableTables: string[];
}

const COMMON_TYPES = [
  'bigint',
  'bigint unsigned',
  'int',
  'int unsigned',
  'smallint',
  'tinyint',
  'tinyint(1)',
  'decimal(10,2)',
  'double',
  'varchar(64)',
  'varchar(255)',
  'char(36)',
  'text',
  'mediumtext',
  'longtext',
  'json',
  'date',
  'datetime',
  'timestamp',
  'time',
  'blob',
  'binary(16)',
  'varbinary(255)',
];

const FK_ACTIONS = ['RESTRICT', 'CASCADE', 'SET NULL', 'NO ACTION'];

let uidCounter = 1;
const uid = (prefix: string) => `${prefix}-${Date.now()}-${uidCounter++}`;

export function TableDesigner() {
  const [loaded, setLoaded] = createSignal(false);
  const [mode, setMode] = createSignal<'create' | 'edit'>('create');
  const [connectionName, setConnectionName] = createSignal('');
  const [readOnly, setReadOnly] = createSignal(false);
  const [availableTables, setAvailableTables] = createSignal<string[]>([]);
  const [activeTab, setActiveTab] = createSignal<DesignerTab>('columns');

  const [database, setDatabase] = createSignal('');
  const [originalTableName, setOriginalTableName] = createSignal<string | undefined>(undefined);
  const [tableName, setTableName] = createSignal('');
  const [engine, setEngine] = createSignal('InnoDB');
  const [charset, setCharset] = createSignal('');
  const [collation, setCollation] = createSignal('');
  const [comment, setComment] = createSignal('');

  const [columns, setColumns] = createSignal<EditableColumn[]>([]);
  const [indexes, setIndexes] = createSignal<EditableIndex[]>([]);
  const [foreignKeys, setForeignKeys] = createSignal<EditableForeignKey[]>([]);

  const [refColumnsCache, setRefColumnsCache] = createSignal<Record<string, string[]>>({});
  const [previewSql, setPreviewSql] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const buildDraft = (): TableDesignDraft => ({
    database: database(),
    originalTableName: originalTableName(),
    tableName: tableName(),
    engine: engine(),
    charset: charset() || undefined,
    collation: collation() || undefined,
    comment: comment(),
    columns: columns(),
    indexes: indexes(),
    foreignKeys: foreignKeys(),
  });

  const loadRefColumns = async (db: string, tbl: string) => {
    const key = `${db}.${tbl}`;
    if (!tbl || refColumnsCache()[key]) return;
    const res = await rpcCall<{ columns: string[] }, { database: string; table: string }>(
      'designer/listTableColumns',
      { database: db, table: tbl }
    );
    setRefColumnsCache((prev) => ({ ...prev, [key]: res.columns }));
  };

  onMount(async () => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const target = e.target as HTMLElement | null;
      if (
        target?.tagName === 'INPUT' ||
        target?.tagName === 'SELECT' ||
        target?.tagName === 'TEXTAREA'
      ) {
        return;
      }
      e.preventDefault();
      void rpcCall('designer/cancel');
    };
    window.addEventListener('keydown', onKey);
    onCleanup(() => window.removeEventListener('keydown', onKey));

    const init = await rpcCall<DesignerInitState>('designer/getInitialState');
    setMode(init.mode);
    setConnectionName(init.connectionName);
    setReadOnly(init.readOnly);
    setAvailableTables(init.availableTables);
    setDatabase(init.draft.database);
    setOriginalTableName(init.draft.originalTableName);
    setTableName(init.draft.tableName);
    setEngine(init.draft.engine);
    setCharset(init.draft.charset ?? '');
    setCollation(init.draft.collation ?? '');
    setComment(init.draft.comment);
    setColumns(init.draft.columns);
    setIndexes(init.draft.indexes);
    setForeignKeys(init.draft.foreignKeys);
    setLoaded(true);

    for (const fk of init.draft.foreignKeys) {
      void loadRefColumns(fk.referencedDatabase || init.draft.database, fk.referencedTable);
    }
  });

  createEffect(() => {
    if (!loaded()) return;
    const draft = buildDraft();
    void rpcCall<{ sql: string }, { draft: TableDesignDraft }>('designer/previewSql', {
      draft,
    }).then((r) => setPreviewSql(r.sql));
  });

  // Column operations
  const updateColumn = (id: string, patch: Partial<EditableColumn>) => {
    setColumns((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  };

  const addColumn = () => {
    setColumns((prev) => [
      ...prev,
      {
        id: uid('col'),
        name: `col_${prev.length + 1}`,
        type: 'varchar(255)',
        nullable: true,
        defaultValue: null,
        isPrimaryKey: false,
        isAutoIncrement: false,
        comment: '',
      },
    ]);
  };

  const moveColumn = (index: number, delta: number) => {
    setColumns((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  // Index operations
  const updateIndex = (id: string, patch: Partial<EditableIndex>) => {
    setIndexes((prev) => prev.map((idx) => (idx.id === id ? { ...idx, ...patch } : idx)));
  };

  const addIndex = () => {
    const firstCol = columns()[0]?.name ?? '';
    setIndexes((prev) => [
      ...prev,
      {
        id: uid('idx'),
        name: `idx_${tableName()}_${firstCol || prev.length + 1}`,
        isUnique: false,
        type: 'BTREE',
        columns: firstCol ? [{ columnName: firstCol }] : [],
        comment: '',
      },
    ]);
  };

  const toggleIndexColumn = (idx: EditableIndex, colName: string) => {
    const exists = idx.columns.some((c) => c.columnName === colName);
    const nextCols = exists
      ? idx.columns.filter((c) => c.columnName !== colName)
      : [...idx.columns, { columnName: colName }];
    updateIndex(idx.id, { columns: nextCols });
  };

  // FK operations
  const updateFk = (id: string, patch: Partial<EditableForeignKey>) => {
    setForeignKeys((prev) => prev.map((fk) => (fk.id === id ? { ...fk, ...patch } : fk)));
  };

  const addFk = () => {
    const localCol = columns()[0]?.name ?? '';
    const refTable = availableTables()[0] ?? '';
    if (refTable) void loadRefColumns(database(), refTable);
    setForeignKeys((prev) => [
      ...prev,
      {
        id: uid('fk'),
        name: `fk_${tableName()}_${localCol || prev.length + 1}`,
        columnName: localCol,
        referencedDatabase: database(),
        referencedTable: refTable,
        referencedColumn: '',
        onUpdate: 'RESTRICT',
        onDelete: 'RESTRICT',
      },
    ]);
  };

  const handleExecute = async () => {
    setError(null);
    const seenCols = new Set<string>();
    for (const col of columns()) {
      const name = col.name.trim();
      if (!name) continue;
      const lower = name.toLowerCase();
      if (seenCols.has(lower)) {
        setActiveTab('columns');
        setError(`Duplicate column name: "${name}".`);
        return;
      }
      seenCols.add(lower);
    }
    for (const fk of foreignKeys()) {
      if (!fk.name.trim() || !fk.columnName || !fk.referencedTable || !fk.referencedColumn) {
        setActiveTab('fks');
        setError(`Foreign key "${fk.name || '(unnamed)'}" is missing a referenced table or column.`);
        return;
      }
    }

    setBusy(true);
    try {
      await rpcCall<{ ok: boolean }, { draft: TableDesignDraft }>('designer/execute', {
        draft: buildDraft(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Show when={loaded()} fallback={<div class="dg-empty">Loading table designer...</div>}>
      <div class="dg-root">
        <div class="dg-toolbar">
          <strong>
            {mode() === 'create' ? 'New Table' : `Modify Table: ${originalTableName()}`}
          </strong>
          <span class="dg-meta">
            {connectionName()} · {database()}
            {readOnly() ? ' [RO]' : ''}
          </span>
          <div class="dg-toolbar-spacer" />
          <label class="dg-meta" for="td-table-name">
            Table Name:
          </label>
          <input
            type="text"
            id="td-table-name"
            value={tableName()}
            onInput={(e) => setTableName(e.currentTarget.value)}
            style={{ width: '200px' }}
          />
        </div>

        <div class="dg-tabbar" role="tablist">
          <button
            type="button"
            role="tab"
            class="dg-tab"
            aria-selected={activeTab() === 'columns'}
            onClick={() => setActiveTab('columns')}
          >
            Columns ({columns().length})
          </button>
          <button
            type="button"
            role="tab"
            class="dg-tab"
            aria-selected={activeTab() === 'indexes'}
            onClick={() => setActiveTab('indexes')}
          >
            Indexes ({indexes().length})
          </button>
          <button
            type="button"
            role="tab"
            class="dg-tab"
            aria-selected={activeTab() === 'fks'}
            onClick={() => setActiveTab('fks')}
          >
            Foreign Keys ({foreignKeys().length})
          </button>
          <button
            type="button"
            role="tab"
            class="dg-tab"
            aria-selected={activeTab() === 'general'}
            onClick={() => setActiveTab('general')}
          >
            General
          </button>
        </div>

        <datalist id="mysql-common-types">
          <For each={COMMON_TYPES}>{(t) => <option value={t} />}</For>
        </datalist>

        <div class="dg-structure-scroll" style={{ flex: 1 }}>
          {/* COLUMNS TAB */}
          <Show when={activeTab() === 'columns'}>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button type="button" class="dg-tool-btn primary" onClick={addColumn}>
                + Add Column
              </button>
            </div>
            <table class="dg-struct-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Type</th>
                  <th>Null</th>
                  <th>PK</th>
                  <th>AI</th>
                  <th>Default</th>
                  <th>Comment</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                <For each={columns()}>
                  {(col, i) => (
                    <tr>
                      <td>
                        <input
                          type="text"
                          value={col.name}
                          onInput={(e) => updateColumn(col.id, { name: e.currentTarget.value })}
                          style={{ 'min-width': '130px' }}
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          list="mysql-common-types"
                          value={col.type}
                          onInput={(e) => updateColumn(col.id, { type: e.currentTarget.value })}
                          style={{ 'min-width': '130px' }}
                        />
                      </td>
                      <td>
                        <input
                          type="checkbox"
                          checked={col.nullable}
                          onChange={(e) =>
                            updateColumn(col.id, { nullable: e.currentTarget.checked })
                          }
                        />
                      </td>
                      <td>
                        <input
                          type="checkbox"
                          checked={col.isPrimaryKey}
                          onChange={(e) =>
                            updateColumn(col.id, {
                              isPrimaryKey: e.currentTarget.checked,
                              nullable: e.currentTarget.checked ? false : col.nullable,
                            })
                          }
                        />
                      </td>
                      <td>
                        <input
                          type="checkbox"
                          checked={col.isAutoIncrement}
                          onChange={(e) =>
                            updateColumn(col.id, { isAutoIncrement: e.currentTarget.checked })
                          }
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          placeholder="(none)"
                          value={col.defaultValue ?? ''}
                          onInput={(e) =>
                            updateColumn(col.id, {
                              defaultValue:
                                e.currentTarget.value === '' ? null : e.currentTarget.value,
                            })
                          }
                          style={{ 'min-width': '110px' }}
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          value={col.comment}
                          onInput={(e) => updateColumn(col.id, { comment: e.currentTarget.value })}
                          style={{ 'min-width': '110px' }}
                        />
                      </td>
                      <td style={{ 'white-space': 'nowrap' }}>
                        <button
                          type="button"
                          class="dg-tool-btn"
                          onClick={() => moveColumn(i(), -1)}
                          title="Move Up"
                        >
                          ↑
                        </button>{' '}
                        <button
                          type="button"
                          class="dg-tool-btn"
                          onClick={() => moveColumn(i(), 1)}
                          title="Move Down"
                        >
                          ↓
                        </button>{' '}
                        <button
                          type="button"
                          class="dg-tool-btn danger"
                          onClick={() => setColumns((prev) => prev.filter((c) => c.id !== col.id))}
                        >
                          ×
                        </button>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </Show>

          {/* INDEXES TAB */}
          <Show when={activeTab() === 'indexes'}>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button type="button" class="dg-tool-btn primary" onClick={addIndex}>
                + Add Index
              </button>
            </div>
            <Show
              when={indexes().length > 0}
              fallback={<span class="dg-meta">No secondary indexes defined.</span>}
            >
              <table class="dg-struct-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Type</th>
                    <th>Unique</th>
                    <th>Columns (click in order)</th>
                    <th>Comment</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  <For each={indexes()}>
                    {(idx) => (
                      <tr>
                        <td>
                          <input
                            type="text"
                            value={idx.name}
                            onInput={(e) => updateIndex(idx.id, { name: e.currentTarget.value })}
                          />
                        </td>
                        <td>
                          <select
                            value={idx.type}
                            onChange={(e) => updateIndex(idx.id, { type: e.currentTarget.value })}
                          >
                            <option value="BTREE">BTREE</option>
                            <option value="HASH">HASH</option>
                            <option value="FULLTEXT">FULLTEXT</option>
                          </select>
                        </td>
                        <td>
                          <input
                            type="checkbox"
                            checked={idx.isUnique}
                            onChange={(e) =>
                              updateIndex(idx.id, { isUnique: e.currentTarget.checked })
                            }
                          />
                        </td>
                        <td>
                          <div class="dg-badge-list">
                            <For each={columns().filter((c) => c.name.trim())}>
                              {(c) => {
                                const pos = () =>
                                  idx.columns.findIndex((ic) => ic.columnName === c.name);
                                return (
                                  <button
                                    type="button"
                                    class={`dg-idx-badge ${pos() >= 0 ? 'active' : ''}`}
                                    onClick={() => toggleIndexColumn(idx, c.name)}
                                  >
                                    {c.name}
                                    {pos() >= 0 ? ` (${pos() + 1})` : ''}
                                  </button>
                                );
                              }}
                            </For>
                          </div>
                        </td>
                        <td>
                          <input
                            type="text"
                            value={idx.comment}
                            onInput={(e) => updateIndex(idx.id, { comment: e.currentTarget.value })}
                          />
                        </td>
                        <td>
                          <button
                            type="button"
                            class="dg-tool-btn danger"
                            onClick={() =>
                              setIndexes((prev) => prev.filter((item) => item.id !== idx.id))
                            }
                          >
                            ×
                          </button>
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </Show>
          </Show>

          {/* FOREIGN KEYS TAB */}
          <Show when={activeTab() === 'fks'}>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button type="button" class="dg-tool-btn primary" onClick={addFk}>
                + Add Foreign Key
              </button>
            </div>
            <Show
              when={foreignKeys().length > 0}
              fallback={<span class="dg-meta">No foreign keys defined.</span>}
            >
              <table class="dg-struct-table">
                <thead>
                  <tr>
                    <th>Constraint</th>
                    <th>Column</th>
                    <th>Ref Table</th>
                    <th>Ref Column</th>
                    <th>ON UPDATE</th>
                    <th>ON DELETE</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  <For each={foreignKeys()}>
                    {(fk) => {
                      const refKey = () => `${fk.referencedDatabase || database()}.${fk.referencedTable}`;
                      const refCols = () => refColumnsCache()[refKey()] ?? [];
                      return (
                        <tr>
                          <td>
                            <input
                              type="text"
                              value={fk.name}
                              onInput={(e) => updateFk(fk.id, { name: e.currentTarget.value })}
                            />
                          </td>
                          <td>
                            <select
                              value={fk.columnName}
                              onChange={(e) =>
                                updateFk(fk.id, { columnName: e.currentTarget.value })
                              }
                            >
                              <For each={columns().filter((c) => c.name.trim())}>
                                {(c) => <option value={c.name}>{c.name}</option>}
                              </For>
                            </select>
                          </td>
                          <td>
                            <select
                              value={fk.referencedTable}
                              onChange={(e) => {
                                const tbl = e.currentTarget.value;
                                updateFk(fk.id, { referencedTable: tbl, referencedColumn: '' });
                                void loadRefColumns(fk.referencedDatabase || database(), tbl);
                              }}
                            >
                              <For each={availableTables()}>
                                {(t) => <option value={t}>{t}</option>}
                              </For>
                            </select>
                          </td>
                          <td>
                            <select
                              value={fk.referencedColumn}
                              onChange={(e) =>
                                updateFk(fk.id, { referencedColumn: e.currentTarget.value })
                              }
                            >
                              <option value="">(select)</option>
                              <For each={refCols()}>
                                {(c) => <option value={c}>{c}</option>}
                              </For>
                            </select>
                          </td>
                          <td>
                            <select
                              value={fk.onUpdate}
                              onChange={(e) => updateFk(fk.id, { onUpdate: e.currentTarget.value })}
                            >
                              <For each={FK_ACTIONS}>{(a) => <option value={a}>{a}</option>}</For>
                            </select>
                          </td>
                          <td>
                            <select
                              value={fk.onDelete}
                              onChange={(e) => updateFk(fk.id, { onDelete: e.currentTarget.value })}
                            >
                              <For each={FK_ACTIONS}>{(a) => <option value={a}>{a}</option>}</For>
                            </select>
                          </td>
                          <td>
                            <button
                              type="button"
                              class="dg-tool-btn danger"
                              onClick={() =>
                                setForeignKeys((prev) => prev.filter((item) => item.id !== fk.id))
                              }
                            >
                              ×
                            </button>
                          </td>
                        </tr>
                      );
                    }}
                  </For>
                </tbody>
              </table>
            </Show>
          </Show>

          {/* GENERAL TAB */}
          <Show when={activeTab() === 'general'}>
            <div class="panel-body" style={{ 'max-width': '520px' }}>
              <div class="field">
                <label for="gen-engine">Storage Engine</label>
                <select
                  id="gen-engine"
                  value={engine()}
                  onChange={(e) => setEngine(e.currentTarget.value)}
                >
                  <option value="InnoDB">InnoDB</option>
                  <option value="MyISAM">MyISAM</option>
                  <option value="MEMORY">MEMORY</option>
                </select>
              </div>
              <div class="field">
                <label for="gen-charset">Charset</label>
                <input
                  type="text"
                  id="gen-charset"
                  placeholder="utf8mb4"
                  value={charset()}
                  onInput={(e) => setCharset(e.currentTarget.value)}
                />
              </div>
              <div class="field">
                <label for="gen-collation">Collation</label>
                <input
                  type="text"
                  id="gen-collation"
                  placeholder="utf8mb4_0900_ai_ci"
                  value={collation()}
                  onInput={(e) => setCollation(e.currentTarget.value)}
                />
              </div>
              <div class="field">
                <label for="gen-comment">Table Comment</label>
                <input
                  type="text"
                  id="gen-comment"
                  value={comment()}
                  onInput={(e) => setComment(e.currentTarget.value)}
                />
              </div>
            </div>
          </Show>
        </div>

        {/* Live SQL Preview & Footer */}
        <div
          style={{
            'border-block-start': '1px solid var(--dg-border)',
            padding: '10px 14px',
            display: 'flex',
            'flex-direction': 'column',
            gap: '8px',
            flex: 'none',
          }}
        >
          <span class="dg-meta">Live DDL Preview</span>
          <pre class="dg-code-preview" style={{ 'max-height': '140px' }}>
            {previewSql() || '-- No pending schema changes --'}
          </pre>

          <Show when={error()}>
            <div class="status-banner err" style={{ margin: 0 }} role="alert">
              {error()}
            </div>
          </Show>

          <div style={{ display: 'flex', 'justify-content': 'space-between', gap: '8px' }}>
            <button
              type="button"
              class="btn btn-secondary"
              disabled={!previewSql()}
              onClick={() =>
                void rpcCall<void, { sql: string }>('designer/openInConsole', {
                  sql: previewSql(),
                })
              }
            >
              Open in Console
            </button>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                class="btn btn-secondary"
                onClick={() => void rpcCall('designer/cancel')}
              >
                Cancel
              </button>
              <button
                type="button"
                class="btn btn-primary"
                disabled={busy() || readOnly() || !previewSql()}
                onClick={() => void handleExecute()}
              >
                {busy()
                  ? 'Executing...'
                  : mode() === 'create'
                    ? 'Create Table'
                    : 'Execute ALTER'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Show>
  );
}
