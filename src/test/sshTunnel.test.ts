import { describe, expect, it } from 'vitest';
import { buildSshConnectConfig, expandHomePath } from '../core/sshTunnel.js';

describe('sshTunnel', () => {
  it('expands leading ~ paths using HOME', () => {
    const home = process.env.HOME ?? '/home/test';
    expect(expandHomePath('~')).toBe(home);
    expect(expandHomePath('~/.ssh/id_ed25519')).toBe(`${home}/.ssh/id_ed25519`);
    expect(expandHomePath('/etc/ssh/key')).toBe('/etc/ssh/key');
  });

  it('rejects empty SSH host', async () => {
    await expect(
      buildSshConnectConfig(
        {
          enabled: true,
          host: '   ',
          port: 22,
          username: 'ubuntu',
          authMethod: 'password',
        },
        {},
        5000
      )
    ).rejects.toThrow(/SSH host is required/i);
  });

  it('rejects empty SSH username', async () => {
    await expect(
      buildSshConnectConfig(
        {
          enabled: true,
          host: 'bastion.example.com',
          port: 22,
          username: '',
          authMethod: 'password',
        },
        {},
        5000
      )
    ).rejects.toThrow(/SSH username is required/i);
  });

  it('rejects invalid SSH port', async () => {
    await expect(
      buildSshConnectConfig(
        {
          enabled: true,
          host: 'bastion.example.com',
          port: 70000,
          username: 'ubuntu',
          authMethod: 'password',
        },
        {},
        5000
      )
    ).rejects.toThrow(/Invalid SSH port/i);
  });

  it('rejects private key auth without a key path', async () => {
    await expect(
      buildSshConnectConfig(
        {
          enabled: true,
          host: 'bastion.example.com',
          port: 22,
          username: 'ubuntu',
          authMethod: 'privateKey',
        },
        {},
        5000
      )
    ).rejects.toThrow(/private key path is required/i);
  });

  it('builds password config cleanly', async () => {
    const cfg = await buildSshConnectConfig(
      {
        enabled: true,
        host: 'bastion.example.com',
        port: 2222,
        username: 'ops',
        authMethod: 'password',
      },
      { sshPassword: 'secret' },
      8000
    );
    expect(cfg.host).toBe('bastion.example.com');
    expect(cfg.port).toBe(2222);
    expect(cfg.username).toBe('ops');
    expect(cfg.password).toBe('secret');
    expect(cfg.readyTimeout).toBe(8000);
  });
});
