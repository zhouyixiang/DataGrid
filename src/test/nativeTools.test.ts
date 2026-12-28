import { describe, expect, it } from 'vitest';
import type { ConnectionConfig } from '../../shared/models.js';
import {
  buildMysqldumpArgs,
  buildMysqlImportArgs,
  formatCommandPreview,
} from '../core/nativeTools.js';

const conn: ConnectionConfig = {
  id: 'c1',
  name: 'Prod',
  driver: 'mysql',
  host: 'db.internal',
  port: 3306,
  username: 'admin',
  environment: 'prod',
  readOnly: false,
  ssh: { enabled: true, host: 'bastion', port: 22, username: 'ops', authMethod: 'agent' },
  ssl: { mode: 'preferred' },
  connectTimeoutMs: 10000,
};

describe('nativeTools', () => {
  it('builds mysqldump args without putting any password in argv', () => {
    const args = buildMysqldumpArgs(
      conn,
      { host: '127.0.0.1', port: 54321 },
      {
        database: 'app_db',
        tables: ['users', 'orders'],
        mode: 'structure_only',
        singleTransaction: true,
        routines: true,
        triggers: true,
        events: false,
        addDropTable: true,
        hexBlob: true,
        disableGtidPurged: true,
        gzip: false,
        extraArgs: '--skip-comments --where="id > 1"',
      }
    );

    expect(args).toContain('-h127.0.0.1');
    expect(args).toContain('-P54321');
    expect(args).toContain('-uadmin');
    expect(args).toContain('--no-data');
    expect(args).toContain('--single-transaction');
    expect(args).toContain('--routines');
    expect(args).toContain('--triggers');
    expect(args).not.toContain('--events');
    expect(args).toContain('--set-gtid-purged=OFF');
    expect(args).toContain('--ssl-mode=PREFERRED');
    expect(args).toContain('--where=id > 1');
    expect(args.slice(-4)).toEqual(['--', 'app_db', 'users', 'orders']);
    expect(args.some((a) => a.startsWith('-p') || a.includes('password'))).toBe(false);
  });

  it('omits --set-gtid-purged=OFF for MariaDB flavor and maps disabled SSL to --skip-ssl', () => {
    const args = buildMysqldumpArgs(
      { ...conn, ssl: { mode: 'disabled' } },
      { host: '127.0.0.1', port: 3306 },
      {
        database: 'app_db',
        tables: [],
        mode: 'structure_and_data',
        singleTransaction: true,
        routines: false,
        triggers: false,
        events: false,
        addDropTable: false,
        hexBlob: false,
        disableGtidPurged: true,
        gzip: false,
        extraArgs: '',
      },
      'mariadb'
    );
    expect(args).not.toContain('--set-gtid-purged=OFF');
    expect(args).toContain('--skip-ssl');
    expect(args.slice(-2)).toEqual(['--', 'app_db']);
  });

  it('rejects null bytes in database or table names', () => {
    expect(() =>
      buildMysqldumpArgs(
        conn,
        { host: '127.0.0.1', port: 3306 },
        {
          database: 'app\0db',
          tables: [],
          mode: 'data_only',
          singleTransaction: false,
          routines: false,
          triggers: false,
          events: false,
          addDropTable: false,
          hexBlob: false,
          disableGtidPurged: false,
          gzip: false,
          extraArgs: '',
        }
      )
    ).toThrow(/null byte/i);
  });

  it('builds mysql import args cleanly without password in argv', () => {
    const args = buildMysqlImportArgs(
      conn,
      { host: '127.0.0.1', port: 54321 },
      {
        database: 'app_db',
        force: true,
        charset: 'utf8mb4',
        extraArgs: '',
      }
    );
    expect(args).toEqual([
      '-h127.0.0.1',
      '-P54321',
      '-uadmin',
      '--ssl-mode=PREFERRED',
      '--force',
      '--default-character-set=utf8mb4',
      '--',
      'app_db',
    ]);
  });

  it('quotes arguments containing spaces in command preview', () => {
    const preview = formatCommandPreview('/usr/bin/mysqldump', ['-h127.0.0.1', '--where=id > 1']);
    expect(preview).toBe('/usr/bin/mysqldump -h127.0.0.1 "--where=id > 1"');
  });
});
