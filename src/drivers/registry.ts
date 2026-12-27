import type { DriverDescriptor, DriverId } from '../../shared/models.js';
import type { IDatabaseDriver } from './types.js';
import { MySqlDriver } from './mysql/mysqlDriver.js';

export class DriverRegistry {
  private readonly drivers = new Map<DriverId, IDatabaseDriver>();

  register(driver: IDatabaseDriver): void {
    this.drivers.set(driver.descriptor.id, driver);
  }

  has(id: DriverId): boolean {
    return this.drivers.has(id);
  }

  get(id: DriverId): IDatabaseDriver {
    const driver = this.drivers.get(id);
    if (!driver) {
      throw new Error(`Unsupported database driver: "${id}"`);
    }
    return driver;
  }

  listDescriptors(): DriverDescriptor[] {
    return Array.from(this.drivers.values(), (d) => d.descriptor);
  }
}

export function createDefaultDriverRegistry(): DriverRegistry {
  const registry = new DriverRegistry();
  registry.register(new MySqlDriver());
  return registry;
}
