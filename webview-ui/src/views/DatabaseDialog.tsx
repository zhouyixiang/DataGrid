import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import type { DatabaseSpec } from '../../../shared/models.js';
import { rpcCall } from '../lib/rpc.js';

interface DbInitState {
  mode: 'create' | 'edit';
  connectionName: string;
  readOnly: boolean;
  spec: DatabaseSpec;
  charsets: string[];
  collations: Array<{ name: string; charset: string }>;
}

export function DatabaseDialog() {
  const [loaded, setLoaded] = createSignal(false);
  const [mode, setMode] = createSignal<'create' | 'edit'>('create');
  const [connectionName, setConnectionName] = createSignal('');
  const [readOnly, setReadOnly] = createSignal(false);
  const [charsets, setCharsets] = createSignal<string[]>([]);
  const [collations, setCollations] = createSignal<Array<{ name: string; charset: string }>>([]);

  const [name, setName] = createSignal('');
  const [charset, setCharset] = createSignal('utf8mb4');
  const [collation, setCollation] = createSignal('');
  const [previewSql, setPreviewSql] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  onMount(async () => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        void rpcCall('db/cancel');
      }
    };
    window.addEventListener('keydown', onKey);
    onCleanup(() => window.removeEventListener('keydown', onKey));

    const init = await rpcCall<DbInitState>('db/getInitialState');
    setMode(init.mode);
    setConnectionName(init.connectionName);
    setReadOnly(init.readOnly);
    setCharsets(init.charsets);
    setCollations(init.collations);
    setName(init.spec.name);
    setCharset(init.spec.charset ?? 'utf8mb4');
    setCollation(init.spec.collation ?? '');
    setLoaded(true);
  });

  const filteredCollations = createMemo(() =>
    collations().filter((c) => !charset() || c.charset === charset())
  );

  createEffect(() => {
    if (!loaded()) return;
    const spec: DatabaseSpec = {
      name: name(),
      charset: charset() || undefined,
      collation: collation() || undefined,
    };
    if (!spec.name.trim()) {
      setPreviewSql('');
      return;
    }
    void rpcCall<{ sql: string }, { spec: DatabaseSpec }>('db/previewSql', { spec }).then((r) =>
      setPreviewSql(r.sql)
    );
  });

  const handleSubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await rpcCall<{ ok: boolean }, { spec: DatabaseSpec }>('db/execute', {
        spec: {
          name: name().trim(),
          charset: charset() || undefined,
          collation: collation() || undefined,
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Show when={loaded()} fallback={<div class="loading-state">Loading database settings...</div>}>
      <div class="dialog-shell">
        <header class="dialog-header">
          <h1>{mode() === 'create' ? 'New Database' : `Modify Database: ${name()}`}</h1>
          <p>
            Connection: <strong>{connectionName()}</strong>
            {readOnly() ? ' (Read-Only)' : ''}
          </p>
        </header>

        <form onSubmit={handleSubmit} class="panel-body">
          <div class="field">
            <label for="db-name">Database Name</label>
            <input
              type="text"
              id="db-name"
              required
              readOnly={mode() === 'edit'}
              placeholder="e.g. my_app"
              autocorrect="off"
              autocapitalize="none"
              spellcheck={false}
              value={name()}
              onInput={(e) => setName(e.currentTarget.value)}
            />
          </div>

          <div class="form-row" style={{ 'grid-template-columns': '1fr 1fr' }}>
            <div class="field">
              <label for="db-charset">Character Set</label>
              <select
                id="db-charset"
                value={charset()}
                onChange={(e) => {
                  const next = e.currentTarget.value;
                  setCharset(next);
                  const first = collations().find((c) => c.charset === next);
                  setCollation(first?.name ?? '');
                }}
              >
                <For each={charsets()}>{(cs) => <option value={cs}>{cs}</option>}</For>
              </select>
            </div>
            <div class="field">
              <label for="db-collation">Collation</label>
              <select
                id="db-collation"
                value={collation()}
                onChange={(e) => setCollation(e.currentTarget.value)}
              >
                <option value="">(default)</option>
                <For each={filteredCollations()}>
                  {(col) => <option value={col.name}>{col.name}</option>}
                </For>
              </select>
            </div>
          </div>

          <div class="field">
            <label>SQL Preview</label>
            <pre class="dg-code-preview">{previewSql() || '-- Enter a database name --'}</pre>
          </div>

          <Show when={error()}>
            <div class="status-banner err" role="alert">
              {error()}
            </div>
          </Show>

          <footer class="dialog-footer">
            <button
              type="button"
              class="btn btn-secondary"
              disabled={!previewSql()}
              onClick={() =>
                void rpcCall<void, { sql: string }>('db/openInConsole', { sql: previewSql() })
              }
            >
              Open in Console
            </button>
            <div class="footer-right">
              <button
                type="button"
                class="btn btn-secondary"
                onClick={() => void rpcCall('db/cancel')}
              >
                Cancel
              </button>
              <button
                type="submit"
                class="btn btn-primary"
                disabled={busy() || readOnly() || !previewSql()}
              >
                {busy()
                  ? 'Executing...'
                  : mode() === 'create'
                    ? 'Create Database'
                    : 'Apply Changes'}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </Show>
  );
}
