import { describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig, ConnectionTestResult } from '../../shared/models.js';
import {
  ConnectionManager,
  type SecretStorageLike,
  type StorageLike,
} from '../core/connectionManager.js';
import { DriverRegistry } from '../drivers/registry.js';
import type { ConnectEndpointOverride, IDatabaseDriver, IDbSession } from '../drivers/types.js';
import { MYSQL_DRIVER_DESCRIPTOR } from '../drivers/mysql/mysqlDriver.js';
import { MySqlDialect } from '../drivers/mysql/mysqlDialect.js';

function createMemoryStorage(): { store: Map<string, unknown>; api: StorageLike } {
  const store = new Map<string, unknown>();
  return {
    store,
    api: {
      get<T>(key: string, defaultValue: T): T {
        return store.has(key) ? (store.get(key) as T) : defaultValue;
      },
      async update(key: string, value: unknown): Promise<void> {
        store.set(key, value);
      },
    },
  };
}

function createMemorySecrets(): { store: Map<string, string>; api: SecretStorageLike } {
  const store = new Map<string, string>();
  return {
    store,
    api: {
      async get(key: string): Promise<string | undefined> {
        return store.get(key);
      },
      async store(key: string, value: string): Promise<void> {
        store.set(key, value);
      },
      async delete(key: string): Promise<void> {
        store.delete(key);
      },
    },
  };
}

function sampleConfig(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: 'conn-1',
    name: 'Local MySQL',
    driver: 'mysql',
    host: '127.0.0.1',
    port: 3306,
    username: 'root',
    environment: 'local',
    readOnly: false,
    ssh: {
      enabled: false,
      host: '',
      port: 22,
      username: '',
      authMethod: 'privateKey',
    },
    ssl: { mode: 'disabled' },
    connectTimeoutMs: 10000,
    ...overrides,
  };
}

describe('ConnectionManager', () => {
  it('stores non-secret metadata in globalState and credentials exclusively in SecretStorage', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    const registry = new DriverRegistry();
    const mgr = new ConnectionManager(storage.api, secrets.api, registry);

    await mgr.saveConnection(sampleConfig(), {
      password: 'db-password',
      sshPassphrase: 'key-pass',
    });

    const persistedJson = JSON.stringify(storage.store.get('datagrid.connections'));
    expect(persistedJson).not.toContain('db-password');
    expect(persistedJson).not.toContain('key-pass');

    expect(await mgr.getSecretFlags('conn-1')).toEqual({
      hasPassword: true,
      hasSshPassword: false,
      hasSshPassphrase: true,
    });
  });

  it('preserves existing secrets when editing connection metadata without retyping passwords', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    const registry = new DriverRegistry();
    const mgr = new ConnectionManager(storage.api, secrets.api, registry);

    await mgr.saveConnection(sampleConfig({ name: 'Original' }), { password: 'keep-me' });
    // Edit metadata with empty secretUpdates (undefined fields)
    await mgr.saveConnection(sampleConfig({ name: 'Renamed' }), {});

    expect(mgr.getConnection('conn-1')?.name).toBe('Renamed');
    expect(await mgr.getSecrets('conn-1')).toEqual({ password: 'keep-me' });

    // Explicitly clearing password deletes it
    await mgr.saveConnection(sampleConfig({ name: 'Renamed' }), { password: null });
    expect(await mgr.getSecrets('conn-1')).toEqual({});
  });

  it('opens an SSH tunnel, forwards endpoint override to driver, and closes tunnel on disconnect', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    const registry = new DriverRegistry();

    const closeSession = vi.fn(async () => undefined);
    const mockSession = { close: closeSession } as unknown as IDbSession;

    let capturedEndpoint: ConnectEndpointOverride | undefined;
    const mockDriver: IDatabaseDriver = {
      descriptor: MYSQL_DRIVER_DESCRIPTOR,
      dialect: new MySqlDialect(),
      async connect(_cfg, endpointOverride) {
        capturedEndpoint = endpointOverride;
        return mockSession;
      },
      async testConnection(_cfg, endpointOverride): Promise<ConnectionTestResult> {
        capturedEndpoint = endpointOverride;
        return { ok: true, serverVersion: '8.4.0', latencyMs: 12 };
      },
    };
    registry.register(mockDriver);

    const closeTunnel = vi.fn(async () => undefined);
    const tunnelFactory = vi.fn(async () => ({
      localHost: '127.0.0.1',
      localPort: 54321,
      close: closeTunnel,
    }));

    const mgr = new ConnectionManager(storage.api, secrets.api, registry, tunnelFactory);
    await mgr.saveConnection(
      sampleConfig({
        ssh: {
          enabled: true,
          host: 'bastion.internal',
          port: 22,
          username: 'deploy',
          authMethod: 'agent',
        },
      }),
      { password: 'pw' }
    );

    await mgr.connect('conn-1');
    expect(tunnelFactory).toHaveBeenCalledOnce();
    expect(capturedEndpoint).toEqual({ host: '127.0.0.1', port: 54321 });
    expect(mgr.isConnected('conn-1')).toBe(true);

    await mgr.disconnect('conn-1');
    expect(closeSession).toHaveBeenCalledOnce();
    expect(closeTunnel).toHaveBeenCalledOnce();
    expect(mgr.isConnected('conn-1')).toBe(false);
  });

  it('preserves SSL allowPublicKeyRetrieval and serverPublicKeyPath settings on save', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    const registry = new DriverRegistry();
    const mgr = new ConnectionManager(storage.api, secrets.api, registry);

    await mgr.saveConnection(
      sampleConfig({
        ssl: {
          mode: 'preferred',
          allowPublicKeyRetrieval: true,
          serverPublicKeyPath: '/path/to/public_key.pem',
        },
      })
    );

    expect(mgr.getConnection('conn-1')?.ssl).toEqual({
      mode: 'preferred',
      caPath: undefined,
      certPath: undefined,
      keyPath: undefined,
      allowPublicKeyRetrieval: true,
      serverPublicKeyPath: '/path/to/public_key.pem',
    });
  });

  it('removes config and secrets on deleteConnection', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    const registry = new DriverRegistry();
    const mgr = new ConnectionManager(storage.api, secrets.api, registry);

    await mgr.saveConnection(sampleConfig(), { password: 'pw' });
    await mgr.deleteConnection('conn-1');

    expect(mgr.listConnections()).toEqual([]);
    expect(await mgr.getSecrets('conn-1')).toEqual({});
  });
});
