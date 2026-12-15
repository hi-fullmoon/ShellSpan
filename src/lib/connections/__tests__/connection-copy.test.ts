import { describe, expect, it } from 'vitest';
import type { ConnectionProfile } from '@/types';
import {
  formatConnectionAddress,
  formatConnectionHost,
  formatConnectionSshCommand,
  formatConnectionSummary,
} from '../connection-copy';

function makeProfile(overrides: Partial<ConnectionProfile> = {}): ConnectionProfile {
  return {
    id: 'conn-1',
    name: 'Prod API',
    host: '172.16.0.102',
    port: 22,
    username: 'xhlis',
    authMethod: 'password',
    password: 'super-secret-password',
    privateKeyData: '-----BEGIN OPENSSH PRIVATE KEY-----',
    passphrase: 'secret-passphrase',
    keychainKeyId: 'keychain-secret-id',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('connection-copy', () => {
  it('formats host and address including IPv6 hosts', () => {
    expect(formatConnectionHost(makeProfile({ host: '  172.16.0.102  ' }))).toBe('172.16.0.102');
    expect(formatConnectionAddress(makeProfile())).toBe('xhlis@172.16.0.102:22');
    expect(formatConnectionAddress(makeProfile({ host: '2001:db8::1', port: 2222 }))).toBe('xhlis@[2001:db8::1]:2222');
  });

  it('formats SSH commands with optional custom port, jump host, and safe quoting', () => {
    expect(formatConnectionSshCommand(makeProfile())).toBe('ssh xhlis@172.16.0.102');
    expect(formatConnectionSshCommand(makeProfile({ port: 2222 }))).toBe('ssh -p 2222 xhlis@172.16.0.102');
    expect(
      formatConnectionSshCommand(
        makeProfile({
          port: 2200,
          jumpHost: {
            host: 'bastion.example.com',
            port: 2222,
            username: 'ops',
            authMethod: 'key',
            password: 'jump-secret-password',
          },
        }),
      ),
    ).toBe('ssh -J ops@bastion.example.com:2222 -p 2200 xhlis@172.16.0.102');
    expect(
      formatConnectionSshCommand(
        makeProfile({
          username: 'dev user',
          host: 'example.com',
        }),
      ),
    ).toBe("ssh 'dev user@example.com'");
  });

  it('formats a non-sensitive summary without exposing passwords, keys, or passphrases', () => {
    const summary = formatConnectionSummary(
      makeProfile({
        port: 2222,
        group: 'work',
        tags: ['prod', 'api'],
        notes: 'Primary node',
        jumpHost: {
          host: 'bastion.example.com',
          port: 22,
          username: 'ops',
          authMethod: 'key',
          password: 'jump-secret-password',
          passphrase: 'jump-secret-passphrase',
        },
      }),
      {
        name: 'Name',
        host: 'Host',
        port: 'Port',
        username: 'Username',
        address: 'Address',
        sshCommand: 'SSH Command',
        auth: 'Auth',
        authValue: 'Password',
        jumpHost: 'Jump Host',
        group: 'Group',
        groupValue: 'work',
        tags: 'Tags',
        notes: 'Notes',
      },
    );

    expect(summary).toBe([
      'Name: Prod API',
      'Host: 172.16.0.102',
      'Port: 2222',
      'Username: xhlis',
      'Address: xhlis@172.16.0.102:2222',
      'SSH Command: ssh -J ops@bastion.example.com -p 2222 xhlis@172.16.0.102',
      'Auth: Password',
      'Jump Host: ops@bastion.example.com',
      'Group: work',
      'Tags: prod, api',
      'Notes: Primary node',
    ].join('\n'));
    expect(summary).not.toContain('super-secret-password');
    expect(summary).not.toContain('OPENSSH PRIVATE KEY');
    expect(summary).not.toContain('secret-passphrase');
    expect(summary).not.toContain('keychain-secret-id');
    expect(summary).not.toContain('jump-secret');
  });
});
