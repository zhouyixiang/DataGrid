import { createMemo, createSignal, ErrorBoundary, For, onCleanup, onMount, Show } from 'solid-js';
import type {
  CellValue,
  ExportOptions,
  ExportScope,
  QueryColumn,
  QueryExecutionLogEntry,
  ResultTabData,
} from '../../../shared/models.js';
import type { ResultsStatePayload } from '../../../shared/protocol.js';
import { DataGrid } from '../components/DataGrid.js';
import { onRpcNotification, rpcCall } from '../lib/rpc.js';

const LOG_TAB_ID = '__log__';

export function ResultsPanel() {
  const [tabs, setTabs] = createSignal<ResultTabData[]>([]);
  const [activeTabId, setActiveTabId] = createSignal<string>(LOG_TAB_ID);
  const [logs, setLogs] = createSignal<QueryExecutionLogEntry[]>([]);
  const [popoutTabId, setPopoutTabId] = createSignal<string | undefined>(undefined);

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
    const initial = await rpcCall<ResultsStatePayload>('results/getState');
    if (initial.popoutTabId) {
      setPopoutTabId(initial.popoutTabId);
    }
    applyState(initial);

    const off = onRpcNotification('results/stateChanged', (payload) => {
      applyState(payload as ResultsStatePayload);
    });
    onCleanup(off);
  });

  const activeTab = createMemo(() => tabs().find((t) => t.id === activeTabId()));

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
                  <ErrorBoundary
                    fallback={(err) => (
                      <div class="dg-error-box">Grid render error: {String(err)}</div>
                    )}
                  >
                    <DataGrid
                      columns={tab().result!.columns}
                      rows={tab().result!.rows}
                      defaultTableName={tab().result!.columns[0]?.table ?? 'results'}
                      onCopyFormatted={handleCopy}
                      onCopyText={handleCopyText}
                      onExport={(cols, rows, scope, opts) =>
                        handleExport(tab().id, cols, rows, scope, opts)
                      }
                      extraToolbar={() => (
                        <span class="dg-meta">
                          {tab().connectionName}
                          {tab().database ? ` / ${tab().database}` : ''} ·{' '}
                          {tab().result!.durationMs} ms
                          <Show when={tab().appliedLimit !== undefined}>
                            {' · '}
                            <span class={tab().hasMoreRows ? 'dg-status-cancelled' : ''}>
                              {tab().hasMoreRows
                                ? `Limited to ${tab().appliedLimit} rows (more available)`
                                : `Limit: ${tab().appliedLimit}`}
                            </span>
                          </Show>
                        </span>
                      )}
                    />
                  </ErrorBoundary>
                </Show>
              </Show>
            </Show>
          )}
        </Show>
      </Show>
    </div>
  );
}
