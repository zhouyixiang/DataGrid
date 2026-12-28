import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({}));

import type { ConnectionConfig, DatabaseNode } from '../../shared/models.js';
import { stripSecretsFromConfig } from '../core/connectionManager.js';
import { filterVisibleDatabases } from '../ui/explorerProvider.js';

const dbs: DatabaseNode[] = [
  { name: 'app', isSystem: false },
  { name: 'analytics', isSystem: false },
  { name: 'information_schema', isSystem: true },
  { name: 'mysql', isSystem: true },
];

const baseConn: ConnectionConfig = {
  id: 'c1',
  name: 'Local',
  driver: 'mysql',
  host: '127.0.0.1',
  port: 3306,
  username: 'root',
  environment: 'local',
  readOnly: false,
  ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'agent' },
  ssl: { mode: 'preferred' },
  connectTimeoutMs: 10000,
};

describe('schema visibility filtering', () => {
  it('returns all databases when no filters are configured', () => {
    expect(filterVisibleDatabases(dbs, baseConn).map((d) => d.name)).toEqual([
      'app',
      'analytics',
      'information_schema',
      'mysql',
    ]);
  });

  it('hides system databases when hideSystemDatabases is true', () => {
    expect(
      filterVisibleDatabases(dbs, { ...baseConn, hideSystemDatabases: true }).map((d) => d.name)
    ).toEqual(['app', 'analytics']);
  });

  it('applies explicit visibleDatabases allow-list', () => {
    expect(
      filterVisibleDatabases(dbs, {
        ...baseConn,
        hideSystemDatabases: true,
        visibleDatabases: ['app', 'mysql'],
      }).map((d) => d.name)
    ).toEqual(['app', 'mysql']);
  });

  it('preserves schema filter settings in stripSecretsFromConfig', () => {
    const cleaned = stripSecretsFromConfig({
      ...baseConn,
      hideSystemDatabases: true,
      visibleDatabases: ['app', ' app ', '', 'analytics'],
    });
    expect(cleaned.hideSystemDatabases).toBe(true);
    expect(cleaned.visibleDatabases).toEqual(['app', 'analytics']);
  });
});
