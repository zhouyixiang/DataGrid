import { createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import type {
  ConnectionConfig,
  ConnectionSecretUpdates,
  ConnectionTestResult,
  DatabaseNode,
  DriverDescriptor,
  EnvironmentTag,
  SavedSecretFlags,
  SshAuthMethod,
  SslMode,
} from '../../../shared/models.js';
import type {
  BrowseFileResult,
  ConnectionInitialState,
  ConnectionSaveResult,
} from '../../../shared/protocol.js';
import { rpcCall } from '../lib/rpc.js';

type TabId = 'general' | 'ssh' | 'ssl' | 'schemas' | 'advanced';

const TABS: Array<{ id: TabId; label: string }> = [
  { id: 'general', label: 'General' },
  { id: 'ssh', label: 'SSH Tunnel' },
  { id: 'ssl', label: 'SSL / TLS' },
  { id: 'schemas', label: 'Schemas' },
  { id: 'advanced', label: 'Advanced' },
];

const ENV_OPTIONS: Array<{ value: EnvironmentTag; label: string }> = [
  { value: 'local', label: 'Local' },
  { value: 'dev', label: 'Dev' },
  { value: 'staging', label: 'Staging' },
  { value: 'prod', label: 'Production' },
];

const SSL_MODES: Array<{ value: SslMode; label: string }> = [
  { value: 'disabled', label: 'Disabled' },
  { value: 'preferred', label: 'Preferred' },
  { value: 'required', label: 'Required (encrypt)' },
  { value: 'verify_ca', label: 'Verify CA' },
  { value: 'verify_identity', label: 'Verify Identity' },
];

const SSH_AUTH_OPTIONS: Array<{ value: SshAuthMethod; label: string }> = [
  { value: 'password', label: 'Password' },
  { value: 'privateKey', label: 'Private Key' },
  { value: 'agent', label: 'SSH Agent' },
];

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `conn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function ConnectionForm() {
  const [loaded, setLoaded] = createSignal(false);
  const [mode, setMode] = createSignal<'create' | 'edit'>('create');
  const [drivers, setDrivers] = createSignal<DriverDescriptor[]>([]);
  const [activeTab, setActiveTab] = createSignal<TabId>('general');
  const [secretFlags, setSecretFlags] = createSignal<SavedSecretFlags>({
    hasPassword: false,
    hasSshPassword: false,
    hasSshPassphrase: false,
  });

  // General fields
  const [id, setId] = createSignal(generateId());
  const [name, setName] = createSignal('');
  const [driver, setDriver] = createSignal<'mysql'>('mysql');
  const [host, setHost] = createSignal('127.0.0.1');
  const [port, setPort] = createSignal('3306');
  const [username, setUsername] = createSignal('root');
  const [password, setPassword] = createSignal('');
  const [passwordTouched, setPasswordTouched] = createSignal(false);
  const [showPassword, setShowPassword] = createSignal(false);
  const [defaultDatabase, setDefaultDatabase] = createSignal('');
  const [environment, setEnvironment] = createSignal<EnvironmentTag>('local');
  const [readOnly, setReadOnly] = createSignal(false);

  // SSH fields
  const [sshEnabled, setSshEnabled] = createSignal(false);
  const [sshHost, setSshHost] = createSignal('');
  const [sshPort, setSshPort] = createSignal('22');
  const [sshUsername, setSshUsername] = createSignal('');
  const [sshAuthMethod, setSshAuthMethod] = createSignal<SshAuthMethod>('privateKey');
  const [sshPrivateKeyPath, setSshPrivateKeyPath] = createSignal('~/.ssh/id_ed25519');
  const [sshPassword, setSshPassword] = createSignal('');
  const [sshPasswordTouched, setSshPasswordTouched] = createSignal(false);
  const [showSshPassword, setShowSshPassword] = createSignal(false);
  const [sshPassphrase, setSshPassphrase] = createSignal('');
  const [sshPassphraseTouched, setSshPassphraseTouched] = createSignal(false);

  // SSL fields
  const [sslMode, setSslMode] = createSignal<SslMode>('preferred');
  const [caPath, setCaPath] = createSignal('');
  const [certPath, setCertPath] = createSignal('');
  const [keyPath, setKeyPath] = createSignal('');
  const [allowPublicKeyRetrieval, setAllowPublicKeyRetrieval] = createSignal(false);
  const [serverPublicKeyPath, setServerPublicKeyPath] = createSignal('');

  // Advanced fields
  const [connectTimeoutMs, setConnectTimeoutMs] = createSignal('10000');
  const [charset, setCharset] = createSignal('utf8mb4');
  const [timezone, setTimezone] = createSignal('');

  // Schema visibility filter fields
  const [hideSystemDatabases, setHideSystemDatabases] = createSignal(false);
  const [visibleDatabases, setVisibleDatabases] = createSignal<string[]>([]);
  const [serverDatabases, setServerDatabases] = createSignal<DatabaseNode[]>([]);
  const [loadingDbs, setLoadingDbs] = createSignal(false);
  const [dbFilter, setDbFilter] = createSignal('');
  const [dbLoadError, setDbLoadError] = createSignal<string | null>(null);

  // UI state
  const [testing, setTesting] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [testResult, setTestResult] = createSignal<ConnectionTestResult | null>(null);
  const [statusMessage, setStatusMessage] = createSignal('');

  let formRef: HTMLFormElement | undefined;
  const tabRefs: Partial<Record<TabId, HTMLButtonElement>> = {};

  onMount(async () => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        void rpcCall('connection/cancel');
      }
    };
    window.addEventListener('keydown', onKey);
    onCleanup(() => window.removeEventListener('keydown', onKey));

    try {
      const state = await rpcCall<ConnectionInitialState>('connection/getInitialState');
      setMode(state.mode);
      setDrivers(state.drivers);
      setSecretFlags(state.secretFlags);

      if (state.connection) {
        const c = state.connection;
        setId(c.id);
        setName(c.name);
        setDriver(c.driver);
        setHost(c.host);
        setPort(String(c.port));
        setUsername(c.username);
        setDefaultDatabase(c.defaultDatabase ?? '');
        setEnvironment(c.environment);
        setReadOnly(c.readOnly);

        setSshEnabled(c.ssh.enabled);
        setSshHost(c.ssh.host);
        setSshPort(String(c.ssh.port));
        setSshUsername(c.ssh.username);
        setSshAuthMethod(c.ssh.authMethod);
        setSshPrivateKeyPath(c.ssh.privateKeyPath ?? '~/.ssh/id_ed25519');

        setSslMode(c.ssl.mode);
        setCaPath(c.ssl.caPath ?? '');
        setCertPath(c.ssl.certPath ?? '');
        setKeyPath(c.ssl.keyPath ?? '');
        setAllowPublicKeyRetrieval(c.ssl.allowPublicKeyRetrieval ?? false);
        setServerPublicKeyPath(c.ssl.serverPublicKeyPath ?? '');

        setConnectTimeoutMs(String(c.connectTimeoutMs || 10000));
        setCharset(c.charset ?? 'utf8mb4');
        setTimezone(c.timezone ?? '');
        setHideSystemDatabases(Boolean(c.hideSystemDatabases));
        setVisibleDatabases(c.visibleDatabases ?? []);
      }
    } finally {
      setLoaded(true);
    }
  });

  const buildPayload = (): {
    connection: ConnectionConfig;
    secretUpdates: ConnectionSecretUpdates;
  } => {
    const parsedPort = Number.parseInt(port(), 10);
    const parsedSshPort = Number.parseInt(sshPort(), 10);
    const parsedTimeout = Number.parseInt(connectTimeoutMs(), 10);

    const connection: ConnectionConfig = {
      id: id(),
      name: name().trim() || `${host().trim()}:${Number.isFinite(parsedPort) ? parsedPort : 3306}`,
      driver: driver(),
      host: host().trim(),
      port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3306,
      username: username().trim(),
      defaultDatabase: defaultDatabase().trim() || undefined,
      environment: environment(),
      readOnly: readOnly(),
      ssh: {
        enabled: sshEnabled(),
        host: sshHost().trim(),
        port: Number.isFinite(parsedSshPort) && parsedSshPort > 0 ? parsedSshPort : 22,
        username: sshUsername().trim(),
        authMethod: sshAuthMethod(),
        privateKeyPath: sshPrivateKeyPath().trim() || undefined,
      },
      ssl: {
        mode: sslMode(),
        caPath: caPath().trim() || undefined,
        certPath: certPath().trim() || undefined,
        keyPath: keyPath().trim() || undefined,
        allowPublicKeyRetrieval: allowPublicKeyRetrieval(),
        serverPublicKeyPath: serverPublicKeyPath().trim() || undefined,
      },
      connectTimeoutMs: Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 10000,
      charset: charset().trim() || undefined,
      timezone: timezone().trim() || undefined,
      hideSystemDatabases: hideSystemDatabases(),
      visibleDatabases: visibleDatabases().length > 0 ? visibleDatabases() : undefined,
    };

    const secretUpdates: ConnectionSecretUpdates = {};
    if (passwordTouched()) {
      secretUpdates.password = password();
    }
    if (sshPasswordTouched()) {
      secretUpdates.sshPassword = sshPassword();
    }
    if (sshPassphraseTouched()) {
      secretUpdates.sshPassphrase = sshPassphrase();
    }

    return { connection, secretUpdates };
  };

  const syncAriaInvalid = (el: EventTarget | null) => {
    if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) {
      return;
    }
    const invalid = el.matches(':user-invalid');
    el.setAttribute('aria-invalid', invalid ? 'true' : 'false');
    const errorId = el.dataset.error;
    if (errorId) {
      const existing = (el.getAttribute('aria-describedby') ?? '')
        .split(/\s+/)
        .filter((s) => s && s !== errorId);
      if (invalid) {
        existing.push(errorId);
      }
      if (existing.length > 0) {
        el.setAttribute('aria-describedby', existing.join(' '));
      } else {
        el.removeAttribute('aria-describedby');
      }
    }
  };

  const validateAndFocusFirstInvalid = (): boolean => {
    if (!formRef) {
      return true;
    }
    if (formRef.checkValidity()) {
      return true;
    }
    const firstInvalid = formRef.querySelector(':invalid') as
      | HTMLInputElement
      | HTMLSelectElement
      | null;
    if (firstInvalid) {
      const panel = firstInvalid.closest('[role="tabpanel"]') as HTMLElement | null;
      const panelId = panel?.dataset.tab as TabId | undefined;
      if (panelId) {
        setActiveTab(panelId);
      }
      syncAriaInvalid(firstInvalid);
      queueMicrotask(() => firstInvalid.focus());
    }
    return false;
  };

  const handleTabKeyDown = (e: KeyboardEvent, index: number) => {
    let nextIndex = -1;
    if (e.key === 'ArrowRight') {
      nextIndex = (index + 1) % TABS.length;
    } else if (e.key === 'ArrowLeft') {
      nextIndex = (index - 1 + TABS.length) % TABS.length;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = TABS.length - 1;
    }
    if (nextIndex >= 0) {
      e.preventDefault();
      const target = TABS[nextIndex];
      setActiveTab(target.id);
      tabRefs[target.id]?.focus();
    }
  };

  const browseFile = async (title: string, setter: (value: string) => void) => {
    const res = await rpcCall<BrowseFileResult, { title: string }>('connection/browseFile', {
      title,
    });
    if (res.path) {
      setter(res.path);
    }
  };

  const handleTest = async () => {
    if (!validateAndFocusFirstInvalid()) {
      return;
    }
    setTesting(true);
    setTestResult(null);
    setStatusMessage('Testing connection...');
    try {
      const payload = buildPayload();
      const res = await rpcCall<ConnectionTestResult, typeof payload>(
        'connection/test',
        payload
      );
      setTestResult(res);
      setStatusMessage(
        res.ok
          ? `Connected successfully to MySQL ${res.serverVersion ?? ''} (${res.latencyMs ?? 0} ms).`
          : `Connection failed: ${res.error ?? 'Unknown error'}`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setTestResult({ ok: false, error: message });
      setStatusMessage(`Connection failed: ${message}`);
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!validateAndFocusFirstInvalid()) {
      return;
    }
    setSaving(true);
    try {
      const payload = buildPayload();
      await rpcCall<ConnectionSaveResult, typeof payload>('connection/save', payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setTestResult({ ok: false, error: message });
      setStatusMessage(`Save failed: ${message}`);
      setSaving(false);
    }
  };

  const handleLoadDatabases = async () => {
    setLoadingDbs(true);
    setDbLoadError(null);
    try {
      const payload = buildPayload();
      const res = await rpcCall<{ databases: DatabaseNode[]; error?: string }, typeof payload>(
        'connection/listDatabases',
        payload
      );
      if (res.error) {
        setDbLoadError(res.error);
      } else {
        setServerDatabases(res.databases);
      }
    } catch (err) {
      setDbLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDbs(false);
    }
  };

  const filteredServerDatabases = createMemo(() => {
    const q = dbFilter().trim().toLowerCase();
    const list = serverDatabases();
    return q ? list.filter((d) => d.name.toLowerCase().includes(q)) : list;
  });

  const toggleVisibleDb = (name: string) => {
    const all = serverDatabases().map((d) => d.name);
    const current =
      visibleDatabases().length > 0 ? new Set(visibleDatabases()) : new Set(all);
    if (current.has(name)) {
      current.delete(name);
    } else {
      current.add(name);
    }
    if (current.size === all.length && all.length > 0) {
      setVisibleDatabases([]);
    } else {
      setVisibleDatabases(Array.from(current).sort());
    }
  };

  const handleCancel = () => {
    void rpcCall('connection/cancel');
  };

  return (
    <Show when={loaded()} fallback={<div class="loading-state">Loading connection settings...</div>}>
      <div class="dialog-shell">
        <header class="dialog-header">
          <h1>{mode() === 'edit' ? 'Edit Connection' : 'New Database Connection'}</h1>
          <p>
            Credentials are stored securely in VS Code SecretStorage and never saved in plain
            extension state.
          </p>
        </header>

        <div class="tablist" role="tablist" aria-label="Connection settings sections">
          <For each={TABS}>
            {(tab, index) => (
              <button
                ref={(el) => {
                  tabRefs[tab.id] = el;
                }}
                type="button"
                role="tab"
                id={`tab-${tab.id}`}
                class="tab-btn"
                aria-selected={activeTab() === tab.id}
                tabIndex={activeTab() === tab.id ? 0 : -1}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, index())}
              >
                {tab.label}
              </button>
            )}
          </For>
        </div>

        <form
          ref={formRef}
          onSubmit={handleSubmit}
          onBlur={(e) => syncAriaInvalid(e.target)}
          onInput={(e) => {
            if ((e.target as HTMLElement).hasAttribute('aria-invalid')) {
              syncAriaInvalid(e.target);
            }
          }}
        >
          {/* General Tab */}
          <div
            role="tabpanel"
            id="panel-general"
            data-tab="general"
            aria-labelledby="tab-general"
            hidden={activeTab() !== 'general'}
          >
            <div class="panel-body">
              <div class="form-row">
                <div class="field">
                  <label for="conn-name">Connection Name</label>
                  <input
                    type="text"
                    id="conn-name"
                    name="name"
                    placeholder="e.g. Local MySQL"
                    value={name()}
                    onInput={(e) => setName(e.currentTarget.value)}
                  />
                </div>
                <div class="field">
                  <label for="conn-driver">Driver</label>
                  <select
                    id="conn-driver"
                    name="driver"
                    value={driver()}
                    onChange={(e) => setDriver(e.currentTarget.value as 'mysql')}
                  >
                    <For each={drivers()}>
                      {(d) => <option value={d.id}>{d.displayName}</option>}
                    </For>
                  </select>
                </div>
              </div>

              <div class="form-row">
                <div class="field">
                  <label for="conn-host">
                    Host <span class="required-mark" aria-hidden="true">*</span>
                  </label>
                  <input
                    type="text"
                    id="conn-host"
                    name="host"
                    required
                    aria-invalid="false"
                    data-error="conn-host-error"
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck={false}
                    value={host()}
                    onInput={(e) => setHost(e.currentTarget.value)}
                  />
                  <div id="conn-host-error" class="error-msg">
                    Error: Enter a database hostname or IP address.
                  </div>
                </div>
                <div class="field">
                  <label for="conn-port">
                    Port <span class="required-mark" aria-hidden="true">*</span>
                  </label>
                  <input
                    type="text"
                    id="conn-port"
                    name="port"
                    required
                    inputmode="numeric"
                    pattern="[0-9]{1,5}"
                    aria-invalid="false"
                    data-error="conn-port-error"
                    value={port()}
                    onInput={(e) => setPort(e.currentTarget.value)}
                  />
                  <div id="conn-port-error" class="error-msg">
                    Error: Enter a valid TCP port (1–65535).
                  </div>
                </div>
              </div>

              <div class="form-row">
                <div class="field">
                  <label for="conn-user">
                    User <span class="required-mark" aria-hidden="true">*</span>
                  </label>
                  <input
                    type="text"
                    id="conn-user"
                    name="username"
                    required
                    autocomplete="username"
                    aria-invalid="false"
                    data-error="conn-user-error"
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck={false}
                    value={username()}
                    onInput={(e) => setUsername(e.currentTarget.value)}
                  />
                  <div id="conn-user-error" class="error-msg">
                    Error: Enter a database username.
                  </div>
                </div>
                <div class="field">
                  <label for="conn-db">Default Database</label>
                  <input
                    type="text"
                    id="conn-db"
                    name="defaultDatabase"
                    placeholder="Optional"
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck={false}
                    value={defaultDatabase()}
                    onInput={(e) => setDefaultDatabase(e.currentTarget.value)}
                  />
                </div>
              </div>

              <div class="field">
                <label for="conn-password">Password</label>
                <div class="input-group">
                  <input
                    type={showPassword() ? 'text' : 'password'}
                    id="conn-password"
                    name="password"
                    autocomplete="current-password"
                    placeholder={
                      secretFlags().hasPassword && !passwordTouched()
                        ? '•••••••• (saved — leave blank to keep)'
                        : 'Optional'
                    }
                    value={password()}
                    onInput={(e) => {
                      setPasswordTouched(true);
                      setPassword(e.currentTarget.value);
                    }}
                  />
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    aria-pressed={showPassword()}
                    onClick={() => setShowPassword((prev) => !prev)}
                  >
                    {showPassword() ? 'Hide' : 'Show'}
                  </button>
                </div>
                <Show when={secretFlags().hasPassword && !passwordTouched()}>
                  <span class="secret-note">A password is already saved in SecretStorage.</span>
                </Show>
              </div>

              <fieldset class="group-box">
                <legend>Environment</legend>
                <div class="radio-group">
                  <For each={ENV_OPTIONS}>
                    {(opt) => (
                      <label class="inline-check">
                        <input
                          type="radio"
                          name="environment"
                          value={opt.value}
                          checked={environment() === opt.value}
                          onChange={() => setEnvironment(opt.value)}
                        />
                        <span class={`env-badge env-${opt.value}`} aria-hidden="true" />
                        {opt.label}
                      </label>
                    )}
                  </For>
                </div>
              </fieldset>

              <label class="inline-check">
                <input
                  type="checkbox"
                  name="readOnly"
                  checked={readOnly()}
                  onChange={(e) => setReadOnly(e.currentTarget.checked)}
                />
                Read-Only mode (blocks destructive actions)
              </label>
            </div>
          </div>

          {/* SSH Tunnel Tab */}
          <div
            role="tabpanel"
            id="panel-ssh"
            data-tab="ssh"
            aria-labelledby="tab-ssh"
            hidden={activeTab() !== 'ssh'}
          >
            <div class="panel-body">
              <label class="inline-check">
                <input
                  type="checkbox"
                  name="sshEnabled"
                  checked={sshEnabled()}
                  onChange={(e) => setSshEnabled(e.currentTarget.checked)}
                />
                Use SSH tunnel (forwards a local port automatically for driver & mysqldump)
              </label>

              <Show when={sshEnabled()}>
                <div class="form-row">
                  <div class="field">
                    <label for="ssh-host">
                      SSH Host <span class="required-mark" aria-hidden="true">*</span>
                    </label>
                    <input
                      type="text"
                      id="ssh-host"
                      name="sshHost"
                      required={sshEnabled()}
                      aria-invalid="false"
                      data-error="ssh-host-error"
                      placeholder="bastion.example.com"
                      autocorrect="off"
                      autocapitalize="none"
                      spellcheck={false}
                      value={sshHost()}
                      onInput={(e) => setSshHost(e.currentTarget.value)}
                    />
                    <div id="ssh-host-error" class="error-msg">
                      Error: Enter an SSH bastion hostname.
                    </div>
                  </div>
                  <div class="field">
                    <label for="ssh-port">SSH Port</label>
                    <input
                      type="text"
                      id="ssh-port"
                      name="sshPort"
                      inputmode="numeric"
                      pattern="[0-9]{1,5}"
                      value={sshPort()}
                      onInput={(e) => setSshPort(e.currentTarget.value)}
                    />
                  </div>
                </div>

                <div class="field">
                  <label for="ssh-user">
                    SSH Username <span class="required-mark" aria-hidden="true">*</span>
                  </label>
                  <input
                    type="text"
                    id="ssh-user"
                    name="sshUsername"
                    required={sshEnabled()}
                    aria-invalid="false"
                    data-error="ssh-user-error"
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck={false}
                    value={sshUsername()}
                    onInput={(e) => setSshUsername(e.currentTarget.value)}
                  />
                  <div id="ssh-user-error" class="error-msg">
                    Error: Enter an SSH username.
                  </div>
                </div>

                <fieldset class="group-box">
                  <legend>SSH Authentication</legend>
                  <div class="radio-group">
                    <For each={SSH_AUTH_OPTIONS}>
                      {(opt) => (
                        <label class="inline-check">
                          <input
                            type="radio"
                            name="sshAuthMethod"
                            value={opt.value}
                            checked={sshAuthMethod() === opt.value}
                            onChange={() => setSshAuthMethod(opt.value)}
                          />
                          {opt.label}
                        </label>
                      )}
                    </For>
                  </div>
                </fieldset>

                <Show when={sshAuthMethod() === 'password'}>
                  <div class="field">
                    <label for="ssh-password">SSH Password</label>
                    <div class="input-group">
                      <input
                        type={showSshPassword() ? 'text' : 'password'}
                        id="ssh-password"
                        name="sshPassword"
                        placeholder={
                          secretFlags().hasSshPassword && !sshPasswordTouched()
                            ? '•••••••• (saved — leave blank to keep)'
                            : ''
                        }
                        value={sshPassword()}
                        onInput={(e) => {
                          setSshPasswordTouched(true);
                          setSshPassword(e.currentTarget.value);
                        }}
                      />
                      <button
                        type="button"
                        class="btn btn-secondary btn-sm"
                        aria-pressed={showSshPassword()}
                        onClick={() => setShowSshPassword((prev) => !prev)}
                      >
                        {showSshPassword() ? 'Hide' : 'Show'}
                      </button>
                    </div>
                  </div>
                </Show>

                <Show when={sshAuthMethod() === 'privateKey'}>
                  <div class="field">
                    <label for="ssh-key-path">Private Key File</label>
                    <div class="input-group">
                      <input
                        type="text"
                        id="ssh-key-path"
                        name="sshPrivateKeyPath"
                        autocorrect="off"
                        autocapitalize="none"
                        spellcheck={false}
                        value={sshPrivateKeyPath()}
                        onInput={(e) => setSshPrivateKeyPath(e.currentTarget.value)}
                      />
                      <button
                        type="button"
                        class="btn btn-secondary btn-sm"
                        onClick={() =>
                          void browseFile('Select SSH Private Key', setSshPrivateKeyPath)
                        }
                      >
                        Browse...
                      </button>
                    </div>
                  </div>

                  <div class="field">
                    <label for="ssh-passphrase">Key Passphrase (optional)</label>
                    <input
                      type="password"
                      id="ssh-passphrase"
                      name="sshPassphrase"
                      placeholder={
                        secretFlags().hasSshPassphrase && !sshPassphraseTouched()
                          ? '•••••••• (saved — leave blank to keep)'
                          : 'Leave blank if unencrypted'
                      }
                      value={sshPassphrase()}
                      onInput={(e) => {
                        setSshPassphraseTouched(true);
                        setSshPassphrase(e.currentTarget.value);
                      }}
                    />
                  </div>
                </Show>

                <Show when={sshAuthMethod() === 'agent'}>
                  <p class="hint">
                    Uses the running SSH agent exposed via the <code>SSH_AUTH_SOCK</code>{' '}
                    environment variable.
                  </p>
                </Show>
              </Show>
            </div>
          </div>

          {/* SSL / TLS Tab */}
          <div
            role="tabpanel"
            id="panel-ssl"
            data-tab="ssl"
            aria-labelledby="tab-ssl"
            hidden={activeTab() !== 'ssl'}
          >
            <div class="panel-body">
              <fieldset class="group-box">
                <legend>SSL Mode</legend>
                <div class="radio-group">
                  <For each={SSL_MODES}>
                    {(opt) => (
                      <label class="inline-check">
                        <input
                          type="radio"
                          name="sslMode"
                          value={opt.value}
                          checked={sslMode() === opt.value}
                          onChange={() => setSslMode(opt.value)}
                        />
                        {opt.label}
                      </label>
                    )}
                  </For>
                </div>
              </fieldset>

              <Show when={sslMode() !== 'disabled'}>
                <div class="field">
                  <label for="ssl-ca">CA Certificate File</label>
                  <div class="input-group">
                    <input
                      type="text"
                      id="ssl-ca"
                      name="caPath"
                      placeholder="Optional path to ca.pem"
                      autocorrect="off"
                      autocapitalize="none"
                      spellcheck={false}
                      value={caPath()}
                      onInput={(e) => setCaPath(e.currentTarget.value)}
                    />
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm"
                      onClick={() => void browseFile('Select CA Certificate', setCaPath)}
                    >
                      Browse...
                    </button>
                  </div>
                </div>

                <div class="field">
                  <label for="ssl-cert">Client Certificate File</label>
                  <div class="input-group">
                    <input
                      type="text"
                      id="ssl-cert"
                      name="certPath"
                      placeholder="Optional path to client-cert.pem"
                      autocorrect="off"
                      autocapitalize="none"
                      spellcheck={false}
                      value={certPath()}
                      onInput={(e) => setCertPath(e.currentTarget.value)}
                    />
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm"
                      onClick={() => void browseFile('Select Client Certificate', setCertPath)}
                    >
                      Browse...
                    </button>
                  </div>
                </div>

                <div class="field">
                  <label for="ssl-key">Client Key File</label>
                  <div class="input-group">
                    <input
                      type="text"
                      id="ssl-key"
                      name="keyPath"
                      placeholder="Optional path to client-key.pem"
                      autocorrect="off"
                      autocapitalize="none"
                      spellcheck={false}
                      value={keyPath()}
                      onInput={(e) => setKeyPath(e.currentTarget.value)}
                    />
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm"
                      onClick={() => void browseFile('Select Client Key', setKeyPath)}
                    >
                      Browse...
                    </button>
                  </div>
                </div>
              </Show>

              <fieldset class="group-box">
                <legend>MySQL 8 Authentication (caching_sha2_password)</legend>
                <div class="panel-body">
                  <div class="field">
                    <label class="inline-check">
                      <input
                        type="checkbox"
                        name="allowPublicKeyRetrieval"
                        checked={allowPublicKeyRetrieval()}
                        onChange={(e) => setAllowPublicKeyRetrieval(e.currentTarget.checked)}
                      />
                      Allow Public Key Retrieval
                    </label>
                    <span class="hint">
                      Enables MySQL 8 caching_sha2_password login over non-TLS connections (such
                      as local or SSH-tunneled connections). Use TLS or a pinned server public key
                      on untrusted networks.
                    </span>
                  </div>

                  <div class="field">
                    <label for="ssl-server-pub-key">Server Public Key File (optional)</label>
                    <div class="input-group">
                      <input
                        type="text"
                        id="ssl-server-pub-key"
                        name="serverPublicKeyPath"
                        placeholder="Optional path to server public key PEM"
                        autocorrect="off"
                        autocapitalize="none"
                        spellcheck={false}
                        value={serverPublicKeyPath()}
                        onInput={(e) => setServerPublicKeyPath(e.currentTarget.value)}
                      />
                      <button
                        type="button"
                        class="btn btn-secondary btn-sm"
                        onClick={() =>
                          void browseFile('Select Server Public Key', setServerPublicKeyPath)
                        }
                      >
                        Browse...
                      </button>
                    </div>
                  </div>
                </div>
              </fieldset>
            </div>
          </div>

          {/* Schemas Tab */}
          <div
            role="tabpanel"
            id="panel-schemas"
            data-tab="schemas"
            aria-labelledby="tab-schemas"
            hidden={activeTab() !== 'schemas'}
          >
            <div class="panel-body">
              <label class="inline-check">
                <input
                  type="checkbox"
                  name="hideSystemDatabases"
                  checked={hideSystemDatabases()}
                  onChange={(e) => setHideSystemDatabases(e.currentTarget.checked)}
                />
                Hide system databases (information_schema, mysql, performance_schema, sys)
              </label>

              <div class="dg-toolbar-group" style={{ 'flex-wrap': 'wrap' }}>
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  disabled={loadingDbs()}
                  onClick={() => void handleLoadDatabases()}
                >
                  {loadingDbs() ? 'Loading...' : 'Load Databases from Server'}
                </button>
                <Show when={visibleDatabases().length > 0}>
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    onClick={() => setVisibleDatabases([])}
                  >
                    Show All (Clear Filter)
                  </button>
                </Show>
                <span class="hint">
                  {visibleDatabases().length === 0
                    ? 'Showing all databases'
                    : `Showing ${visibleDatabases().length} selected database(s)`}
                </span>
              </div>

              <Show when={dbLoadError()}>
                <div class="status-banner err" role="alert">
                  {dbLoadError()}
                </div>
              </Show>

              <Show when={serverDatabases().length > 0}>
                <div class="field">
                  <label for="schema-filter">Filter database list</label>
                  <input
                    type="search"
                    id="schema-filter"
                    placeholder="Type to filter..."
                    value={dbFilter()}
                    onInput={(e) => setDbFilter(e.currentTarget.value)}
                  />
                </div>

                <div class="dg-schema-list">
                  <For each={filteredServerDatabases()}>
                    {(db) => {
                      const isChecked = () =>
                        visibleDatabases().length === 0
                          ? !(hideSystemDatabases() && db.isSystem)
                          : visibleDatabases().includes(db.name);
                      return (
                        <label class="inline-check">
                          <input
                            type="checkbox"
                            checked={isChecked()}
                            onChange={() => toggleVisibleDb(db.name)}
                          />
                          <span>{db.name}</span>
                          <Show when={db.isSystem}>
                            <span class="dg-meta">(system)</span>
                          </Show>
                        </label>
                      );
                    }}
                  </For>
                </div>
              </Show>

              <Show when={serverDatabases().length === 0 && visibleDatabases().length > 0}>
                <div class="dg-schema-list">
                  <For each={visibleDatabases()}>
                    {(name) => (
                      <label class="inline-check">
                        <input
                          type="checkbox"
                          checked={true}
                          onChange={() =>
                            setVisibleDatabases((prev) => prev.filter((n) => n !== name))
                          }
                        />
                        <span>{name}</span>
                      </label>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </div>

          {/* Advanced Tab */}
          <div
            role="tabpanel"
            id="panel-advanced"
            data-tab="advanced"
            aria-labelledby="tab-advanced"
            hidden={activeTab() !== 'advanced'}
          >
            <div class="panel-body">
              <div class="field">
                <label for="adv-timeout">Connect Timeout (ms)</label>
                <input
                  type="text"
                  id="adv-timeout"
                  name="connectTimeoutMs"
                  inputmode="numeric"
                  pattern="[0-9]+"
                  value={connectTimeoutMs()}
                  onInput={(e) => setConnectTimeoutMs(e.currentTarget.value)}
                />
              </div>

              <div class="field">
                <label for="adv-charset">Charset</label>
                <input
                  type="text"
                  id="adv-charset"
                  name="charset"
                  placeholder="utf8mb4"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck={false}
                  value={charset()}
                  onInput={(e) => setCharset(e.currentTarget.value)}
                />
              </div>

              <div class="field">
                <label for="adv-timezone">Timezone</label>
                <input
                  type="text"
                  id="adv-timezone"
                  name="timezone"
                  placeholder="e.g. Z or +08:00 (optional)"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck={false}
                  value={timezone()}
                  onInput={(e) => setTimezone(e.currentTarget.value)}
                />
              </div>
            </div>
          </div>

          <Show when={testResult()}>
            {(res) => (
              <div class={`status-banner ${res().ok ? 'ok' : 'err'}`} role="status">
                {res().ok
                  ? `Connected to ${driver().toUpperCase()} ${res().serverVersion ?? ''} (${res().latencyMs ?? 0} ms)`
                  : `Error: ${res().error ?? 'Connection failed'}`}
              </div>
            )}
          </Show>

          <div class="visually-hidden" aria-live="polite">
            {statusMessage()}
          </div>

          <footer class="dialog-footer">
            <button
              type="button"
              class="btn btn-secondary"
              disabled={testing() || saving()}
              onClick={() => void handleTest()}
            >
              {testing() ? 'Testing...' : 'Test Connection'}
            </button>
            <div class="footer-right">
              <button
                type="button"
                class="btn btn-secondary"
                disabled={saving()}
                onClick={handleCancel}
              >
                Cancel
              </button>
              <button type="submit" class="btn btn-primary" disabled={saving() || testing()}>
                {saving() ? 'Saving...' : 'Save Connection'}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </Show>
  );
}
