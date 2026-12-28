import type {
  ConnectionConfig,
  ConnectionSecrets,
  ConnectionSecretUpdates,
  ConnectionTestResult,
  DatabaseNode,
  SavedSecretFlags,
} from '../../shared/models.js';
import type { DriverRegistry } from '../drivers/registry.js';
import type { ConnectEndpointOverride, IDbSession } from '../drivers/types.js';
import { openSshTunnel, type ActiveSshTunnel } from './sshTunnel.js';

export interface StorageLike {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Thenable<void>;
}

export interface SecretStorageLike {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
}

export interface ActiveConnection {
  config: ConnectionConfig;
  session: IDbSession;
  tunnel?: ActiveSshTunnel;
}

const CONNECTIONS_KEY = 'datagrid.connections';
const SECRET_PREFIX = 'datagrid.secret.';

function secretKey(connectionId: string): string {
  return `${SECRET_PREFIX}${connectionId}`;
}

export function stripSecretsFromConfig(config: ConnectionConfig): ConnectionConfig {
  return {
    id: config.id,
    name: config.name,
    driver: config.driver,
    host: config.host,
    port: config.port,
    username: config.username,
    defaultDatabase: config.defaultDatabase || undefined,
    environment: config.environment,
    readOnly: Boolean(config.readOnly),
    ssh: {
      enabled: Boolean(config.ssh.enabled),
      host: config.ssh.host,
      port: config.ssh.port,
      username: config.ssh.username,
      authMethod: config.ssh.authMethod,
      privateKeyPath: config.ssh.privateKeyPath || undefined,
    },
    ssl: {
      mode: config.ssl.mode,
      caPath: config.ssl.caPath || undefined,
      certPath: config.ssl.certPath || undefined,
      keyPath: config.ssl.keyPath || undefined,
      allowPublicKeyRetrieval: Boolean(config.ssl.allowPublicKeyRetrieval),
      serverPublicKeyPath: config.ssl.serverPublicKeyPath || undefined,
    },
    connectTimeoutMs: config.connectTimeoutMs || 10000,
    charset: config.charset || undefined,
    timezone: config.timezone || undefined,
    hideSystemDatabases: Boolean(config.hideSystemDatabases),
    visibleDatabases:
      Array.isArray(config.visibleDatabases) && config.visibleDatabases.length > 0
        ? Array.from(new Set(config.visibleDatabases.map((d) => d.trim()).filter(Boolean)))
        : undefined,
  };
}

function mergeSecrets(
  existing: ConnectionSecrets,
  updates: ConnectionSecretUpdates
): ConnectionSecrets {
  const merged: ConnectionSecrets = { ...existing };

  const applyField = (key: keyof ConnectionSecrets, next: string | null | undefined) => {
    if (next === undefined) {
      return;
    }
    if (next === null || next === '') {
      delete merged[key];
      return;
    }
    merged[key] = next;
  };

  applyField('password', updates.password);
  applyField('sshPassword', updates.sshPassword);
  applyField('sshPassphrase', updates.sshPassphrase);
  return merged;
}

export class ConnectionManager {
  private readonly activeConnections = new Map<string, ActiveConnection>();
  private readonly listeners = new Set<() => void>();
  private activeConnectionId: string | undefined;

  constructor(
    private readonly storage: StorageLike,
    private readonly secretStorage: SecretStorageLike,
    private readonly registry: DriverRegistry,
    private readonly tunnelFactory = openSshTunnel
  ) {}

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  listConnections(): ConnectionConfig[] {
    const items = this.storage.get<ConnectionConfig[]>(CONNECTIONS_KEY, []);
    return items.map((c) => stripSecretsFromConfig(c));
  }

  getConnection(id: string): ConnectionConfig | undefined {
    return this.listConnections().find((c) => c.id === id);
  }

  getActiveConnectionId(): string | undefined {
    return this.activeConnectionId;
  }

  setActiveConnectionId(id: string | undefined): void {
    if (this.activeConnectionId !== id) {
      this.activeConnectionId = id;
      this.emitChange();
    }
  }

  isConnected(id: string): boolean {
    const active = this.activeConnections.get(id);
    if (!active) {
      return false;
    }
    const sessionAlive = active.session.isAlive ? active.session.isAlive() : true;
    const tunnelAlive = active.tunnel?.isAlive ? active.tunnel.isAlive() : true;
    return sessionAlive && tunnelAlive;
  }

  getSession(id: string): IDbSession | undefined {
    const active = this.activeConnections.get(id);
    if (!active) {
      return undefined;
    }
    if (active.session.isAlive && !active.session.isAlive()) {
      return undefined;
    }
    return active.session;
  }

