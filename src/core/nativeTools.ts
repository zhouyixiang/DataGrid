import { spawn } from 'node:child_process';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { createGunzip, createGzip } from 'node:zlib';
import type {
  ConnectionConfig,
  MysqldumpOptions,
  MysqlImportOptions,
} from '../../shared/models.js';

export type DumpBinaryFlavor = 'mysql' | 'mariadb';

const flavorCache = new Map<string, DumpBinaryFlavor>();

function assertNoNullByte(value: string, label: string): void {
  if (value.includes('\0')) {
    throw new Error(`Invalid ${label}: contains null byte.`);
  }
}

function expandHome(filePath: string): string {
  const trimmed = filePath.trim();
  const home = homedir();
  if (trimmed === '~') {
    return home;
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) {
      return false;
    }
    await access(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function buildChildEnv(password: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (password.length > 0) {
    env.MYSQL_PWD = password;
  } else {
    delete env.MYSQL_PWD;
  }
  return env;
}

function buildSslCliArgs(config: ConnectionConfig, flavor: DumpBinaryFlavor): string[] {
  const ssl = config.ssl;
  const args: string[] = [];

  if (ssl.mode === 'disabled') {
    args.push(flavor === 'mariadb' ? '--skip-ssl' : '--ssl-mode=DISABLED');
    return args;
  }

  if (flavor !== 'mariadb') {
    const modeMap: Record<Exclude<ConnectionConfig['ssl']['mode'], 'disabled'>, string> = {
      preferred: 'PREFERRED',
      required: 'REQUIRED',
      verify_ca: 'VERIFY_CA',
      verify_identity: 'VERIFY_IDENTITY',
    };
    args.push(`--ssl-mode=${modeMap[ssl.mode]}`);
  }

  if (ssl.caPath?.trim()) {
    assertNoNullByte(ssl.caPath, 'SSL CA path');
    args.push(`--ssl-ca=${expandHome(ssl.caPath)}`);
  }
  if (ssl.certPath?.trim()) {
    assertNoNullByte(ssl.certPath, 'SSL cert path');
    args.push(`--ssl-cert=${expandHome(ssl.certPath)}`);
  }
  if (ssl.keyPath?.trim()) {
    assertNoNullByte(ssl.keyPath, 'SSL key path');
    args.push(`--ssl-key=${expandHome(ssl.keyPath)}`);
  }
  return args;
}

export async function detectDumpFlavor(binaryPath: string): Promise<DumpBinaryFlavor> {
  const cached = flavorCache.get(binaryPath);
  if (cached) {
    return cached;
  }

  const flavor = await new Promise<DumpBinaryFlavor>((resolve) => {
    let output = '';
    const child = spawn(binaryPath, ['--version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve('mysql');
    }, 3000);
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve('mysql');
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(/mariadb/i.test(output) ? 'mariadb' : 'mysql');
    });
  });

  flavorCache.set(binaryPath, flavor);
  return flavor;
}

