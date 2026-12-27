import { describe, expect, it } from 'vitest';
import { createDefaultDriverRegistry, DriverRegistry } from '../drivers/registry.js';
import type { DriverId } from '../../shared/models.js';

describe('DriverRegistry', () => {
  it('registers MySQL by default with expected capabilities', () => {
    const registry = createDefaultDriverRegistry();
    expect(registry.has('mysql')).toBe(true);

    const descriptors = registry.listDescriptors();
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0]).toMatchObject({
      id: 'mysql',
      displayName: 'MySQL',
      defaultPort: 3306,
      capabilities: {
        supportsSshTunnel: true,
        supportsNativeDumpTools: true,
        supportsQueryCancel: true,
        supportsTransactions: true,
      },
    });
  });

  it('throws on unknown driver id', () => {
    const registry = new DriverRegistry();
    expect(() => registry.get('postgres' as DriverId)).toThrow(/Unsupported database driver/i);
  });
});