  async getSecrets(id: string): Promise<ConnectionSecrets> {
    const raw = await this.secretStorage.get(secretKey(id));
    if (!raw) {
      return {};
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'object' && parsed !== null) {
        return parsed as ConnectionSecrets;
      }
      return {};
    } catch {
      return {};
    }
  }

  async getSecretFlags(id: string): Promise<SavedSecretFlags> {
    const secrets = await this.getSecrets(id);
    return {
      hasPassword: Boolean(secrets.password),
      hasSshPassword: Boolean(secrets.sshPassword),
      hasSshPassphrase: Boolean(secrets.sshPassphrase),
    };
  }

  async saveConnection(
    config: ConnectionConfig,
    secretUpdates: ConnectionSecretUpdates = {}
  ): Promise<ConnectionConfig> {
    const sanitized = stripSecretsFromConfig(config);
    const list = this.listConnections();
    const existingIndex = list.findIndex((c) => c.id === sanitized.id);

    if (existingIndex >= 0) {
      list[existingIndex] = sanitized;
    } else {
      list.push(sanitized);
    }

    await this.storage.update(CONNECTIONS_KEY, list);

    const existingSecrets = await this.getSecrets(sanitized.id);
    const nextSecrets = mergeSecrets(existingSecrets, secretUpdates);
    if (Object.keys(nextSecrets).length > 0) {
      await this.secretStorage.store(secretKey(sanitized.id), JSON.stringify(nextSecrets));
    } else {
      await this.secretStorage.delete(secretKey(sanitized.id));
    }

    this.emitChange();
    return sanitized;
  }

  async deleteConnection(id: string): Promise<void> {
    await this.disconnect(id);
    const list = this.listConnections().filter((c) => c.id !== id);
    await this.storage.update(CONNECTIONS_KEY, list);
    await this.secretStorage.delete(secretKey(id));

    if (this.activeConnectionId === id) {
      this.activeConnectionId = undefined;
    }
    this.emitChange();
  }

  async testConnection(
    draft: ConnectionConfig,
    secretUpdates: ConnectionSecretUpdates = {}
  ): Promise<ConnectionTestResult> {
    const sanitized = stripSecretsFromConfig(draft);
    const existingSecrets = sanitized.id ? await this.getSecrets(sanitized.id) : {};
    const secrets = mergeSecrets(existingSecrets, secretUpdates);
    const driver = this.registry.get(sanitized.driver);

    let tunnel: ActiveSshTunnel | undefined;
    try {
      let endpointOverride: ConnectEndpointOverride | undefined;
      if (sanitized.ssh.enabled) {
        tunnel = await this.tunnelFactory(
          sanitized.ssh,
          secrets,
          sanitized.host,
          sanitized.port,
          sanitized.connectTimeoutMs
        );
        endpointOverride = { host: tunnel.localHost, port: tunnel.localPort };
      }

      return await driver.testConnection(
        { config: sanitized, secrets },
        endpointOverride
      );
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (tunnel) {
        await tunnel.close().catch(() => undefined);
      }
    }
  }

  async listDatabasesForDraft(
    draft: ConnectionConfig,
    secretUpdates: ConnectionSecretUpdates = {}
  ): Promise<DatabaseNode[]> {
    const sanitized = stripSecretsFromConfig(draft);
    const hasSecretUpdate =
      secretUpdates.password !== undefined ||
      secretUpdates.sshPassword !== undefined ||
      secretUpdates.sshPassphrase !== undefined;
    const existingSession = !hasSecretUpdate ? this.getSession(sanitized.id) : undefined;
    if (existingSession) {
      return existingSession.listDatabases();
    }

    const existingSecrets = sanitized.id ? await this.getSecrets(sanitized.id) : {};
    const secrets = mergeSecrets(existingSecrets, secretUpdates);
    const driver = this.registry.get(sanitized.driver);

    let tunnel: ActiveSshTunnel | undefined;
    let session: IDbSession | undefined;
    try {
      let endpointOverride: ConnectEndpointOverride | undefined;
      if (sanitized.ssh.enabled) {
        tunnel = await this.tunnelFactory(
          sanitized.ssh,
          secrets,
          sanitized.host,
          sanitized.port,
          sanitized.connectTimeoutMs
        );
        endpointOverride = { host: tunnel.localHost, port: tunnel.localPort };
      }
      session = await driver.connect({ config: sanitized, secrets }, endpointOverride);
      return await session.listDatabases();
    } finally {
      await session?.close().catch(() => undefined);
      await tunnel?.close().catch(() => undefined);
    }
  }

  async connect(id: string): Promise<IDbSession> {
    const existing = this.activeConnections.get(id);
    if (existing) {
      const sessionAlive = existing.session.isAlive ? existing.session.isAlive() : true;
      const tunnelAlive = existing.tunnel?.isAlive ? existing.tunnel.isAlive() : true;
      if (sessionAlive && tunnelAlive) {
        this.activeConnectionId = id;
        this.emitChange();
        return existing.session;
      }
      // Clean up dead/dropped session or tunnel and reconnect transparently
      await this.disconnect(id);
    }

    const config = this.getConnection(id);
    if (!config) {
      throw new Error(`Connection not found: "${id}"`);
    }
    const secrets = await this.getSecrets(id);
    const driver = this.registry.get(config.driver);

    let tunnel: ActiveSshTunnel | undefined;
    let endpointOverride: ConnectEndpointOverride | undefined;
    try {
      const handleUnexpectedDrop = () => {
        const current = this.activeConnections.get(id);
        if (!current) {
          return;
        }
        this.activeConnections.delete(id);
        void current.session.close().catch(() => undefined);
        if (current.tunnel) {
          void current.tunnel.close().catch(() => undefined);
        }
        this.emitChange();
      };

      if (config.ssh.enabled) {
        tunnel = await this.tunnelFactory(
          config.ssh,
          secrets,
          config.host,
          config.port,
          config.connectTimeoutMs,
          handleUnexpectedDrop
        );
        endpointOverride = { host: tunnel.localHost, port: tunnel.localPort };
      }

      const session = await driver.connect(
        { config, secrets },
        endpointOverride
      );
      session.onDidClose?.(() => {
        const current = this.activeConnections.get(id);
        if (current && current.session === session) {
          handleUnexpectedDrop();
        }
      });

      this.activeConnections.set(id, { config, session, tunnel });
      this.activeConnectionId = id;
      this.emitChange();
      return session;
    } catch (err) {
      if (tunnel) {
        await tunnel.close().catch(() => undefined);
      }
      throw err;
    }
  }

  /**
   * Opens a dedicated, non-cached database session (reusing an active SSH tunnel
   * if one exists, otherwise opening a temporary tunnel). Useful for concurrent
   * operations like copying a table between two databases on the same connection.
   */
  async openDedicatedSession(
    id: string
  ): Promise<{ session: IDbSession; dispose(): Promise<void> }> {
    const config = this.getConnection(id);
    if (!config) {
      throw new Error(`Connection not found: "${id}"`);
    }
    const secrets = await this.getSecrets(id);
    const driver = this.registry.get(config.driver);

    let tempTunnel: ActiveSshTunnel | undefined;
    let endpointOverride: ConnectEndpointOverride | undefined;

    if (config.ssh.enabled) {
      const existingTunnel = this.activeConnections.get(id)?.tunnel;
      if (existingTunnel && (!existingTunnel.isAlive || existingTunnel.isAlive())) {
        endpointOverride = { host: existingTunnel.localHost, port: existingTunnel.localPort };
      } else {
        tempTunnel = await this.tunnelFactory(
          config.ssh,
          secrets,
          config.host,
          config.port,
          config.connectTimeoutMs
        );
        endpointOverride = { host: tempTunnel.localHost, port: tempTunnel.localPort };
      }
    }

    try {
      const session = await driver.connect({ config, secrets }, endpointOverride);
      return {
        session,
        async dispose(): Promise<void> {
          await session.close().catch(() => undefined);
          if (tempTunnel) {
            await tempTunnel.close().catch(() => undefined);
          }
        },
      };
    } catch (err) {
      if (tempTunnel) {
        await tempTunnel.close().catch(() => undefined);
      }
      throw err;
    }
  }

  async disconnect(id: string): Promise<void> {
    const active = this.activeConnections.get(id);
    if (!active) {
      return;
    }
    this.activeConnections.delete(id);
    await active.session.close().catch(() => undefined);
    if (active.tunnel) {
      await active.tunnel.close().catch(() => undefined);
    }
    this.emitChange();
  }

  getTunnelEndpoint(id: string): { host: string; port: number } | undefined {
    const tunnel = this.activeConnections.get(id)?.tunnel;
    if (!tunnel) {
      return undefined;
    }
    return { host: tunnel.localHost, port: tunnel.localPort };
  }

  /**
   * Resolves a TCP endpoint reachable by native CLI tools (`mysqldump` / `mysql`).
   * If the connection uses SSH, reuses its active tunnel or opens a temporary one
   * for the duration of `fn` and tears it down afterwards.
   */
  async withResolvedEndpoint<T>(
    id: string,
    fn: (endpoint: { host: string; port: number }, config: ConnectionConfig, secrets: ConnectionSecrets) => Promise<T>
  ): Promise<T> {
    const config = this.getConnection(id);
    if (!config) {
      throw new Error(`Connection not found: "${id}"`);
    }
    const secrets = await this.getSecrets(id);
    const existingTunnel = this.getTunnelEndpoint(id);
    if (existingTunnel) {
      return fn(existingTunnel, config, secrets);
    }

    if (!config.ssh.enabled) {
      return fn({ host: config.host, port: config.port }, config, secrets);
    }

    const tempTunnel = await this.tunnelFactory(
      config.ssh,
      secrets,
      config.host,
      config.port,
      config.connectTimeoutMs
    );
    try {
      return await fn(
        { host: tempTunnel.localHost, port: tempTunnel.localPort },
        config,
        secrets
      );
    } finally {
      await tempTunnel.close().catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    const ids = Array.from(this.activeConnections.keys());
    await Promise.all(ids.map((id) => this.disconnect(id)));
    this.listeners.clear();
  }
}