export async function detectBinary(configuredPath: string, binaryName: string): Promise<string | null> {
  const custom = configuredPath.trim();
  if (custom) {
    const expanded = expandHome(custom);
    return (await isExecutableFile(expanded)) ? expanded : null;
  }

  const envPath = process.env.PATH ?? '';
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
    dirs.push(
      path.join(programFiles, 'MySQL', 'MySQL Server 8.4', 'bin'),
      path.join(programFiles, 'MySQL', 'MySQL Server 8.0', 'bin'),
      path.join(programFiles, 'MySQL', 'MySQL Workbench 8.0 CE')
    );
  }
  const extCandidates = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];

  for (const dir of dirs) {
    for (const ext of extCandidates) {
      const candidate = path.join(dir, `${binaryName}${ext}`);
      if (await isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function splitExtraArgs(extra: string): string[] {
  const trimmed = extra.trim();
  if (!trimmed) {
    return [];
  }
  const args: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) {
    args.push(current);
  }
  return args;
}

/**
 * Builds mysqldump CLI arguments. Passwords are NEVER included in argv;
 * they are passed strictly via `env.MYSQL_PWD` at spawn time.
 */
export function buildMysqldumpArgs(
  config: ConnectionConfig,
  endpoint: { host: string; port: number },
  options: MysqldumpOptions,
  flavor: DumpBinaryFlavor = 'mysql'
): string[] {
  assertNoNullByte(options.database, 'database name');
  assertNoNullByte(options.extraArgs, 'extra arguments');
  for (const tbl of options.tables) {
    assertNoNullByte(tbl, 'table name');
  }

  const args: string[] = [
    `-h${endpoint.host}`,
    `-P${endpoint.port}`,
    `-u${config.username}`,
    ...buildSslCliArgs(config, flavor),
  ];

  if (options.mode === 'structure_only') {
    args.push('--no-data');
  } else if (options.mode === 'data_only') {
    args.push('--no-create-info');
  }

  if (options.singleTransaction) args.push('--single-transaction');
  if (options.routines) args.push('--routines');
  if (options.triggers) args.push('--triggers');
  if (options.events) args.push('--events');
  if (options.addDropTable) args.push('--add-drop-table');
  if (options.hexBlob) args.push('--hex-blob');
  if (options.disableGtidPurged && flavor !== 'mariadb') {
    args.push('--set-gtid-purged=OFF');
  }

  args.push(...splitExtraArgs(options.extraArgs));
  args.push('--', options.database);

  for (const tbl of options.tables) {
    if (tbl.trim()) {
      args.push(tbl.trim());
    }
  }
  return args;
}

/**
 * Builds mysql import CLI arguments. Passwords are NEVER included in argv;
 * they are passed strictly via `env.MYSQL_PWD` at spawn time.
 */
export function buildMysqlImportArgs(
  config: ConnectionConfig,
  endpoint: { host: string; port: number },
  options: MysqlImportOptions,
  flavor: DumpBinaryFlavor = 'mysql'
): string[] {
  assertNoNullByte(options.database, 'database name');
  assertNoNullByte(options.extraArgs, 'extra arguments');

  const args: string[] = [
    `-h${endpoint.host}`,
    `-P${endpoint.port}`,
    `-u${config.username}`,
    ...buildSslCliArgs(config, flavor),
  ];

  if (options.force) args.push('--force');
  if (options.charset.trim()) {
    assertNoNullByte(options.charset, 'charset');
    args.push(`--default-character-set=${options.charset.trim()}`);
  }
  args.push(...splitExtraArgs(options.extraArgs));
  args.push('--', options.database);
  return args;
}

export function formatCommandPreview(binary: string, args: string[]): string {
  const quote = (token: string) =>
    /[\s"'`$\\]/.test(token) ? `"${token.replace(/(["\\$`])/g, '\\$1')}"` : token;
  return [quote(binary), ...args.map(quote)].join(' ');
}

export async function runMysqldump(
  binary: string,
  args: string[],
  password: string,
  outputPath: string,
  gzip: boolean,
  onLog: (line: string) => void,
  signal?: AbortSignal
): Promise<{ outputPath: string; bytesWritten: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      env: buildChildEnv(password),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const outFile = createWriteStream(outputPath);
    let bytesWritten = 0;

    if (gzip) {
      const gz = createGzip();
      child.stdout.on('data', (chunk: Buffer) => {
        bytesWritten += chunk.byteLength;
      });
      child.stdout.pipe(gz).pipe(outFile);
      gz.on('error', (err) => reject(err));
    } else {
      child.stdout.on('data', (chunk: Buffer) => {
        bytesWritten += chunk.byteLength;
      });
      child.stdout.pipe(outFile);
    }

    let stderrText = '';
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderrText += text;
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) onLog(line);
      }
    });

    const onAbort = () => {
      child.kill('SIGTERM');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let exitCode: number | null = null;
    let streamClosed = false;
    const maybeFinish = () => {
      if (exitCode === null || !streamClosed) return;
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(new Error('mysqldump cancelled.'));
      } else if (exitCode === 0) {
        resolve({ outputPath, bytesWritten });
      } else {
        reject(new Error(stderrText.trim() || `mysqldump exited with code ${exitCode}`));
      }
    };

    outFile.on('close', () => {
      streamClosed = true;
      maybeFinish();
    });
    outFile.on('error', (err) => {
      child.kill('SIGTERM');
      reject(err);
    });
    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      exitCode = code ?? 1;
      maybeFinish();
    });
  });
}

export async function runMysqlImport(
  binary: string,
  args: string[],
  password: string,
  inputPath: string,
  onProgress: (bytesRead: number, totalBytes: number) => void,
  onLog: (line: string) => void,
  signal?: AbortSignal
): Promise<{ bytesRead: number; totalBytes: number }> {
  const info = await stat(inputPath);
  const totalBytes = info.size;
  const isGzip = inputPath.toLowerCase().endsWith('.gz');

  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      env: buildChildEnv(password),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const inFile = createReadStream(inputPath);
    let bytesRead = 0;
    inFile.on('data', (chunk: Buffer | string) => {
      bytesRead += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
      onProgress(bytesRead, totalBytes);
    });

    if (isGzip) {
      const gunzip = createGunzip();
      inFile.pipe(gunzip).pipe(child.stdin);
      gunzip.on('error', (err) => {
        child.kill('SIGTERM');
        reject(err);
      });
    } else {
      inFile.pipe(child.stdin);
    }

    child.stdin.on('error', () => undefined);
    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) onLog(text);
    });

    let stderrText = '';
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderrText += text;
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) onLog(line);
      }
    });

    const onAbort = () => {
      inFile.destroy();
      child.kill('SIGTERM');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(new Error('Import cancelled.'));
      } else if (code === 0) {
        onProgress(totalBytes, totalBytes);
        resolve({ bytesRead, totalBytes });
      } else {
        reject(new Error(stderrText.trim() || `mysql exited with code ${code}`));
      }
    });
  });
}
