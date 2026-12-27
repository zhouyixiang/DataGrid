import { createEffect, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import type {
  MysqldumpOptions,
  MysqlImportOptions,
  TransferMode,
} from '../../../shared/models.js';
import { onRpcNotification, rpcCall } from '../lib/rpc.js';

interface DumpInitState {
  mode: 'export' | 'import';
  connectionName: string;
  sshEnabled: boolean;
  database: string;
  binaryPath: string | null;
  availableTables: string[];
  preselectedTables: string[];
}

export function DumpDialog() {
  const [loaded, setLoaded] = createSignal(false);
  const [mode, setMode] = createSignal<'export' | 'import'>('export');
  const [connectionName, setConnectionName] = createSignal('');
  const [sshEnabled, setSshEnabled] = createSignal(false);
  const [database, setDatabase] = createSignal('');
  const [binaryPath, setBinaryPath] = createSignal<string | null>(null);
  const [availableTables, setAvailableTables] = createSignal<string[]>([]);
  const [selectedTables, setSelectedTables] = createSignal<Set<string>>(new Set());

  // Export options
  const [expMode, setExpMode] = createSignal<TransferMode>('structure_and_data');
  const [singleTx, setSingleTx] = createSignal(true);
  const [routines, setRoutines] = createSignal(true);
  const [triggers, setTriggers] = createSignal(true);
  const [events, setEvents] = createSignal(false);
  const [addDrop, setAddDrop] = createSignal(true);
  const [hexBlob, setHexBlob] = createSignal(true);
  const [disableGtid, setDisableGtid] = createSignal(true);
  const [gzip, setGzip] = createSignal(false);
  const [extraArgs, setExtraArgs] = createSignal('');
  const [outputPath, setOutputPath] = createSignal('');

  // Import options
  const [inputPath, setInputPath] = createSignal('');
  const [force, setForce] = createSignal(false);
  const [charset, setCharset] = createSignal('utf8mb4');

  // Execution state
  const [preview, setPreview] = createSignal('');
  const [running, setRunning] = createSignal(false);
  const [progress, setProgress] = createSignal<{ bytesRead: number; totalBytes: number } | null>(
    null
  );
  const [logs, setLogs] = createSignal<string[]>([]);
  const [status, setStatus] = createSignal<{ ok: boolean; text: string } | null>(null);

  const buildExportOpts = (): MysqldumpOptions => ({
    database: database(),
    tables: Array.from(selectedTables()),
    mode: expMode(),
    singleTransaction: singleTx(),
    routines: routines(),
    triggers: triggers(),
    events: events(),
    addDropTable: addDrop(),
    hexBlob: hexBlob(),
    disableGtidPurged: disableGtid(),
    gzip: gzip(),
    extraArgs: extraArgs(),
  });

  const buildImportOpts = (): MysqlImportOptions => ({
    database: database(),
    force: force(),
    charset: charset(),
    extraArgs: extraArgs(),
  });

  onMount(async () => {
    const init = await rpcCall<DumpInitState>('dump/getInitialState');
    setMode(init.mode);
    setConnectionName(init.connectionName);
    setSshEnabled(init.sshEnabled);
    setDatabase(init.database);
    setBinaryPath(init.binaryPath);
    setAvailableTables(init.availableTables);
    setSelectedTables(new Set(init.preselectedTables));
    setLoaded(true);

    const offLog = onRpcNotification('dump/log', (line) => {
      setLogs((prev) => [...prev.slice(-100), String(line)]);
    });
    const offProg = onRpcNotification('dump/progress', (payload) => {
      setProgress(payload as { bytesRead: number; totalBytes: number });
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !running()) {
        e.preventDefault();
        void rpcCall('dump/close');
      }
    };
    window.addEventListener('keydown', onKey);
    onCleanup(() => {
      offLog();
      offProg();
      window.removeEventListener('keydown', onKey);
    });
  });

  createEffect(() => {
    if (!loaded()) return;
    if (mode() === 'export') {
      const exportOptions = buildExportOpts();
      void rpcCall<{ preview: string }, { exportOptions: MysqldumpOptions }>(
        'dump/previewExport',
        { exportOptions }
      ).then((r) => setPreview(r.preview));
    } else {
      const importOptions = buildImportOpts();
      void rpcCall<{ preview: string }, { importOptions: MysqlImportOptions }>(
        'dump/previewImport',
        { importOptions }
      ).then((r) => setPreview(r.preview));
    }
  });

  const toggleTable = (name: string) => {
    setSelectedTables((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const handleRun = async (e: SubmitEvent) => {
    e.preventDefault();
    setLogs([]);
    setStatus(null);
    setProgress(null);

    if (mode() === 'export') {
      let target = outputPath().trim();
      if (!target) {
        const picked = await rpcCall<{ path: string | null }, { gzip: boolean }>(
          'dump/pickExportFile',
          { gzip: gzip() }
        );
        if (!picked.path) return;
        target = picked.path;
        setOutputPath(target);
      }
      setRunning(true);
      try {
        await rpcCall<unknown, { exportOptions: MysqldumpOptions; outputPath: string }>(
          'dump/runExport',
          { exportOptions: buildExportOpts(), outputPath: target }
        );
        setStatus({ ok: true, text: `Export finished: ${target}` });
      } catch (err) {
        setStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
      } finally {
        setRunning(false);
      }
    } else {
      let src = inputPath().trim();
      if (!src) {
        const picked = await rpcCall<{ path: string | null }>('dump/pickImportFile');
        if (!picked.path) return;
        src = picked.path;
        setInputPath(src);
      }
      setRunning(true);
      try {
        await rpcCall<unknown, { importOptions: MysqlImportOptions; inputPath: string }>(
          'dump/runImport',
          { importOptions: buildImportOpts(), inputPath: src }
        );
        setStatus({ ok: true, text: `Import finished into ${database()}.` });
      } catch (err) {
        setStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
      } finally {
        setRunning(false);
      }
    }
  };

  const progressPct = () => {
    const p = progress();
    if (!p || p.totalBytes === 0) return 0;
    return Math.min(100, Math.round((p.bytesRead / p.totalBytes) * 100));
  };

  return (
    <Show when={loaded()} fallback={<div class="loading-state">Preparing native tool...</div>}>
      <div class="dialog-shell">
        <header class="dialog-header">
          <h1>
            {mode() === 'export' ? 'Export with mysqldump' : 'Import with mysql'} — {database()}
          </h1>
          <p>
            Connection: <strong>{connectionName()}</strong>
            {sshEnabled() ? ' (routed automatically through SSH tunnel)' : ''} · Password is
            passed securely via <code>MYSQL_PWD</code>.
          </p>
        </header>

        <Show when={!binaryPath()}>
          <div class="status-banner err" style={{ 'margin-block-end': '12px' }}>
            Binary not detected on PATH. Configure{' '}
            <code>
              {mode() === 'export'
                ? 'datagrid.mysql.mysqldumpPath'
                : 'datagrid.mysql.mysqlClientPath'}
            </code>{' '}
            in VS Code Settings.
          </div>
        </Show>

        <form onSubmit={handleRun} class="panel-body">
          <Show when={mode() === 'export'}>
            <div class="field">
              <label for="dump-file">Output File</label>
              <div class="input-group">
                <input
                  type="text"
                  id="dump-file"
                  placeholder={gzip() ? `${database()}.sql.gz` : `${database()}.sql`}
                  value={outputPath()}
                  onInput={(e) => setOutputPath(e.currentTarget.value)}
                />
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  onClick={async () => {
                    const r = await rpcCall<{ path: string | null }, { gzip: boolean }>(
                      'dump/pickExportFile',
                      { gzip: gzip() }
                    );
                    if (r.path) setOutputPath(r.path);
                  }}
                >
                  Browse...
                </button>
              </div>
            </div>

            <div class="field">
              <label for="dump-mode">Export Mode</label>
              <select
                id="dump-mode"
                value={expMode()}
                onChange={(e) => setExpMode(e.currentTarget.value as TransferMode)}
              >
                <option value="structure_and_data">Structure + Data</option>
                <option value="structure_only">Structure Only (--no-data)</option>
                <option value="data_only">Data Only (--no-create-info)</option>
              </select>
            </div>

            <fieldset class="group-box">
              <legend>Options</legend>
              <div class="radio-group">
                <label class="inline-check">
                  <input type="checkbox" checked={singleTx()} onChange={(e) => setSingleTx(e.currentTarget.checked)} />
                  --single-transaction
                </label>
                <label class="inline-check">
                  <input type="checkbox" checked={routines()} onChange={(e) => setRoutines(e.currentTarget.checked)} />
                  --routines
                </label>
                <label class="inline-check">
                  <input type="checkbox" checked={triggers()} onChange={(e) => setTriggers(e.currentTarget.checked)} />
                  --triggers
                </label>
                <label class="inline-check">
                  <input type="checkbox" checked={events()} onChange={(e) => setEvents(e.currentTarget.checked)} />
                  --events
                </label>
                <label class="inline-check">
                  <input type="checkbox" checked={addDrop()} onChange={(e) => setAddDrop(e.currentTarget.checked)} />
                  --add-drop-table
                </label>
                <label class="inline-check">
                  <input type="checkbox" checked={hexBlob()} onChange={(e) => setHexBlob(e.currentTarget.checked)} />
                  --hex-blob
                </label>
                <label class="inline-check">
                  <input type="checkbox" checked={disableGtid()} onChange={(e) => setDisableGtid(e.currentTarget.checked)} />
                  --set-gtid-purged=OFF
                </label>
                <label class="inline-check">
                  <input type="checkbox" checked={gzip()} onChange={(e) => setGzip(e.currentTarget.checked)} />
                  Compress (.sql.gz)
                </label>
              </div>
            </fieldset>

            <Show when={availableTables().length > 0}>
              <fieldset class="group-box">
                <legend>
                  Tables ({selectedTables().size === 0 ? 'Entire database' : `${selectedTables().size} selected`})
                </legend>
                <div
                  style={{
                    display: 'grid',
                    'grid-template-columns': 'repeat(auto-fill, minmax(170px, 1fr))',
                    gap: '4px 10px',
                    'max-height': '150px',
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
            </Show>
          </Show>

          <Show when={mode() === 'import'}>
            <div class="field">
              <label for="imp-file">SQL Dump File (.sql or .sql.gz)</label>
              <div class="input-group">
                <input
                  type="text"
                  id="imp-file"
                  value={inputPath()}
                  onInput={(e) => setInputPath(e.currentTarget.value)}
                />
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  onClick={async () => {
                    const r = await rpcCall<{ path: string | null }>('dump/pickImportFile');
                    if (r.path) setInputPath(r.path);
                  }}
                >
                  Browse...
                </button>
              </div>
            </div>
            <div class="form-row" style={{ 'grid-template-columns': '1fr 1fr' }}>
              <div class="field">
                <label for="imp-charset">Default Charset</label>
                <input
                  type="text"
                  id="imp-charset"
                  value={charset()}
                  onInput={(e) => setCharset(e.currentTarget.value)}
                />
              </div>
              <label class="inline-check" style={{ 'align-self': 'end', 'padding-block': '6px' }}>
                <input type="checkbox" checked={force()} onChange={(e) => setForce(e.currentTarget.checked)} />
                Continue on error (--force)
              </label>
            </div>
          </Show>

          <div class="field">
            <label for="dump-extra">Extra CLI Arguments</label>
            <input
              type="text"
              id="dump-extra"
              placeholder="Optional flags"
              value={extraArgs()}
              onInput={(e) => setExtraArgs(e.currentTarget.value)}
            />
          </div>

          <div class="field">
            <label>Command Preview</label>
            <pre class="dg-code-preview">{preview()}</pre>
          </div>

          <Show when={progress()}>
            {(p) => (
              <div class="field">
                <progress value={p().bytesRead} max={p().totalBytes || 1} style={{ width: '100%' }} />
                <span class="dg-meta">
                  {progressPct()}% ({(p().bytesRead / 1024 / 1024).toFixed(2)} MB /{' '}
                  {(p().totalBytes / 1024 / 1024).toFixed(2)} MB)
                </span>
              </div>
            )}
          </Show>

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
                onClick={() => void rpcCall('dump/cancel')}
              >
                Cancel
              </button>
            </Show>
            <div class="dg-toolbar-spacer" />
            <button type="submit" class="btn btn-primary" disabled={running() || !binaryPath()}>
              {running()
                ? mode() === 'export'
                  ? 'Exporting...'
                  : 'Importing...'
                : mode() === 'export'
                  ? 'Export Dump'
                  : 'Run Import'}
            </button>
          </footer>
        </form>
      </div>
    </Show>
  );
}
