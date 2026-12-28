import { describe, expect, it } from 'vitest';
import type { ConnectionManager } from '../core/connectionManager.js';
import { MetadataCache } from '../core/metadataCache.js';
import type { IDbSession } from '../drivers/types.js';

describe('MetadataCache', () => {
  it('deduplicates concurrent in-flight requests and caches results until TTL expires', async () => {
    let calls = 0;
    const listeners = new Set<() => void>();
    let connected = true;

    const session = {
      async listTables() {
        calls++;
        await new Promise((r) => setTimeout(r, 15));
        return [{ database: 'app', name: 'users' }];
      },
    } as unknown as IDbSession;

    const cm = {
      onDidChange(listener: () => void) {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
      isConnected: () => connected,
      getSession: () => (connected ? session : undefined),
    } as unknown as ConnectionManager;

    const cache = new MetadataCache(cm, 30);
    const [a, b, c] = await Promise.all([
      cache.getTables('c1', 'app'),
      cache.getTables('c1', 'app'),
      cache.getTables('c1', 'app'),
    ]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);
    expect(b).toEqual(c);

    // Within TTL: served from cache
    await cache.getTables('c1', 'app');
    expect(calls).toBe(1);

    // After TTL: re-fetched
    await new Promise((r) => setTimeout(r, 40));
    await cache.getTables('c1', 'app');
    expect(calls).toBe(2);

    // Auto-invalidate on disconnect
    connected = false;
    for (const fn of listeners) fn();
    expect(cache.listCachedObjects('c1')).toEqual([]);
    cache.dispose();
  });
});
