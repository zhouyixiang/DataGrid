import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ConnectionManager,
  type SecretStorageLike,
  type StorageLike,
} from '../core/connectionManager.js';
import { ConsoleManager } from '../core/consoleManager.js';
import { createDefaultDriverRegistry } from '../drivers/registry.js';

function createMemStorage(): StorageLike {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string, defaultValue: T): T {
      return map.has(key) ? (map.get(key) as T) : defaultValue;
    },
    async update(key: string, value: unknown): Promise<void> {
      map.set(key, value);
    },
  };
}

function createMemSecrets(): SecretStorageLike {
  const map = new Map<string, string>();
  return {
    async get(key: string) {
      return map.get(key);
    },
    async store(key: string, value: string) {
      map.set(key, value);
    },
    async delete(key: string) {
      map.delete(key);
    },
  };
}

describe('ConsoleManager persistent consoles', () => {
  it('creates, reuses, renames, recovers bindings, and deletes consoles', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'datagrid-consoles-'));
    try {
      const storage = createMemStorage();
      const cm = new ConnectionManager(storage, createMemSecrets(), createDefaultDriverRegistry());
      await cm.saveConnection({
        id: 'conn-a',
        name: 'Dev MySQL',
        driver: 'mysql',
        host: '127.0.0.1',
        port: 3306,
        username: 'root',
        defaultDatabase: 'app',
        environment: 'dev',
        readOnly: false,
        ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'agent' },
        ssl: { mode: 'preferred' },
        connectTimeoutMs: 10000,
      });

      const mgr = new ConsoleManager(cm, dir, storage);
      const first = await mgr.createConsole('conn-a', 'app');
      const second = await mgr.createConsole('conn-a', 'analytics');
      expect(path.basename(first)).toBe('console.sql');
      expect(path.basename(second)).toBe('console_1.sql');

      const reused = await mgr.openOrCreateDefaultConsole('conn-a');
      expect(reused).toBe(first);

      const list = await mgr.listConsoles('conn-a');
      expect(list.map((e) => e.fileName)).toEqual(['console.sql', 'console_1.sql']);
      expect(list[1].database).toBe('analytics');

      // Rename preserves binding
      const renamed = await mgr.renameConsole(second, 'reporting');
      expect(path.basename(renamed)).toBe('reporting.sql');
      expect(mgr.resolveBinding(`file://${renamed}`)?.database).toBe('analytics');

      // Path-based inference recovers connectionId even on a fresh manager
      const fresh = new ConsoleManager(cm, dir);
      expect(fresh.resolveBinding(`file://${renamed}`)?.connectionId).toBe('conn-a');

      // Path traversal and separators are rejected in renameConsole
      await expect(mgr.renameConsole(renamed, '../escape.sql')).rejects.toThrow(/Invalid console file name/);
      await expect(mgr.renameConsole(renamed, 'sub/file.sql')).rejects.toThrow(/Invalid console file name/);
      await expect(mgr.renameConsole(renamed, 'sub\\file.sql')).rejects.toThrow(/Invalid console file name/);

      // Handles spaces/special characters in file URIs via pathToFileURL / fileURLToPath
      const spaced = await mgr.renameConsole(renamed, 'my report #1');
      expect(path.basename(spaced)).toBe('my report #1.sql');
      const spacedUri = new URL(`file://${spaced.split('/').map(encodeURIComponent).join('/')}`).toString();
      expect(fresh.resolveBinding(spacedUri)?.connectionId).toBe('conn-a');

      await mgr.deleteConsole(spaced);
      const afterDelete = await mgr.listConsoles('conn-a');
      expect(afterDelete.map((e) => e.fileName)).toEqual(['console.sql']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
