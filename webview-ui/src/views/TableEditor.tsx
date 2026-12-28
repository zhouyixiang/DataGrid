import { createMemo, createSignal, ErrorBoundary, For, onCleanup, onMount, Show } from 'solid-js';
import type {
  CellValue,
  ChangesetPreview,
  ColumnIndexRef,
  ExportOptions,
  ExportScope,
  ForeignKeyInfo,
  GridChangeset,
  QueryColumn,
  RowKey,
  TableDetails,
} from '../../../shared/models.js';
import type { TableInitialData } from '../../../shared/protocol.js';
import { DataGrid } from '../components/DataGrid.js';
import { onRpcNotification, rpcCall } from '../lib/rpc.js';

type EditorTab = 'data' | 'structure' | 'ddl';

interface InsertedRowState {
  tempId: string;
  values: CellValue[];
}

function formatIndexBadgeLabel(ref: ColumnIndexRef): string {
  if (ref.isPrimary) {
    return ref.totalColumnsInIndex > 1
      ? `PK (${ref.seqInIndex}/${ref.totalColumnsInIndex})`
      : 'PK';
  }
  const prefix = ref.isUnique ? 'UQ' : 'IDX';
  return ref.totalColumnsInIndex > 1
    ? `${prefix} ${ref.indexName} (${ref.seqInIndex}/${ref.totalColumnsInIndex})`
    : `${prefix} ${ref.indexName}`;
}

