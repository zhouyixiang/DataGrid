import { describe, expect, it } from 'vitest';
import type { ResolvedConnectionConfig, SslMode } from '../../shared/models.js';
import { buildConnectionOptions } from '../drivers/mysql/mysqlDriver.js';

function makeResolved(
  mode: SslMode,
  allowPublicKeyRetrieval?: boolean
): ResolvedConnectionConfig {
  return {
    config: {
      id: 'conn-test',
      name: 'Test',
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
      ssl: {
        mode,
        allowPublicKeyRetrieval,
      },
      connectTimeoutMs: 10000,
    },
    secrets: { password: 'pw' },
  };
}

describe('buildConnectionOptions', () => {
  it('sets ssl to undefined when mode is disabled', async () => {
    const opts = await buildConnectionOptions(makeResolved('disabled'));
    expect(opts.ssl).toBeUndefined();
    expect(opts.allowPublicKeyRetrieval).toBe(false);
  });

  it('enables TLS without strict cert verification for preferred and required modes', async () => {
    const preferred = await buildConnectionOptions(makeResolved('preferred'));
    expect(preferred.ssl).toEqual({ rejectUnauthorized: false });

    const required = await buildConnectionOptions(makeResolved('required'));
    expect(required.ssl).toEqual({ rejectUnauthorized: false });
  });

  it('distinguishes verify_ca (CA only) from verify_identity (CA + hostname)', async () => {
    const verifyCa = await buildConnectionOptions(makeResolved('verify_ca'));
    expect(verifyCa.ssl).toMatchObject({ rejectUnauthorized: true });
    expect(
      typeof (verifyCa.ssl as { checkServerIdentity?: unknown }).checkServerIdentity
    ).toBe('function');

    const verifyId = await buildConnectionOptions(makeResolved('verify_identity'));
    expect(verifyId.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('forwards allowPublicKeyRetrieval to mysql2 options', async () => {
    const opts = await buildConnectionOptions(makeResolved('disabled', true));
    expect(opts.allowPublicKeyRetrieval).toBe(true);
  });
});
