import { createMemo, createSignal, ErrorBoundary, For, onCleanup, onMount, Show } from 'solid-js';
import type {
  CellValue,
  ChangesetPreview,
  ExportOptions,
  ExportScope,
  ForeignKeyInfo,
  GridChangeset,
  QueryColumn,
  QueryExecutionLogEntry,
  ResultTabData,
  RowKey,
} from '../../../shared/models.js';
import type { ResultsStatePayload } from '../../../shared/protocol.js';
import { DataGrid } from '../components/DataGrid.js';
import { ExplainPlanView } from '../components/ExplainPlanView.js';
import { onRpcNotification, rpcCall } from '../lib/rpc.js';

const LOG_TAB_ID = '__log__';

interface InsertedRowState {
  tempId: string;
  values: CellValue[];
}

interface TabEditState {
  editedCells: Map<number, Record<number, CellValue>>;
  deletedRows: Set<number>;
  insertedRows: InsertedRowState[];
}

const emptyEditState = (): TabEditState => ({
  editedCells: new Map(),
  deletedRows: new Set(),
  insertedRows: [],
});

export function ResultsPanel() {
  const [tabs, setTabs] = createSignal<ResultTabData[]>([]);
  const [activeTabId, setActiveTabId] = createSignal<string>(LOG_TAB_ID);
  const [logs, setLogs] = createSignal<QueryExecutionLogEntry[]>([]);
  const [popoutTabId, setPopoutTabId] = createSignal<string | undefined>(undefined);

  // Per-tab inline editing state
  const [editsByTab, setEditsByTab] = createSignal<Record<string, TabEditState>>({});
  const [activeCellsByTab, setActiveCellsByTab] = createSignal<
    Record<string, { row: number; col: number } | undefined>
  >({});
  const [previewData, setPreviewData] = createSignal<{
    tabId: string;
    preview: ChangesetPreview;
    mode: 'preview' | 'confirm';
  } | null>(null);
  const [editFeedback, setEditFeedback] = createSignal<{ ok: boolean; text: string } | null>(null);
  const [submitting, setSubmitting] = createSignal(false);

  let dirtyDialogRef: HTMLDialogElement | undefined;
  let pendingDiscardAction: (() => void) | null = null;
  let tempCounter = 1;

  const getEditState = (tabId: string): TabEditState =>
    editsByTab()[tabId] ?? emptyEditState();

  const getPendingCount = (tabId: string): number => {
    const st = editsByTab()[tabId];
    if (!st) return 0;
    let count = st.deletedRows.size + st.insertedRows.length;
    for (const rowEdits of st.editedCells.values()) {
      count += Object.keys(rowEdits).length;
    }
    return count;
  };

  const clearTabEdits = (tabId: string) => {
    setEditsByTab((prev) => {
      const copy = { ...prev };
      delete copy[tabId];
      return copy;
    });
    setPreviewData(null);
  };

  const confirmIfDirty = (tabId: string, action: () => void) => {
    if (getPendingCount(tabId) === 0) {
      action();
      return;
    }
    pendingDiscardAction = () => {
      clearTabEdits(tabId);
      action();
    };
    dirtyDialogRef?.showModal();
  };

  const applyState = (state: ResultsStatePayload) => {
    setTabs(state.tabs);
    setLogs(state.logs);
    if (popoutTabId()) {
      setActiveTabId(popoutTabId()!);
      return;
    }
    if (state.activeTabId) {
      setActiveTabId(state.activeTabId);
    } else if (state.tabs.length > 0 && activeTabId() !== LOG_TAB_ID) {
      setActiveTabId(state.tabs[state.tabs.length - 1].id);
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
    const initial = await rpcCall<ResultsStatePayload>('results/getState');
    if (initial.popoutTabId) {
      setPopoutTabId(initial.popoutTabId);
    }
    applyState(initial);

    const off = onRpcNotification('results/stateChanged', (payload) => {
      applyState(payload as ResultsStatePayload);
    });
    onCleanup(() => {
      window.removeEventListener('keydown', onKey);
      off();
    });
  });

  const activeTab = createMemo(() => tabs().find((t) => t.id === activeTabId()));

  const getDisplayRows = (tab: ResultTabData): CellValue[][] => {
    const orig = tab.result?.rows ?? [];
    const st = getEditState(tab.id);
    const base = orig.map((row, rIdx) => {
      const rowEdits = st.editedCells.get(rIdx);
      if (!rowEdits) return row;
      return row.map((cell, cIdx) => (cIdx in rowEdits ? rowEdits[cIdx] : cell));
    });
    return [...base, ...st.insertedRows.map((ins) => ins.values)];
  };

  const handleCellChange = (tab: ResultTabData, rowIndex: number, colIndex: number, value: CellValue) => {
    const baseCount = tab.result?.rows.length ?? 0;
    setEditsByTab((prev) => {
      const st = prev[tab.id] ?? emptyEditState();
      if (rowIndex >= baseCount) {
        const insIdx = rowIndex - baseCount;
        return {
          ...prev,
          [tab.id]: {
            ...st,
            insertedRows: st.insertedRows.map((ins, i) =>
              i === insIdx
                ? { ...ins, values: ins.values.map((v, c) => (c === colIndex ? value : v)) }
                : ins
            ),
          },
        };
      }
      const nextMap = new Map(st.editedCells);
      const rowEdits = { ...(nextMap.get(rowIndex) ?? {}), [colIndex]: value };
      nextMap.set(rowIndex, rowEdits);
      return { ...prev, [tab.id]: { ...st, editedCells: nextMap } };
    });
  };

  const handleRevertCell = (tabId: string, rowIndex: number, colIndex: number) => {
    setEditsByTab((prev) => {
      const st = prev[tabId];
      if (!st) return prev;
      const rowEdits = st.editedCells.get(rowIndex);
      if (!rowEdits || !(colIndex in rowEdits)) return prev;
      const nextMap = new Map(st.editedCells);
      const copy = { ...rowEdits };
      delete copy[colIndex];
      if (Object.keys(copy).length === 0) nextMap.delete(rowIndex);
      else nextMap.set(rowIndex, copy);
      return { ...prev, [tabId]: { ...st, editedCells: nextMap } };
    });
  };

  const addRow = (tab: ResultTabData) => {
    const cols = tab.result?.columns ?? [];
    setEditsByTab((prev) => {
      const st = prev[tab.id] ?? emptyEditState();
      return {
        ...prev,
        [tab.id]: {
          ...st,
          insertedRows: [
            ...st.insertedRows,
            { tempId: `ins-${tempCounter++}`, values: cols.map(() => ({ kind: 'null' as const })) },
          ],
        },
      };
    });
  };

  const deleteSelectedRow = (tab: ResultTabData) => {
    const act = activeCellsByTab()[tab.id];
    if (!act) return;
    const baseCount = tab.result?.rows.length ?? 0;
    setEditsByTab((prev) => {
      const st = prev[tab.id] ?? emptyEditState();
      if (act.row >= baseCount) {
        const insIdx = act.row - baseCount;
        return {
          ...prev,
          [tab.id]: { ...st, insertedRows: st.insertedRows.filter((_, i) => i !== insIdx) },
        };
      }
      const nextDel = new Set(st.deletedRows);
      if (nextDel.has(act.row)) nextDel.delete(act.row);
      else nextDel.add(act.row);
      return { ...prev, [tab.id]: { ...st, deletedRows: nextDel } };
    });
  };

  const buildChangeset = (tab: ResultTabData): GridChangeset => {
    const meta = tab.editableTable!;
    const cols = tab.result?.columns ?? [];
    const orig = tab.result?.rows ?? [];
    const st = getEditState(tab.id);

    const buildKey = (rowIndex: number): RowKey => {
      const row = orig[rowIndex] ?? [];
      const key: RowKey = {};
      for (let i = 0; i < cols.length; i++) {
        key[cols[i].name] = row[i] ?? { kind: 'null' };
      }
      return key;
    };

    const updates = Array.from(st.editedCells.entries())
      .filter(([rIdx]) => !st.deletedRows.has(rIdx))
      .map(([rowIndex, colMap]) => {
        const changes: Record<string, CellValue> = {};
        for (const [cIdxStr, val] of Object.entries(colMap)) {
          const name = cols[Number(cIdxStr)]?.name;
          if (name) changes[name] = val;
        }
        return { rowIndex, key: buildKey(rowIndex), changes };
      });

    const deletes = Array.from(st.deletedRows).map((rowIndex) => ({
      rowIndex,
      key: buildKey(rowIndex),
    }));

    const inserts = st.insertedRows.map((ins) => {
      const values: Record<string, CellValue> = {};
      for (let i = 0; i < cols.length; i++) {
        values[cols[i].name] = ins.values[i] ?? { kind: 'null' };
      }
      return { tempId: ins.tempId, values };
    });

    return { database: meta.database, table: meta.table, updates, inserts, deletes };
  };

  const handlePreviewDml = async (tab: ResultTabData, mode: 'preview' | 'confirm') => {
    setEditFeedback(null);
    try {
      const preview = await rpcCall<ChangesetPreview, { tabId: string; changeset: GridChangeset }>(
        'results/previewChanges',
        { tabId: tab.id, changeset: buildChangeset(tab) }
      );
      setPreviewData({ tabId: tab.id, preview, mode });
    } catch (err) {
      setEditFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSubmitChanges = async (tab: ResultTabData) => {
    setSubmitting(true);
    setEditFeedback(null);
    try {
      const res = await rpcCall<
        { ok: boolean; executedStatements: number; affectedRows: number },
        { tabId: string; changeset: GridChangeset }
      >('results/submitChanges', { tabId: tab.id, changeset: buildChangeset(tab) });
      clearTabEdits(tab.id);
      setEditFeedback({
        ok: true,
        text: `Committed ${res.executedStatements} statement(s) (${res.affectedRows} row(s) affected).`,
      });
    } catch (err) {
      setEditFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopy = async (
    columns: QueryColumn[],
    rows: CellValue[][],
    options: ExportOptions
  ) => {
    await rpcCall('results/copyFormatted', { columns, rows, options });
  };

  const handleCopyText = async (text: string) => {
    await rpcCall('results/copyText', { text });
  };

  const handleLoadPage = (
    tabId: string,
    pageIndex: number,
    pageSize?: number,
    sortColumn?: string | null,
    sortDirection?: 'asc' | 'desc' | null
  ) => {
    confirmIfDirty(tabId, () => {
      void rpcCall('results/loadPage', {
        tabId,
        pageIndex,
        pageSize,
        sortColumn,
        sortDirection,
      });
    });
  };

  const handleCountRows = (tabId: string) => {
    void rpcCall('results/countRows', { tabId }).catch((err) => {
      setEditFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
    });
  };

  const handleNavigateFk = (tab: ResultTabData, fk: ForeignKeyInfo, value: CellValue) => {
    void rpcCall('results/openForeignKeyRow', {
      connectionId: tab.connectionId,
      database: fk.referencedDatabase,
      table: fk.referencedTable,
      column: fk.referencedColumn,
      value,
    });
  };

  const handleExport = async (
    tabId: string,
    columns: QueryColumn[],
    rows: CellValue[][],
    scope: ExportScope,
    options: ExportOptions
  ) => {
    await rpcCall('results/exportToFile', { tabId, columns, rows, scope, options });
  };

  return (
    <div class="dg-root">
      <div class="dg-tabbar" role="tablist" aria-label="Query results tabs">
        <For each={tabs()}>
          {(tab) => (
            <div class={`dg-tab-item ${activeTabId() === tab.id ? 'active' : ''}`}>
              <button
                type="button"
                role="tab"
                class="dg-tab"
                aria-selected={activeTabId() === tab.id}
                onClick={() => {
                  setActiveTabId(tab.id);
                  if (!popoutTabId()) {
                    void rpcCall('results/setActiveTab', { tabId: tab.id });
                  }
                }}
              >
                <span>
                  {tab.isRunning ? '⟳ ' : tab.pinned ? '📌 ' : ''}
                  {tab.title}
                </span>
              </button>
              <Show when={!popoutTabId()}>
                <button
                  type="button"
                  class="dg-tab-action"
                  aria-label={tab.pinned ? `Unpin ${tab.title}` : `Pin ${tab.title}`}
                  title={tab.pinned ? 'Unpin tab' : 'Pin tab'}
                  onClick={() => void rpcCall('results/togglePin', { tabId: tab.id })}
                >
                  {tab.pinned ? '●' : '○'}
                </button>
                <button
                  type="button"
                  class="dg-tab-action"
                  aria-label={`Pop out ${tab.title}`}
                  title="Pop out to editor tab"
                  onClick={() => void rpcCall('results/popOutTab', { tabId: tab.id })}
                >
                  ↗
                </button>
                <button
                  type="button"
                  class="dg-tab-action"
                  aria-label={`Close ${tab.title}`}
                  title="Close tab"
                  onClick={() => void rpcCall('results/closeTab', { tabId: tab.id })}
                >
                  ×
                </button>
              </Show>
            </div>
          )}
        </For>

        <Show when={!popoutTabId()}>
          <button
            type="button"
            role="tab"
            class="dg-tab"
            aria-selected={activeTabId() === LOG_TAB_ID}
            onClick={() => setActiveTabId(LOG_TAB_ID)}
          >
            SQL Log ({logs().length})
          </button>
        </Show>
      </div>

      <Show
        when={activeTabId() !== LOG_TAB_ID}
        fallback={
          <div style={{ flex: 1, display: 'flex', 'flex-direction': 'column', 'min-height': 0 }}>
            <div class="dg-toolbar">
              <span class="dg-meta">Executed statements (latest first)</span>
              <div class="dg-toolbar-spacer" />
              <button
                type="button"
                class="dg-tool-btn"
                onClick={() => void rpcCall('results/clearLogs')}
              >
                Clear Log
              </button>
            </div>
            <Show
              when={logs().length > 0}
              fallback={<div class="dg-empty">Run a query with Ctrl+Enter (Cmd+Enter) to see results here.</div>}
            >
              <div style={{ flex: 1, overflow: 'auto' }}>
                <table class="dg-log-table">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Status</th>
                      <th>Connection</th>
                      <th>Duration</th>
                      <th>Rows</th>
                      <th>SQL</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={logs()}>
                      {(entry) => (
                        <tr>
                          <td>{new Date(entry.startedAt).toLocaleTimeString()}</td>
                          <td
                            class={
                              entry.status === 'ok'
                                ? 'dg-status-ok'
                                : entry.status === 'cancelled'
                                  ? 'dg-status-cancelled'
                                  : 'dg-status-err'
                            }
                          >
                            {entry.status.toUpperCase()}
                          </td>
                          <td>
                            {entry.connectionName}
                            {entry.database ? ` / ${entry.database}` : ''}
                          </td>
                          <td>{entry.durationMs} ms</td>
                          <td>
                            {entry.rowCount !== undefined
                              ? `${entry.rowCount} rows`
                              : entry.affectedRows !== undefined
                                ? `${entry.affectedRows} affected`
                                : '-'}
                          </td>
                          <td>
                            <div>{entry.sql}</div>
                            <Show when={entry.error}>
                              <div class="dg-status-err">{entry.error}</div>
                            </Show>
                          </td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </Show>
          </div>
        }
      >
        <Show
          when={activeTab()}
          fallback={<div class="dg-empty">No result tab selected.</div>}
        >
          {(tab) => (
            <Show
              when={!tab().isRunning}
              fallback={
                <div class="dg-empty">
                  <div>Executing query on {tab().connectionName}...</div>
                  <button
                    type="button"
                    class="dg-tool-btn danger"
                    onClick={() => void rpcCall('results/cancelQuery', { tabId: tab().id })}
                  >
                    Cancel Query (KILL QUERY)
                  </button>
                </div>
              }
            >
              <Show
                when={!tab().error}
                fallback={<div class="dg-error-box">{tab().error}</div>}
              >
                <Show
                  when={!tab().explainPlan}
                  fallback={
                    <ExplainPlanView
                      plan={tab().explainPlan!}
                      durationMs={tab().result?.durationMs}
                      onCopyText={handleCopyText}
                    />
                  }
                >
                  <Show
                    when={(tab().result?.columns.length ?? 0) > 0}
                    fallback={
                      <div class="dg-empty">
                        <div class="dg-status-ok">
                          Statement executed in {tab().result?.durationMs ?? 0} ms.
                        </div>
                        <div>
                          Affected rows: {tab().result?.affectedRows ?? 0}
                          {tab().result?.insertId ? ` · Insert ID: ${tab().result?.insertId}` : ''}
                        </div>
                        <Show when={tab().result?.message}>
                          <div class="dg-meta">{tab().result?.message}</div>
                        </Show>
                      </div>
                    }
                  >
                    <Show when={editFeedback()}>
                      {(fb) => (
                        <div
                          class={`dg-toolbar ${fb().ok ? 'dg-status-ok' : 'dg-status-err'}`}
                          role="status"
                        >
                          <span>{fb().text}</span>
                          <div class="dg-toolbar-spacer" />
                          <button
                            type="button"
                            class="dg-tool-btn"
                            onClick={() => setEditFeedback(null)}
                          >
                            Dismiss
                          </button>
                        </div>
                      )}
                    </Show>
                    <ErrorBoundary
                      fallback={(err) => (
                        <div class="dg-error-box">Grid render error: {String(err)}</div>
                      )}
                    >
                      <DataGrid
                        columns={tab().result!.columns}
                        columnDetails={tab().editableTable?.details.columns}
                        foreignKeys={tab().editableTable?.details.foreignKeys}
                        rows={getDisplayRows(tab())}
                        rowOffset={
                          tab().paginated ? (tab().pageIndex ?? 0) * (tab().pageSize ?? 500) : 0
                        }
                        pageKey={`${tab().id}:${tab().pageIndex ?? 0}:${tab().pageSize ?? 0}:${tab().sortColumn ?? ''}:${tab().sortDirection ?? ''}`}
                        defaultTableName={
                          tab().editableTable
                            ? `${tab().editableTable!.database}.${tab().editableTable!.table}`
                            : tab().result!.columns[0]?.table ?? 'results'
                        }
                        editable={Boolean(tab().editableTable?.canEdit)}
                        isRowInserted={(r) => r >= (tab().result?.rows.length ?? 0)}
                        isRowDeleted={(r) => getEditState(tab().id).deletedRows.has(r)}
                        isCellEdited={(r, c) => {
                          const rowEdits = getEditState(tab().id).editedCells.get(r);
                          return Boolean(rowEdits && c in rowEdits);
                        }}
                        onCellChange={(r, c, v) => handleCellChange(tab(), r, c, v)}
                        onRevertCell={(r, c) => handleRevertCell(tab().id, r, c)}
                        onActiveCellChange={(row, col) =>
                          setActiveCellsByTab((prev) => ({ ...prev, [tab().id]: { row, col } }))
                        }
                        onNavigateForeignKey={(fk, val) => handleNavigateFk(tab(), fk, val)}
                        serverSortColumn={tab().sortColumn}
                        serverSortDirection={tab().sortDirection}
                        onServerSort={
                          tab().paginated
                            ? (col, dir) =>
                                handleLoadPage(tab().id, 0, tab().pageSize, col, dir)
                            : undefined
                        }
                        onCopyFormatted={handleCopy}
                        onCopyText={handleCopyText}
                        onExport={(cols, rows, scope, opts) =>
                          handleExport(tab().id, cols, rows, scope, opts)
                        }
                        extraToolbar={() => (
                          <>
                            <Show when={tab().editableTable?.canEdit}>
                              <div class="dg-toolbar-group">
                                <button
                                  type="button"
                                  class="dg-tool-btn"
                                  onClick={() => addRow(tab())}
                                >
                                  + Add
                                </button>
                                <button
                                  type="button"
                                  class="dg-tool-btn"
                                  disabled={!activeCellsByTab()[tab().id]}
                                  onClick={() => deleteSelectedRow(tab())}
                                >
                                  - Delete
                                </button>
                                <button
                                  type="button"
                                  class="dg-tool-btn"
                                  disabled={!activeCellsByTab()[tab().id]}
                                  onClick={() => {
                                    const act = activeCellsByTab()[tab().id];
                                    if (act) handleCellChange(tab(), act.row, act.col, { kind: 'null' });
                                  }}
                                >
                                  NULL
                                </button>
                                <Show when={getPendingCount(tab().id) > 0}>
                                  <button
                                    type="button"
                                    class="dg-tool-btn"
                                    onClick={() => void handlePreviewDml(tab(), 'preview')}
                                  >
                                    Preview DML
                                  </button>
                                  <button
                                    type="button"
                                    class="dg-tool-btn primary"
                                    disabled={submitting()}
                                    onClick={() => void handlePreviewDml(tab(), 'confirm')}
                                  >
                                    Submit ({getPendingCount(tab().id)})
                                  </button>
                                  <button
                                    type="button"
                                    class="dg-tool-btn"
                                    onClick={() => clearTabEdits(tab().id)}
                                  >
                                    Revert
                                  </button>
                                </Show>
                              </div>
                            </Show>

                            <Show when={tab().paginated}>
                              <div class="dg-toolbar-group">
                                <button
                                  type="button"
                                  class="dg-tool-btn"
                                  title="First page"
                                  aria-label="First page"
                                  disabled={Boolean(tab().isPaging) || (tab().pageIndex ?? 0) === 0}
                                  onClick={() => handleLoadPage(tab().id, 0, tab().pageSize)}
                                >
                                  «
                                </button>
                                <button
                                  type="button"
                                  class="dg-tool-btn"
                                  title="Previous page"
                                  aria-label="Previous page"
                                  disabled={Boolean(tab().isPaging) || (tab().pageIndex ?? 0) === 0}
                                  onClick={() =>
                                    handleLoadPage(
                                      tab().id,
                                      Math.max(0, (tab().pageIndex ?? 0) - 1),
                                      tab().pageSize
                                    )
                                  }
                                >
                                  ‹
                                </button>
                                <span class="dg-meta">
                                  Page {(tab().pageIndex ?? 0) + 1}
                                  {tab().totalRowCount !== undefined && (tab().pageSize ?? 0) > 0
                                    ? ` / ${Math.max(1, Math.ceil(tab().totalRowCount! / tab().pageSize!))}`
                                    : ''}
                                </span>
                                <button
                                  type="button"
                                  class="dg-tool-btn"
                                  title="Next page"
                                  aria-label="Next page"
                                  disabled={Boolean(tab().isPaging) || !tab().hasMoreRows}
                                  onClick={() =>
                                    handleLoadPage(
                                      tab().id,
                                      (tab().pageIndex ?? 0) + 1,
                                      tab().pageSize
                                    )
                                  }
                                >
                                  ›
                                </button>
                                <select
                                  aria-label="Rows per page"
                                  disabled={Boolean(tab().isPaging)}
                                  value={String(tab().pageSize ?? 500)}
                                  onChange={(e) => {
                                    const next = Number.parseInt(e.currentTarget.value, 10) || 500;
                                    handleLoadPage(tab().id, 0, next);
                                  }}
                                >
                                  <option value="100">100</option>
                                  <option value="500">500</option>
                                  <option value="1000">1000</option>
                                  <option value="5000">5000</option>
                                </select>
                                <button
                                  type="button"
                                  class="dg-tool-btn"
                                  disabled={Boolean(tab().isPaging)}
                                  onClick={() =>
                                    handleLoadPage(tab().id, tab().pageIndex ?? 0, tab().pageSize)
                                  }
                                >
                                  Refresh
                                </button>
                                <button
                                  type="button"
                                  class="dg-tool-btn"
                                  disabled={Boolean(tab().isCounting)}
                                  onClick={() => handleCountRows(tab().id)}
                                  title="Run SELECT COUNT(*) to compute total rows"
                                >
                                  {tab().isCounting
                                    ? 'Counting...'
                                    : tab().totalRowCount !== undefined
                                      ? `Total: ${tab().totalRowCount!.toLocaleString()}`
                                      : 'Count rows'}
                                </button>
                                <Show when={tab().isPaging}>
                                  <span class="dg-meta">Loading...</span>
                                  <button
                                    type="button"
                                    class="dg-tool-btn danger"
                                    onClick={() =>
                                      void rpcCall('results/cancelQuery', { tabId: tab().id })
                                    }
                                  >
                                    Cancel
                                  </button>
                                </Show>
                              </div>
                            </Show>
                            <span class="dg-meta">
                              {tab().connectionName}
                              {tab().database ? ` / ${tab().database}` : ''} ·{' '}
                              {tab().result!.durationMs} ms
                              <Show when={tab().paginated && tab().hasMoreRows && tab().totalRowCount === undefined}>
                                {' · '}
                                <span class="dg-status-cancelled">More rows available</span>
                              </Show>
                            </span>
                          </>
                        )}
                      />
                    </ErrorBoundary>
                  </Show>
                </Show>
              </Show>
            </Show>
          )}
        </Show>
      </Show>

      {/* DML Preview / Confirm Modal for Inline Results Editing */}
      <Show when={previewData()}>
        {(pd) => (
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
                {pd().mode === 'confirm'
                  ? `Confirm Submit Changes (${pd().preview.statements.length} statement(s))`
                  : `Preview SQL Changes (${pd().preview.statements.length} statement(s))`}
              </h2>
              <Show when={pd().preview.warnings.length > 0}>
                <div class="dg-error-box" style={{ margin: 0 }}>
                  {pd().preview.warnings.join('\n')}
                </div>
              </Show>
              <pre class="dg-code-preview">
                {pd()
                  .preview.statements.map((s) => s.previewSql)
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
                  disabled={submitting()}
                  onClick={() => {
                    const tab = tabs().find((t) => t.id === pd().tabId);
                    if (tab) void handleSubmitChanges(tab);
                  }}
                >
                  {pd().mode === 'confirm' ? 'Confirm & Execute' : 'Submit Transaction'}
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
        aria-labelledby="res-dirty-title"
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
        <h1 id="res-dirty-title">Discard unsaved changes?</h1>
        <p class="dg-meta" style={{ margin: 0 }}>
          Reloading or changing sort order will discard your uncommitted inline edits.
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
  );
}