export function TableEditor() {
  const [loaded, setLoaded] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [activeTab, setActiveTab] = createSignal<EditorTab>('data');

  const [connectionName, setConnectionName] = createSignal('');
  const [readOnly, setReadOnly] = createSignal(false);
  const [details, setDetails] = createSignal<TableDetails | null>(null);
  const [ddl, setDdl] = createSignal('');

  const [columns, setColumns] = createSignal<QueryColumn[]>([]);
  const [originalRows, setOriginalRows] = createSignal<CellValue[][]>([]);
  const [pageIndex, setPageIndex] = createSignal(0);
  const [pageSize, setPageSize] = createSignal(500);
  const [whereInput, setWhereInput] = createSignal('');
  const [orderByInput, setOrderByInput] = createSignal('');
  const [appliedWhere, setAppliedWhere] = createSignal('');
  const [appliedOrderBy, setAppliedOrderBy] = createSignal('');
  const [durationMs, setDurationMs] = createSignal(0);
  const [busy, setBusy] = createSignal(false);
  const [feedback, setFeedback] = createSignal<{ ok: boolean; text: string } | null>(null);
  const [totalRowCount, setTotalRowCount] = createSignal<number | undefined>(undefined);
  const [isCounting, setIsCounting] = createSignal(false);
  const [serverSortCol, setServerSortCol] = createSignal<string | undefined>(undefined);
  const [serverSortDir, setServerSortDir] = createSignal<'asc' | 'desc' | undefined>(undefined);

  // Staged editing state
  const [editedCells, setEditedCells] = createSignal<Map<number, Record<number, CellValue>>>(
    new Map()
  );
  const [deletedRows, setDeletedRows] = createSignal<Set<number>>(new Set());
  const [insertedRows, setInsertedRows] = createSignal<InsertedRowState[]>([]);
  const [activeCell, setActiveCell] = createSignal<{ row: number; col: number } | null>(null);

  // Preview / Confirm DML modal
  const [previewData, setPreviewData] = createSignal<ChangesetPreview | null>(null);
  const [previewMode, setPreviewMode] = createSignal<'preview' | 'confirm'>('preview');

  // Structure cross-highlighting
  const [highlightedIndex, setHighlightedIndex] = createSignal<string | null>(null);

  // Native <dialog> unsaved-changes confirmation
  let dirtyDialogRef: HTMLDialogElement | undefined;
  let pendingDiscardAction: (() => void) | null = null;

  const confirmIfDirty = (action: () => void) => {
    if (pendingChangeCount() === 0) {
      action();
      return;
    }
    pendingDiscardAction = action;
    dirtyDialogRef?.showModal();
  };

  let tempCounter = 1;

  const loadPage = async (nextPageIndex: number, where: string, orderBy: string, limit: number) => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await rpcCall<
        { page: TableInitialData['page'] },
        { where: string; orderBy: string; limit: number; offset: number }
      >('table/loadPage', {
        where,
        orderBy,
        limit,
        offset: nextPageIndex * limit,
      });
      setColumns(res.page.columns);
      setOriginalRows(res.page.rows);
      setDurationMs(res.page.durationMs);
      setPageIndex(nextPageIndex);
      setPageSize(limit);
      if (where !== appliedWhere()) {
        setTotalRowCount(undefined);
      }
      setAppliedWhere(where);
      setAppliedOrderBy(orderBy);
      setActiveCell(null);
      revertChanges();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  onMount(async () => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && previewData()) {
        setPreviewData(null);
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKey);
    const offStruct = onRpcNotification('table/structureChanged', (payload) => {
      const data = payload as { details?: TableDetails; ddl?: string } | undefined;
      if (data?.details) setDetails(data.details);
      if (data?.ddl !== undefined) setDdl(data.ddl);
    });
    const offFilter = onRpcNotification('table/applyFilter', (payload) => {
      const data = payload as { where?: string; orderBy?: string } | undefined;
      if (!data) return;
      const nextWhere = data.where ?? '';
      const nextOrder = data.orderBy ?? '';
      confirmIfDirty(() => {
        setActiveTab('data');
        setWhereInput(nextWhere);
        setOrderByInput(nextOrder);
        setServerSortCol(undefined);
        setServerSortDir(undefined);
        void loadPage(0, nextWhere, nextOrder, pageSize());
      });
    });
    onCleanup(() => {
      window.removeEventListener('keydown', onKey);
      offStruct();
      offFilter();
    });

    try {
      const init = await rpcCall<TableInitialData>('table/getInitialData');
      setConnectionName(init.connectionName);
      setReadOnly(init.readOnly);
      setDetails(init.details);
      setDdl(init.ddl);
      setPageSize(init.pageSize);
      setPageIndex(init.pageIndex);
      setWhereInput(init.where ?? '');
      setOrderByInput(init.orderBy ?? '');
      setAppliedWhere(init.where ?? '');
      setAppliedOrderBy(init.orderBy ?? '');
      setColumns(init.page.columns);
      setOriginalRows(init.page.rows);
      setDurationMs(init.page.durationMs);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  });

  const displayRows = createMemo<CellValue[][]>(() => {
    const edits = editedCells();
    const base = originalRows().map((row, rIdx) => {
      const rowEdits = edits.get(rIdx);
      if (!rowEdits) return row;
      return row.map((cell, cIdx) => (cIdx in rowEdits ? rowEdits[cIdx] : cell));
    });
    const added = insertedRows().map((ins) => ins.values);
    return [...base, ...added];
  });

  const pendingChangeCount = createMemo(() => {
    let count = deletedRows().size + insertedRows().length;
    for (const rowEdits of editedCells().values()) {
      count += Object.keys(rowEdits).length;
    }
    return count;
  });

  const revertChanges = () => {
    setEditedCells(new Map());
    setDeletedRows(new Set<number>());
    setInsertedRows([]);
    setPreviewData(null);
  };

  const handleCellChange = (rowIndex: number, colIndex: number, value: CellValue) => {
    const baseCount = originalRows().length;
    if (rowIndex >= baseCount) {
      const insIdx = rowIndex - baseCount;
      setInsertedRows((prev) =>
        prev.map((ins, i) =>
          i === insIdx
            ? {
                ...ins,
                values: ins.values.map((v, c) => (c === colIndex ? value : v)),
              }
            : ins
        )
      );
      return;
    }
    setEditedCells((prev) => {
      const next = new Map(prev);
      const rowEdits = { ...(next.get(rowIndex) ?? {}), [colIndex]: value };
      next.set(rowIndex, rowEdits);
      return next;
    });
  };

  const addRow = () => {
    const cols = columns();
    const values: CellValue[] = cols.map(() => ({ kind: 'null' }));
    setInsertedRows((prev) => [...prev, { tempId: `ins-${tempCounter++}`, values }]);
  };

  const cloneSelectedRow = () => {
    const act = activeCell();
    if (!act) return;
    const source = displayRows()[act.row];
    if (!source) return;
    setInsertedRows((prev) => [...prev, { tempId: `ins-${tempCounter++}`, values: [...source] }]);
  };

  const deleteSelectedRow = () => {
    const act = activeCell();
    if (!act) return;
    const baseCount = originalRows().length;
    if (act.row >= baseCount) {
      const insIdx = act.row - baseCount;
      setInsertedRows((prev) => prev.filter((_, i) => i !== insIdx));
      return;
    }
    setDeletedRows((prev) => {
      const next = new Set(prev);
      if (next.has(act.row)) next.delete(act.row);
      else next.add(act.row);
      return next;
    });
  };

  const setActiveCellNull = () => {
    const act = activeCell();
    if (!act) return;
    handleCellChange(act.row, act.col, { kind: 'null' });
  };

  const revertSingleCell = (rowIndex: number, colIndex: number) => {
    setEditedCells((prev) => {
      const rowEdits = prev.get(rowIndex);
      if (!rowEdits || !(colIndex in rowEdits)) return prev;
      const next = new Map(prev);
      const copy = { ...rowEdits };
      delete copy[colIndex];
      if (Object.keys(copy).length === 0) {
        next.delete(rowIndex);
      } else {
        next.set(rowIndex, copy);
      }
      return next;
    });
  };

  const buildRowKey = (rowIndex: number): RowKey => {
    const orig = originalRows()[rowIndex] ?? [];
    const cols = columns();
    const key: RowKey = {};
    for (let i = 0; i < cols.length; i++) {
      key[cols[i].name] = orig[i] ?? { kind: 'null' };
    }
    return key;
  };

  const buildChangeset = (): GridChangeset => {
    const det = details()!;
    const cols = columns();

    const updates = Array.from(editedCells().entries())
      .filter(([rowIdx]) => !deletedRows().has(rowIdx))
      .map(([rowIndex, colMap]) => {
        const changes: Record<string, CellValue> = {};
        for (const [cIdxStr, val] of Object.entries(colMap)) {
          const colName = cols[Number(cIdxStr)]?.name;
          if (colName) changes[colName] = val;
        }
        return { rowIndex, key: buildRowKey(rowIndex), changes };
      });

    const deletes = Array.from(deletedRows()).map((rowIndex) => ({
      rowIndex,
      key: buildRowKey(rowIndex),
    }));

    const inserts = insertedRows().map((ins) => {
      const values: Record<string, CellValue> = {};
      for (let i = 0; i < cols.length; i++) {
        values[cols[i].name] = ins.values[i] ?? { kind: 'null' };
      }
      return { tempId: ins.tempId, values };
    });

    return {
      database: det.database,
      table: det.table,
      updates,
      inserts,
      deletes,
    };
  };

  const handlePreviewDml = async (mode: 'preview' | 'confirm' = 'preview') => {
    const preview = await rpcCall<ChangesetPreview, { changeset: GridChangeset }>(
      'table/previewChanges',
      {
        changeset: buildChangeset(),
      }
    );
    setPreviewMode(mode);
    setPreviewData(preview);
  };

  const handleSubmitChanges = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await rpcCall<
        { ok: boolean; executedStatements: number; affectedRows: number },
        { changeset: GridChangeset }
      >('table/submitChanges', { changeset: buildChangeset() });
      setPreviewData(null);
      await loadPage(pageIndex(), appliedWhere(), appliedOrderBy(), pageSize());
      setFeedback({
        ok: true,
        text: `Committed ${res.executedStatements} statement(s) (${res.affectedRows} row(s) affected).`,
      });
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshStructure = async () => {
    const res = await rpcCall<{ details: TableDetails; ddl: string }>('table/refreshStructure');
    setDetails(res.details);
    setDdl(res.ddl);
  };

  const handleCopy = async (cols: QueryColumn[], rows: CellValue[][], options: ExportOptions) => {
    await rpcCall('table/copyFormatted', { columns: cols, rows, options });
  };

  const handleCopyText = async (text: string) => {
    await rpcCall('table/copyText', { text });
  };

  const handleCountRows = async () => {
    setIsCounting(true);
    try {
      const res = await rpcCall<{ totalRowCount: number }, { where: string }>(
        'table/countRows',
        { where: appliedWhere() }
      );
      setTotalRowCount(res.totalRowCount);
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setIsCounting(false);
    }
  };

  const handleServerSort = (colName: string, dir: 'asc' | 'desc' | null) => {
    const escaped = `\`${colName.replace(/`/g, '``')}\``;
    const nextOrder = dir ? `${escaped} ${dir === 'desc' ? 'DESC' : 'ASC'}` : '';
    confirmIfDirty(() => {
      setServerSortCol(dir ? colName : undefined);
      setServerSortDir(dir ?? undefined);
      setOrderByInput(nextOrder);
      void loadPage(0, appliedWhere(), nextOrder, pageSize());
    });
  };

  const handleNavigateFk = (fk: ForeignKeyInfo, value: CellValue) => {
    void rpcCall('table/openForeignKeyRow', {
      database: fk.referencedDatabase,
      table: fk.referencedTable,
      column: fk.referencedColumn,
      value,
    });
  };

  const handleExport = async (
    cols: QueryColumn[],
    rows: CellValue[][],
    scope: ExportScope,
    options: ExportOptions
  ) => {
    await rpcCall('table/exportToFile', {
      columns: cols,
      rows,
      scope,
      where: appliedWhere(),
      orderBy: appliedOrderBy(),
      options,
    });
  };

  const isColumnInHighlightedIndex = (colName: string): boolean => {
    const activeIdx = highlightedIndex();
    if (!activeIdx) return false;
    const idx = details()?.indexes.find((i) => i.name === activeIdx);
    return idx?.columns.some((c) => c.columnName === colName) ?? false;
  };

  return (
    <Show
      when={loaded()}
      fallback={<div class="dg-empty">Loading table data and structure...</div>}
    >
      <Show
        when={!loadError() && details()}
        fallback={<div class="dg-error-box">{loadError() ?? 'Failed to load table.'}</div>}
      >
        {(det) => (
          <div class="dg-root">
            {/* Unified [ Data | Structure | DDL ] Tab Bar */}
            <div class="dg-tabbar" role="tablist" aria-label="Table editor views">
              <button
                type="button"
                role="tab"
                class="dg-tab"
                aria-selected={activeTab() === 'data'}
                onClick={() => setActiveTab('data')}
              >
                Data
              </button>
              <button
                type="button"
                role="tab"
                class="dg-tab"
                aria-selected={activeTab() === 'structure'}
                onClick={() => setActiveTab('structure')}
              >
                Structure ({det().columns.length} cols · {det().indexes.length} idx)
              </button>
              <button
                type="button"
                role="tab"
                class="dg-tab"
                aria-selected={activeTab() === 'ddl'}
                onClick={() => setActiveTab('ddl')}
              >
                DDL
              </button>
              <div class="dg-toolbar-spacer" />
              <span class="dg-meta" style={{ 'align-self': 'center', 'padding-inline': '8px' }}>
                {connectionName()} · {det().database}.{det().table}
                {readOnly() ? ' [RO]' : ''}
              </span>
            </div>

            <Show when={feedback()}>
              {(fb) => (
                <div
                  class={`dg-toolbar ${fb().ok ? 'dg-status-ok' : 'dg-status-err'}`}
                  role="status"
                >
                  <span>{fb().text}</span>
                  <div class="dg-toolbar-spacer" />
                  <button type="button" class="dg-tool-btn" onClick={() => setFeedback(null)}>
                    Dismiss
                  </button>
                </div>
              )}
            </Show>

            {/* DATA TAB */}
            <Show when={activeTab() === 'data'}>
              <form
                class="dg-filter-bar"
                onSubmit={(e) => {
                  e.preventDefault();
                  confirmIfDirty(() => void loadPage(0, whereInput(), orderByInput(), pageSize()));
                }}
              >
                <label for="tbl-where">WHERE</label>
                <input
                  type="text"
                  id="tbl-where"
                  placeholder="e.g. status = 'active' AND id > 10"
                  value={whereInput()}
                  onInput={(e) => setWhereInput(e.currentTarget.value)}
                />
                <label for="tbl-order">ORDER BY</label>
                <input
                  type="text"
                  id="tbl-order"
                  placeholder="e.g. created_at DESC"
                  style={{ 'max-width': '220px' }}
                  value={orderByInput()}
                  onInput={(e) => setOrderByInput(e.currentTarget.value)}
                />
                <button type="submit" class="dg-tool-btn primary" disabled={busy()}>
                  Apply
                </button>
                <button
                  type="button"
                  class="dg-tool-btn"
                  disabled={busy()}
                  onClick={() => {
                    confirmIfDirty(() => {
                      setWhereInput('');
                      setOrderByInput('');
                      void loadPage(0, '', '', pageSize());
                    });
                  }}
                >
                  Clear
                </button>
              </form>

              <ErrorBoundary
                fallback={(err) => (
                  <div class="dg-error-box">Grid render error: {String(err)}</div>
                )}
              >
                <DataGrid
                  columns={columns()}
                  columnDetails={det().columns}
                  foreignKeys={det().foreignKeys}
                  rows={displayRows()}
                  rowOffset={pageIndex() * pageSize()}
                  pageKey={`${pageIndex()}:${appliedOrderBy()}`}
                  defaultTableName={`${det().database}.${det().table}`}
                  allowFullExport={true}
                  editable={!readOnly()}
                  serverSortColumn={serverSortCol()}
                  serverSortDirection={serverSortDir()}
                  onServerSort={handleServerSort}
                  onNavigateForeignKey={handleNavigateFk}
                  isRowInserted={(r) => r >= originalRows().length}
                  isRowDeleted={(r) => deletedRows().has(r)}
                  isCellEdited={(r, c) => Boolean(editedCells().get(r) && c in editedCells().get(r)!)}
                  onCellChange={handleCellChange}
                  onRevertCell={revertSingleCell}
                  onActiveCellChange={(row, col) => setActiveCell({ row, col })}
                  onCopyFormatted={handleCopy}
                  onCopyText={handleCopyText}
                  onExport={handleExport}
                  extraToolbar={() => (
                    <>
                      <Show when={!readOnly()}>
                        <div class="dg-toolbar-group">
                          <button type="button" class="dg-tool-btn" onClick={addRow}>
                            + Add
                          </button>
                          <button
                            type="button"
                            class="dg-tool-btn"
                            disabled={!activeCell()}
                            onClick={cloneSelectedRow}
                          >
                            Clone
                          </button>
                          <button
                            type="button"
                            class="dg-tool-btn"
                            disabled={!activeCell()}
                            onClick={deleteSelectedRow}
                          >
                            - Delete
                          </button>
                          <button
                            type="button"
                            class="dg-tool-btn"
                            disabled={!activeCell()}
                            onClick={setActiveCellNull}
                          >
                            NULL
                          </button>
                        </div>
                        <Show when={pendingChangeCount() > 0}>
                          <div class="dg-toolbar-group">
                            <button
                              type="button"
                              class="dg-tool-btn"
                              onClick={() => void handlePreviewDml('preview')}
                            >
                              Preview DML
                            </button>
                            <button
                              type="button"
                              class="dg-tool-btn primary"
                              disabled={busy()}
                              onClick={() => void handlePreviewDml('confirm')}
                            >
                              Submit ({pendingChangeCount()})
                            </button>
                            <button type="button" class="dg-tool-btn" onClick={revertChanges}>
                              Revert
                            </button>
                          </div>
                        </Show>
                      </Show>

                      <div class="dg-toolbar-group">
                        <button
                          type="button"
                          class="dg-tool-btn"
                          disabled={busy() || pageIndex() === 0}
                          onClick={() =>
                            confirmIfDirty(
                              () => void loadPage(0, appliedWhere(), appliedOrderBy(), pageSize())
                            )
                          }
                        >
                          «
                        </button>
                        <button
                          type="button"
                          class="dg-tool-btn"
                          disabled={busy() || pageIndex() === 0}
                          onClick={() =>
                            confirmIfDirty(
                              () =>
                                void loadPage(
                                  pageIndex() - 1,
                                  appliedWhere(),
                                  appliedOrderBy(),
                                  pageSize()
                                )
                            )
                          }
                        >
                          ‹
                        </button>
                        <span class="dg-meta">
                          Page {pageIndex() + 1}
                          {totalRowCount() !== undefined && pageSize() > 0
                            ? ` / ${Math.max(1, Math.ceil(totalRowCount()! / pageSize()))}`
                            : ''}
                        </span>
                        <button
                          type="button"
                          class="dg-tool-btn"
                          disabled={busy() || originalRows().length < pageSize()}
                          onClick={() =>
                            confirmIfDirty(
                              () =>
                                void loadPage(
                                  pageIndex() + 1,
                                  appliedWhere(),
                                  appliedOrderBy(),
                                  pageSize()
                                )
                            )
                          }
                        >
                          ›
                        </button>
                        <select
                          aria-label="Rows per page"
                          value={String(pageSize())}
                          onChange={(e) => {
                            const next = Number.parseInt(e.currentTarget.value, 10) || 500;
                            confirmIfDirty(
                              () => void loadPage(0, appliedWhere(), appliedOrderBy(), next)
                            );
                          }}
                        >
                          <option value="100">100</option>
                          <option value="500">500</option>
                          <option value="1000">1000</option>
                        </select>
                        <button
                          type="button"
                          class="dg-tool-btn"
                          disabled={busy()}
                          onClick={() =>
                            confirmIfDirty(
                              () =>
                                void loadPage(
                                  pageIndex(),
                                  appliedWhere(),
                                  appliedOrderBy(),
                                  pageSize()
                                )
                            )
                          }
                        >
                          Refresh
                        </button>
                        <button
                          type="button"
                          class="dg-tool-btn"
                          disabled={busy() || isCounting()}
                          onClick={() => void handleCountRows()}
                          title="Run SELECT COUNT(*) for current filter"
                        >
                          {isCounting()
                            ? 'Counting...'
                            : totalRowCount() !== undefined
                              ? `Total: ${totalRowCount()!.toLocaleString()}`
                              : 'Count rows'}
                        </button>
                        <span class="dg-meta">{durationMs()} ms</span>
                      </div>
                    </>
                  )}
                />
              </ErrorBoundary>
            </Show>

            {/* STRUCTURE TAB (with Column <-> Composite Index mapping badges!) */}
            <Show when={activeTab() === 'structure'}>
              <div class="dg-structure-scroll">
                <div style={{ display: 'flex', 'align-items': 'center', gap: '12px' }}>
                  <span class="dg-meta">
                    Engine: {det().engine ?? 'unknown'} · Est. rows:{' '}
                    {det().rowCountEstimate?.toLocaleString() ?? 'unknown'}
                    {det().comment ? ` · ${det().comment}` : ''}
                  </span>
                  <div class="dg-toolbar-spacer" />
                  <Show when={highlightedIndex()}>
                    <button
                      type="button"
                      class="dg-tool-btn"
                      onClick={() => setHighlightedIndex(null)}
                    >
                      Clear highlight ({highlightedIndex()})
                    </button>
                  </Show>
                  <Show when={!readOnly()}>
                    <button
                      type="button"
                      class="dg-tool-btn primary"
                      onClick={() => void rpcCall('table/openDesigner')}
                    >
                      Modify Table...
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="dg-tool-btn"
                    onClick={() => void handleRefreshStructure()}
                  >
                    Refresh Structure
                  </button>
                </div>

                <section>
                  <h3 class="dg-section-title">Columns ({det().columns.length})</h3>
                  <table class="dg-struct-table">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Name</th>
                        <th>Type</th>
                        <th>Nullable</th>
                        <th>Default</th>
                        <th>Extra</th>
                        <th>Indexes</th>
                        <th>Comment</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={det().columns}>
                        {(col, idx) => (
                          <tr class={isColumnInHighlightedIndex(col.name) ? 'highlighted' : ''}>
                            <td class="dg-meta">{idx()}</td>
                            <td>
                              <strong>{col.name}</strong>
                            </td>
                            <td>
                              <code>{col.nativeType}</code>
                            </td>
                            <td>{col.nullable ? 'YES' : 'NO'}</td>
                            <td>{col.defaultValue ?? <em class="dg-meta">NULL</em>}</td>
                            <td>{col.extra ?? ''}</td>
                            <td>
                              <div class="dg-badge-list">
                                <For each={col.indexes}>
                                  {(idxRef) => (
                                    <button
                                      type="button"
                                      class={`dg-idx-badge ${
                                        idxRef.isPrimary
                                          ? 'pk'
                                          : idxRef.isUnique
                                            ? 'uq'
                                            : ''
                                      } ${highlightedIndex() === idxRef.indexName ? 'active' : ''}`}
                                      title={`Index: ${idxRef.indexName} (${idxRef.indexType}, pos ${idxRef.seqInIndex}/${idxRef.totalColumnsInIndex}) — click to highlight all participating columns`}
                                      onMouseEnter={() => setHighlightedIndex(idxRef.indexName)}
                                      onClick={() =>
                                        setHighlightedIndex((prev) =>
                                          prev === idxRef.indexName ? null : idxRef.indexName
                                        )
                                      }
                                    >
                                      {formatIndexBadgeLabel(idxRef)}
                                    </button>
                                  )}
                                </For>
                              </div>
                            </td>
                            <td>{col.comment ?? ''}</td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </section>

                <section>
                  <h3 class="dg-section-title">Indexes ({det().indexes.length})</h3>
                  <Show
                    when={det().indexes.length > 0}
                    fallback={<span class="dg-meta">No indexes defined.</span>}
                  >
                    <table class="dg-struct-table">
                      <thead>
                        <tr>
                          <th>Name</th>
                          <th>Type</th>
                          <th>Unique</th>
                          <th>Columns (in order)</th>
                          <th>Cardinality</th>
                          <th>Comment</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={det().indexes}>
                          {(idx) => (
                            <tr
                              class={highlightedIndex() === idx.name ? 'highlighted' : ''}
                              onMouseEnter={() => setHighlightedIndex(idx.name)}
                              onClick={() =>
                                setHighlightedIndex((prev) =>
                                  prev === idx.name ? null : idx.name
                                )
                              }
                              style={{ cursor: 'pointer' }}
                            >
                              <td>
                                <strong>{idx.name}</strong>
                              </td>
                              <td>{idx.type}</td>
                              <td>{idx.isPrimary ? 'PRIMARY' : idx.isUnique ? 'YES' : 'NO'}</td>
                              <td>
                                <code>
                                  {idx.columns
                                    .map((c) =>
                                      c.subPart ? `${c.columnName}(${c.subPart})` : c.columnName
                                    )
                                    .join(', ')}
                                </code>
                              </td>
                              <td>{idx.columns[0]?.cardinality?.toLocaleString() ?? '-'}</td>
                              <td>{idx.comment ?? ''}</td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </Show>
                </section>

                <section>
                  <h3 class="dg-section-title">Foreign Keys ({det().foreignKeys.length})</h3>
                  <Show
                    when={det().foreignKeys.length > 0}
                    fallback={<span class="dg-meta">No foreign keys defined.</span>}
                  >
                    <table class="dg-struct-table">
                      <thead>
                        <tr>
                          <th>Constraint</th>
                          <th>Column</th>
                          <th>References</th>
                          <th>ON UPDATE</th>
                          <th>ON DELETE</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={det().foreignKeys}>
                          {(fk) => (
                            <tr>
                              <td>{fk.name}</td>
                              <td>
                                <code>{fk.columnName}</code>
                              </td>
                              <td>
                                <button
                                  type="button"
                                  class="dg-link-btn"
                                  onClick={() =>
                                    void rpcCall('table/openForeignKeyTarget', {
                                      database: fk.referencedDatabase,
                                      table: fk.referencedTable,
                                    })
                                  }
                                >
                                  {fk.referencedDatabase}.{fk.referencedTable}.{fk.referencedColumn}
                                </button>
                              </td>
                              <td>{fk.onUpdate}</td>
                              <td>{fk.onDelete}</td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </Show>
                </section>
              </div>
            </Show>

            {/* DDL TAB */}
            <Show when={activeTab() === 'ddl'}>
              <div class="dg-toolbar">
                <span class="dg-meta">SHOW CREATE TABLE `{det().database}`.`{det().table}`</span>
                <div class="dg-toolbar-spacer" />
                <button
                  type="button"
                  class="dg-tool-btn"
                  onClick={() => void rpcCall('table/copyDdl')}
                >
                  Copy DDL
                </button>
                <button
                  type="button"
                  class="dg-tool-btn primary"
                  onClick={() => void rpcCall('table/openDdlInConsole')}
                >
                  Open in Query Console
                </button>
              </div>
              <div style={{ flex: 1, overflow: 'auto', padding: '12px' }}>
                <pre class="dg-code-preview" style={{ 'max-height': 'none' }}>
                  {ddl()};
                </pre>
              </div>
            </Show>

            {/* DML Preview / Confirmation Modal */}
            <Show when={previewData()}>
              {(preview) => (
                <div
                  class="dg-modal-backdrop"
                  role="dialog"
                  aria-modal="true"
                  onClick={(e) => {
                    if (e.target === e.currentTarget) setPreviewData(null);
                  }}
                >
                  <div class="dg-modal">
                    <h2>
                      {previewMode() === 'confirm'
                        ? `Confirm Submit Changes (${preview().statements.length} statement(s))`
                        : `Preview SQL Changes (${preview().statements.length} statement(s))`}
                    </h2>
                    <Show when={previewMode() === 'confirm'}>
                      <p class="dg-meta" style={{ margin: 0 }}>
                        Review the generated DML statements below before executing them in a
                        transaction on <strong>{det().database}.{det().table}</strong>.
                      </p>
                    </Show>
                    <Show when={preview().warnings.length > 0}>
                      <div class="dg-error-box" style={{ margin: 0 }}>
                        {preview().warnings.join('\n')}
                      </div>
                    </Show>
                    <pre class="dg-code-preview">
                      {preview()
                        .statements.map((s) => s.previewSql)
                        .join('\n')}
                    </pre>
                    <div class="dialog-footer">
                      <button
                        type="button"
                        class="btn btn-secondary"
                        onClick={() => setPreviewData(null)}
                      >
                        Cancel (Esc)
                      </button>
                      <button
                        type="button"
                        class="btn btn-primary"
                        disabled={busy()}
                        onClick={() => void handleSubmitChanges()}
                      >
                        {previewMode() === 'confirm' ? 'Confirm & Execute' : 'Submit Transaction'}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </Show>

            {/* Native <dialog> Unsaved-Changes Confirmation */}
            <dialog
              ref={dirtyDialogRef}
              class="dg-dialog"
              aria-labelledby="dg-dirty-title"
              onClose={() => {
                const choice = dirtyDialogRef?.returnValue;
                if (dirtyDialogRef) dirtyDialogRef.returnValue = '';
                const action = pendingDiscardAction;
                pendingDiscardAction = null;
                if (choice === 'discard' && action) {
                  action();
                }
              }}
            >
              <h1 id="dg-dirty-title">Discard unsaved changes?</h1>
              <p class="dg-meta" style={{ margin: 0 }}>
                You have {pendingChangeCount()} uncommitted change(s) on{' '}
                <strong>
                  {det().database}.{det().table}
                </strong>
                . Reloading will discard them.
              </p>
              <form method="dialog" class="dialog-footer">
                <button type="submit" value="cancel" class="btn btn-secondary" autofocus>
                  Cancel
                </button>
                <button type="submit" value="discard" class="btn btn-primary">
                  Discard Changes
                </button>
              </form>
            </dialog>
          </div>
        )}
      </Show>
    </Show>
  );
}
