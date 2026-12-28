import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { Client as SshClient, type ConnectConfig } from 'ssh2';
import type { ConnectionSecrets, SshTunnelConfig } from '../../shared/models.js';

export interface ActiveSshTunnel {
  readonly localHost: string;
  readonly localPort: number;
  isAlive?(): boolean;
  close(): Promise<void>;
}

export function expandHomePath(filePath: string): string {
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

export async function buildSshConnectConfig(
  ssh: SshTunnelConfig,
  secrets: ConnectionSecrets,
  timeoutMs: number
): Promise<ConnectConfig> {
  if (!ssh.host.trim()) {
    throw new Error('SSH host is required when SSH tunneling is enabled.');
  }
  if (!ssh.username.trim()) {
    throw new Error('SSH username is required when SSH tunneling is enabled.');
  }
  if (!Number.isInteger(ssh.port) || ssh.port < 1 || ssh.port > 65535) {
    throw new Error(`Invalid SSH port: ${ssh.port}`);
  }

  const config: ConnectConfig = {
    host: ssh.host.trim(),
    port: ssh.port,
    username: ssh.username.trim(),
    readyTimeout: timeoutMs,
    keepaliveInterval: 15000,
    keepaliveCountMax: 3,
  };

  if (ssh.authMethod === 'password') {
    config.password = secrets.sshPassword ?? '';
  } else if (ssh.authMethod === 'privateKey') {
    const keyPath = ssh.privateKeyPath?.trim();
    if (!keyPath) {
      throw new Error('SSH private key path is required for private key authentication.');
    }
    const expanded = expandHomePath(keyPath);
    try {
      config.privateKey = await readFile(expanded);
    } catch (err) {
      throw new Error(
        `Failed to read SSH private key at "${expanded}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (secrets.sshPassphrase) {
      config.passphrase = secrets.sshPassphrase;
    }
  } else if (ssh.authMethod === 'agent') {
    const agentSock =
      process.env.SSH_AUTH_SOCK ||
      (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
    if (!agentSock) {
      throw new Error('SSH agent authentication requires SSH_AUTH_SOCK to be set in your environment.');
    }
    config.agent = agentSock;
  }

  return config;
}

/**
 * Opens an SSH tunnel forwarding an ephemeral local port (`127.0.0.1:<port>`)
 * to `<remoteHost>:<remotePort>`. Because it exposes a real local TCP socket,
 * database drivers, table transfer streams, and CLI tools (`mysqldump`/`mysql`)
 * all work through the tunnel seamlessly.
 */
export async function openSshTunnel(
  ssh: SshTunnelConfig,
  secrets: ConnectionSecrets,
  remoteHost: string,
  remotePort: number,
  timeoutMs = 15000,
  onUnexpectedClose?: () => void
): Promise<ActiveSshTunnel> {
  const connectConfig = await buildSshConnectConfig(ssh, secrets, timeoutMs);
  const sshClient = new SshClient();

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const onReady = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      sshClient.end();
      reject(new Error(`SSH connection failed: ${err.message}`));
    };
    const onClose = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new Error('SSH connection closed before becoming ready.'));
    };
    const cleanup = () => {
      sshClient.off('ready', onReady);
      sshClient.off('error', onError);
      sshClient.off('close', onClose);
    };

    sshClient.once('ready', onReady);
    sshClient.once('error', onError);
    sshClient.once('close', onClose);
    sshClient.connect(connectConfig);
  });

  const activeSockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));

    const srcAddr = socket.remoteAddress ?? '127.0.0.1';
    const srcPort = socket.remotePort ?? 0;

    sshClient.forwardOut(srcAddr, srcPort, remoteHost, remotePort, (err, stream) => {
      if (err) {
        socket.destroy(err);
        return;
      }
      socket.pipe(stream).pipe(socket);
      socket.on('error', () => stream.destroy());
      stream.on('error', () => socket.destroy());
      stream.on('close', () => socket.destroy());
    });
  });

  const localPort = await new Promise<number>((resolve, reject) => {
    server.once('error', (err) => {
      sshClient.end();
      reject(new Error(`Failed to bind local SSH tunnel port: ${err.message}`));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        sshClient.end();
        reject(new Error('Failed to determine local SSH tunnel port.'));
        return;
      }
      resolve(addr.port);
    });
  });

  let closed = false;
  const closeTunnel = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    for (const socket of activeSockets) {
      socket.destroy();
    }
    activeSockets.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    sshClient.end();
  };

  const handleRemoteDrop = () => {
    if (closed) {
      return;
    }
    void closeTunnel().finally(() => {
      onUnexpectedClose?.();
    });
  };
  sshClient.on('close', handleRemoteDrop);
  sshClient.on('end', handleRemoteDrop);
  sshClient.on('error', handleRemoteDrop);

  return {
    localHost: '127.0.0.1',
    localPort,
    isAlive(): boolean {
      return !closed;
    },
    close: closeTunnel,
  };
}
