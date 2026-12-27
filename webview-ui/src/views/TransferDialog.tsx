import { createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import type {
  ConnectionConfig,
  TableTransferProgress,
  TableTransferRequest,
  TransferConflictStrategy,
  TransferMode,
} from '../../../shared/models.js';
import { onRpcNotification, rpcCall } from '../lib/rpc.js';

interface TransferInitState {
  connections: ConnectionConfig[];
  sourceConnectionId: string;
  sourceDatabase: string;
  availableTables: string[];
  preselectedTables: string[];
}

export function TransferDialog() {
  const [loaded, setLoaded] = createSignal(false);
  const [connections, setConnections] = createSignal<ConnectionConfig[]>([]);
  const [srcConnId, setSrcConnId] = createSignal('');
  const [srcDb, setSrcDb] = createSignal('');
  const [availableTables, setAvailableTables] = createSignal<string[]>([]);
  const [selectedTables, setSelectedTables] = createSignal<Set<string>>(new Set());

  const [dstConnId, setDstConnId] = createSignal('');
  const [dstDbs, setDstDbs] = createSignal<string[]>([]);
  const [dstDb, setDstDb] = createSignal('');
  const [renameTarget, setRenameTarget] = createSignal('');

  const [mode, setMode] = createSignal<TransferMode>('structure_and_data');
  const [conflict, setConflict] = createSignal<TransferConflictStrategy>('drop_recreate');
  const [disableFk, setDisableFk] = createSignal(true);
  const [resetAutoInc, setResetAutoInc] = createSignal(false);
  const [batchSize, setBatchSize] = createSignal('1000');

  const [running, setRunning] = createSignal(false);
  const [logs, setLogs] = createSignal<string[]>([]);
  const [status, setStatus] = createSignal<{ ok: boolean; text: string } | null>(null);

  const loadTargetDatabases = async (connectionId: string) => {
    const res = await rpcCall<{ databases: string[] }, { connectionId: string }>(
      'transfer/listDatabases',
      { connectionId }
    );
    setDstDbs(res.databases);
    if (!dstDb() && res.databases.length > 0) {
      setDstDb(res.databases[0]);
    }
  };

  onMount(async () => {
    const init = await rpcCall<TransferInitState>('transfer/getInitialState');
    setConnections(init.connections);
    setSrcConnId(init.sourceConnectionId);
    setSrcDb(init.sourceDatabase);
    setAvailableTables(init.availableTables);
    setSelectedTables(new Set(init.preselectedTables));
    setDstConnId(init.sourceConnectionId);
    setDstDb(init.sourceDatabase);
    await loadTargetDatabases(init.sourceConnectionId);
    setLoaded(true);

    const off = onRpcNotification('transfer/progress', (payload) => {
      const p = payload as TableTransferProgress;
      setLogs((prev) => [...prev.slice(-100), `[${p.tableIndex}/${p.totalTables}] ${p.message}`]);
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !running()) {
        e.preventDefault();
        void rpcCall('transfer/close');
      }
    };
    window.addEventListener('keydown', onKey);
    onCleanup(() => {
      off();
      window.removeEventListener('keydown', onKey);
    });
  });

  const toggleTable = (name: string) => {
    setSelectedTables((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const handleStart = async (e: SubmitEvent) => {
    e.preventDefault();
    const chosen = Array.from(selectedTables());
    if (chosen.length === 0) {
      setStatus({ ok: false, text: 'Select at least one table to copy.' });
      return;
    }
    setRunning(true);
    setStatus(null);
    setLogs([]);
    try {
      const req: TableTransferRequest = {
        sourceConnectionId: srcConnId(),
        sourceDatabase: srcDb(),
        targetConnectionId: dstConnId(),
        targetDatabase: dstDb(),
        tables: chosen.map((t) => ({
          sourceTable: t,
          targetTable:
            chosen.length === 1 && renameTarget().trim() ? renameTarget().trim() : t,
        })),
        mode: mode(),
        conflictStrategy: conflict(),
        disableForeignKeyChecks: disableFk(),
        resetAutoIncrement: resetAutoInc(),
        batchSize: Number.parseInt(batchSize(), 10) || 1000,
      };
      const res = await rpcCall<
        { ok: boolean; totalRowsCopied: number; tablesProcessed: number },
        TableTransferRequest
      >('transfer/start', req);
      setStatus({
        ok: true,
        text: `Copied ${res.tablesProcessed} table(s), ${res.totalRowsCopied.toLocaleString()} total row(s).`,
      });
    } catch (err) {
      setStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunning(false);
    }
  };

  return (
    <Show when={loaded()} fallback={<div class="loading-state">Loading transfer wizard...</div>}>
      <div class="dialog-shell">
        <header class="dialog-header">
          <h1>Copy Tables &amp; Data</h1>
          <p>
            Source: <strong>{srcDb()}</strong> · Streams batched inserts across databases or
            connections (including SSH tunnels).
          </p>
        </header>

        <form onSubmit={handleStart} class="panel-body">
          <div class="form-row" style={{ 'grid-template-columns': '1fr 1fr' }}>
            <div class="field">
              <label for="tr-dst-conn">Target Connection</label>
              <select
                id="tr-dst-conn"
                value={dstConnId()}
                onChange={(e) => {
                  const id = e.currentTarget.value;
                  setDstConnId(id);
                  void loadTargetDatabases(id);
                }}
              >
                <For each={connections()}>
                  {(c) => (
                    <option value={c.id}>
                      {c.name} ({c.environment.toUpperCase()})
                    </option>
                  )}
                </For>
              </select>
            </div>
            <div class="field">
              <label for="tr-dst-db">Target Database</label>
              <select
                id="tr-dst-db"
                value={dstDb()}
                onChange={(e) => setDstDb(e.currentTarget.value)}
              >
                <For each={dstDbs()}>{(db) => <option value={db}>{db}</option>}</For>
              </select>
            </div>
          </div>

          <fieldset class="group-box">
            <legend>Tables ({selectedTables().size} / {availableTables().length})</legend>
            <div style={{ display: 'flex', gap: '8px', 'margin-block-end': '8px' }}>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                onClick={() => setSelectedTables(new Set(availableTables()))}
              >
                Select All
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                onClick={() => setSelectedTables(new Set<string>())}
              >
                Clear
              </button>
            </div>
            <div
              style={{
                display: 'grid',
                'grid-template-columns': 'repeat(auto-fill, minmax(180px, 1fr))',
                gap: '4px 12px',
                'max-height': '180px',
                overflow: 'auto',
              }}
            >
              <For each={availableTables()}>
                {(tbl) => (
                  <label class="inline-check">
                    <input
                      type="checkbox"
                      checked={selectedTables().has(tbl)}
                      onChange={() => toggleTable(tbl)}
                    />
                    {tbl}
                  </label>
                )}
              </For>
            </div>
          </fieldset>

          <Show when={selectedTables().size === 1}>
            <div class="field">
              <label for="tr-rename">Target Table Name (optional rename)</label>
              <input
                type="text"
                id="tr-rename"
                placeholder={Array.from(selectedTables())[0]}
                value={renameTarget()}
                onInput={(e) => setRenameTarget(e.currentTarget.value)}
              />
            </div>
          </Show>

          <div class="form-row" style={{ 'grid-template-columns': '1fr 1fr 120px' }}>
            <div class="field">
              <label for="tr-mode">Mode</label>
              <select
                id="tr-mode"
                value={mode()}
                onChange={(e) => setMode(e.currentTarget.value as TransferMode)}
              >
                <option value="structure_and_data">Structure + Data</option>
                <option value="structure_only">Structure Only</option>
                <option value="data_only">Data Only</option>
              </select>
            </div>
            <div class="field">
              <label for="tr-conflict">If Target Exists</label>
              <select
                id="tr-conflict"
                value={conflict()}
                onChange={(e) => setConflict(e.currentTarget.value as TransferConflictStrategy)}
              >
                <option value="drop_recreate">Drop &amp; Recreate</option>
                <option value="truncate">Truncate &amp; Insert</option>
                <option value="append">Append (INSERT IGNORE)</option>
                <option value="fail">Fail</option>
              </select>
            </div>
            <div class="field">
              <label for="tr-batch">Batch Size</label>
              <input
                type="text"
                id="tr-batch"
                inputmode="numeric"
                value={batchSize()}
                onInput={(e) => setBatchSize(e.currentTarget.value)}
              />
            </div>
          </div>

          <div class="radio-group">
            <label class="inline-check">
              <input
                type="checkbox"
                checked={disableFk()}
                onChange={(e) => setDisableFk(e.currentTarget.checked)}
              />
              Disable Foreign Key checks during copy
            </label>
            <label class="inline-check">
              <input
                type="checkbox"
                checked={resetAutoInc()}
                onChange={(e) => setResetAutoInc(e.currentTarget.checked)}
              />
              Reset AUTO_INCREMENT
            </label>
          </div>

          <Show when={logs().length > 0}>
            <pre class="dg-code-preview">{logs().join('\n')}</pre>
          </Show>

          <Show when={status()}>
            {(s) => (
              <div class={`status-banner ${s().ok ? 'ok' : 'err'}`} role="status">
                {s().text}
              </div>
            )}
          </Show>

          <footer class="dialog-footer">
            <Show when={running()}>
              <button
                type="button"
                class="btn btn-secondary"
                onClick={() => void rpcCall('transfer/cancel')}
              >
                Cancel Transfer
              </button>
            </Show>
            <div class="dg-toolbar-spacer" />
            <button type="submit" class="btn btn-primary" disabled={running()}>
              {running() ? 'Copying...' : 'Start Copy'}
            </button>
          </footer>
        </form>
      </div>
    </Show>
  );
}
