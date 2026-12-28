import { describe, expect, it, vi } from 'vitest';
import {
  OPENSSH_SYNC_GROUP,
  buildConnectionImportPreview,
  exportConnections,
  formatConnectionGroupLabel,
  importConnectionsTransactionally,
  parseConnectionExport,
  parseOpenSshConfig,
  syncOpenSshConfigProfiles,
} from '@/lib/connections/connection-import';
import type { ConnectionProfile } from '@/types';

describe('OpenSSH connection import', () => {
  it('parses aliases, identity files, ports and a ProxyJump', () => {
    const candidates = parseOpenSshConfig(`
      Host api
        HostName api.example.test
        User deploy
        Port 2222
        IdentityFile "C:/Keys/deploy key"
        ProxyJump bastion@jump.example.test:2200
      Host wildcard-*
        User ignored
    `);

    expect(candidates).toEqual([expect.objectContaining({
      name: 'api',
      host: 'api.example.test',
      port: 2222,
      username: 'deploy',
      authMethod: 'key',
      identityFile: 'C:/Keys/deploy key',
      jumpHost: expect.objectContaining({
        host: 'jump.example.test',
        port: 2200,
        username: 'bastion',
      }),
    })]);
  });

  it('flags multi-hop ProxyJump instead of silently changing its meaning', () => {
    expect(parseOpenSshConfig('Host api\n User deploy\n ProxyJump a@one,b@two')[0])
      .toMatchObject({ warnings: ['unsupported-proxy-jump'] });
  });

  it('inherits defaults from Host * blocks, supports Key=Value, isolates Match blocks, and ignores IdentityFile none', () => {
    const candidates = parseOpenSshConfig(`
      Host prod
        HostName=10.0.0.10
        IdentityFile none
      Match host prod
        User should-not-leak
      Host staging
        HostName 10.0.0.20
      Host *
        User root
        Port=2222
        IdentityFile ~/.ssh/id_rsa
    `);

    expect(candidates).toEqual([
      expect.objectContaining({
        name: 'prod',
        host: '10.0.0.10',
        port: 2222,
        username: 'root',
        authMethod: 'password',
        identityFile: undefined,
      }),
      expect.objectContaining({
        name: 'staging',
        host: '10.0.0.20',
        port: 2222,
        username: 'root',
        authMethod: 'key',
        identityFile: '~/.ssh/id_rsa',
      }),
    ]);
  });
});

describe('OpenSSH config sync', () => {
  const makeProfile = (overrides: Partial<ConnectionProfile>): ConnectionProfile => ({
    id: 'profile-1',
    name: 'abu-server',
    host: '47.120.76.178',
    port: 22,
    username: 'root',
    authMethod: 'auto',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });

  it('adds new hosts with auto auth and syncSource, updates regrouped synced hosts, and skips manual conflicts', async () => {
    const hosts = [
      {
        alias: 'synced-regrouped',
        host: '10.0.0.2',
        port: 2200,
        username: 'ops',
        identityFiles: ['~/.ssh/id_rsa'],
      },
      {
        alias: 'synced-unchanged',
        host: '10.0.0.3',
        port: 22,
        username: 'root',
        identityFiles: ['~/.ssh/id_ed25519'],
      },
      {
        alias: 'manual-conflict',
        host: '10.0.0.4',
        port: 22,
        username: 'root',
      },
      {
        alias: 'fresh-host',
        host: '10.0.0.5',
        port: 22,
        username: 'deploy',
        identityFiles: ['~/.ssh/id_rsa'],
      },
    ];

    const existingProfiles: ConnectionProfile[] = [
      makeProfile({
        id: 'p-synced-regrouped',
        name: 'Custom Display Name',
        host: '10.0.0.1',
        port: 22,
        username: 'root',
        authMethod: 'auto',
        group: 'Production',
        syncSource: { kind: 'sshConfig', alias: 'synced-regrouped' },
      }),
      makeProfile({
        id: 'p-synced-unchanged',
        name: 'synced-unchanged',
        host: '10.0.0.3',
        port: 22,
        username: 'root',
        authMethod: 'auto',
        group: OPENSSH_SYNC_GROUP,
        syncSource: { kind: 'sshConfig', alias: 'synced-unchanged', identityFiles: ['~/.ssh/id_ed25519'] },
      }),
      makeProfile({
        id: 'p-removed',
        name: 'removed-box',
        host: '10.0.0.8',
        port: 22,
        username: 'root',
        authMethod: 'auto',
        group: OPENSSH_SYNC_GROUP,
        syncSource: { kind: 'sshConfig', alias: 'removed-box' },
      }),
      makeProfile({
        id: 'p-manual',
        name: 'manual-conflict',
        host: '192.168.1.99',
        port: 22,
        username: 'admin',
        authMethod: 'password',
        group: 'Production',
      }),
    ];

    const addProfile = vi.fn(async (profile) => ({ id: `added-${profile.name}` }));
    const updateProfile = vi.fn(async () => undefined);
    const removeProfile = vi.fn(async () => undefined);

    const result = await syncOpenSshConfigProfiles(hosts, {
      existingProfiles,
      addProfile,
      updateProfile,
      removeProfile,
    });

    expect(result).toEqual({
      addedIds: ['added-fresh-host'],
      updatedIds: ['p-synced-regrouped'],
      unchangedIds: ['p-synced-unchanged'],
      skippedNames: ['manual-conflict'],
      removedAliases: ['removed-box'],
    });
    expect(removeProfile).not.toHaveBeenCalled();
    expect(updateProfile).toHaveBeenCalledWith('p-synced-regrouped', {
      host: '10.0.0.2',
      port: 2200,
      username: 'ops',
      syncSource: { kind: 'sshConfig', alias: 'synced-regrouped', identityFiles: ['~/.ssh/id_rsa'] },
    });
    expect(addProfile).toHaveBeenCalledWith(expect.objectContaining({
      name: 'fresh-host',
      host: '10.0.0.5',
      port: 22,
      username: 'deploy',
      authMethod: 'auto',
      group: OPENSSH_SYNC_GROUP,
      syncSource: { kind: 'sshConfig', alias: 'fresh-host', identityFiles: ['~/.ssh/id_rsa'] },
    }));
  });

  it('rolls back updates and added profiles when a later write fails', async () => {
    const hosts = [
      { alias: 'existing-synced', host: '10.0.0.20', port: 22, username: 'root' },
      { alias: 'added-first', host: '10.0.0.21', port: 22, username: 'root', identityFiles: ['~/.ssh/new_key'] },
      { alias: 'fails-here', host: '10.0.0.22', port: 22, username: 'root' },
    ];

    const existing = makeProfile({
      id: 'p-existing',
      name: 'existing-synced',
      host: '10.0.0.10',
      group: OPENSSH_SYNC_GROUP,
      syncSource: { kind: 'sshConfig', alias: 'existing-synced' },
    });
    const updateProfile = vi.fn(async () => undefined);
    const removeProfile = vi.fn(async () => undefined);
    const addProfile = vi.fn()
      .mockResolvedValueOnce({ id: 'p-added-first' })
      .mockRejectedValueOnce(new Error('db failure'));

    await expect(syncOpenSshConfigProfiles(hosts, {
      existingProfiles: [existing],
      addProfile,
      updateProfile,
      removeProfile,
    })).rejects.toThrow('db failure');

    expect(updateProfile).toHaveBeenNthCalledWith(1, 'p-existing', { host: '10.0.0.20' });
    expect(updateProfile).toHaveBeenNthCalledWith(2, 'p-existing', { host: '10.0.0.10' });
    expect(removeProfile).toHaveBeenCalledWith('p-added-first');
  });

  it('formats canonical OpenSSH sync group with the localized label', () => {
    expect(formatConnectionGroupLabel('SSH Config', 'SSH 配置')).toBe('SSH 配置');
    expect(formatConnectionGroupLabel('Production', 'SSH 配置')).toBe('Production');
    expect(formatConnectionGroupLabel('   ', 'SSH 配置')).toBe('');
  });
});

describe('transactional connection import', () => {
  const candidate = (id: string, identityFile = '~/.ssh/id_ed25519') => ({
    id,
    source: 'openssh' as const,
    name: id,
    host: `${id}.example.test`,
    port: 22,
    username: 'deploy',
    authMethod: 'key' as const,
    identityFile,
    warnings: [],
  });

  it('reuses one imported key when aliases share an IdentityFile', async () => {
    const readTextFile = vi.fn(async () => 'PRIVATE KEY');
    const addKey = vi.fn(async () => ({ id: 'key-1' }));
    const addProfile = vi.fn(async (profile) => ({ id: `profile-${profile.name}` }));

    const result = await importConnectionsTransactionally(
      [candidate('api'), candidate('worker')],
      {
        readTextFile,
        addKey,
        removeKey: vi.fn(),
        addProfile,
        removeProfile: vi.fn(),
      },
    );

    expect(result).toEqual({
      profileIds: ['profile-api', 'profile-worker'],
      keyIds: ['key-1'],
    });
    expect(readTextFile).toHaveBeenCalledTimes(1);
    expect(addKey).toHaveBeenCalledTimes(1);
    expect(addProfile).toHaveBeenNthCalledWith(2, expect.objectContaining({ keychainKeyId: 'key-1' }));
  });

  it('rolls back profiles and keys created before a batch failure', async () => {
    const removeProfile = vi.fn(async () => undefined);
    const removeKey = vi.fn(async () => []);
    const addProfile = vi.fn()
      .mockResolvedValueOnce({ id: 'profile-api' })
      .mockRejectedValueOnce(new Error('database unavailable'));

    await expect(importConnectionsTransactionally(
      [candidate('api'), candidate('worker')],
      {
        readTextFile: vi.fn(async () => 'PRIVATE KEY'),
        addKey: vi.fn(async () => ({ id: 'key-1' })),
        removeKey,
        addProfile,
        removeProfile,
      },
    )).rejects.toThrow('database unavailable');

    expect(removeProfile).toHaveBeenCalledWith('profile-api');
    expect(removeKey).toHaveBeenCalledWith('key-1');
  });
});

describe('ShellSpan connection export', () => {
  const profile = {
    id: 'profile-1',
    name: 'API',
    host: 'api.example.test',
    port: 22,
    username: 'deploy',
    authMethod: 'password' as const,
    password: 'must-not-export',
    keychainKeyId: 'device-only-key-id',
    createdAt: 1,
    updatedAt: 1,
  };

  it('never exports secrets, ids, or device-local key references', () => {
    const exported = exportConnections([{
      ...profile,
      group: 'Production',
      tags: ['api'],
      favorite: true,
      notes: 'api_key=must-redact operational note',
      portForwards: [{
        id: 'forward-database',
        name: 'Database',
        kind: 'local',
        localPort: 15432,
        remoteHost: '127.0.0.1',
        remotePort: 5432,
        autoStart: true,
      }],
    }], '2026-08-23T00:00:00.000Z');
    expect(exported).not.toContain('device-only-key-id');
    expect(exported).not.toContain('profile-1');
    expect(exported).not.toContain('must-redact');
    expect(parseConnectionExport(exported)[0]).toMatchObject({
      group: 'Production',
      tags: ['api'],
      favorite: true,
      notes: 'api_key=[REDACTED] operational note',
      portForwards: [expect.objectContaining({
        id: 'forward-database',
        autoStart: true,
      })],
    });
  });

  it('marks name or endpoint collisions for explicit selection', () => {
    const preview = buildConnectionImportPreview(parseConnectionExport(exportConnections([profile])), [profile]);
    expect(preview[0]?.conflict).toBe(true);
  });

  it('drops a jump host object if it contains a secret-bearing field', () => {
    const imported = parseConnectionExport(JSON.stringify({
      schemaVersion: 3,
      profiles: [{
        name: 'API', host: 'api.test', port: 22, username: 'deploy', authMethod: 'password',
        jumpHost: {
          host: 'jump.test', port: 22, username: 'jump', authMethod: 'password', password: 'secret',
        },
      }],
    }));

    expect(imported[0]?.jumpHost).toBeUndefined();
  });

  it('drops a forwarding rule if it contains an unexpected secret-bearing field', () => {
    const imported = parseConnectionExport(JSON.stringify({
      schemaVersion: 3,
      profiles: [{
        name: 'API',
        host: 'api.test',
        port: 22,
        username: 'deploy',
        authMethod: 'password',
        portForwards: [{
          id: 'forward-1',
          name: 'Database',
          kind: 'local',
          localPort: 15432,
          remoteHost: '127.0.0.1',
          remotePort: 5432,
          autoStart: true,
          password: 'must-not-import',
        }],
      }],
    }));

    expect(imported[0]?.portForwards).toEqual([]);
  });

  it('rejects exports from older schemas', () => {
    for (const schemaVersion of [1, 2]) {
      expect(parseConnectionExport(JSON.stringify({ schemaVersion, profiles: [] }))).toEqual([]);
    }
  });
});

describe('System OpenSSH transport recommendations', () => {
  it('recommends systemOpenSsh and binds alias when ProxyCommand or FIDO2 keys are detected', () => {
    const candidates = parseOpenSshConfig(`
      Host aws-ssm
        HostName i-0abcdef1234567890
        User ec2-user
        ProxyCommand aws ssm start-session --target %h

      Host yubikey-prod
        HostName prod.example.test
        User ops
        IdentityFile ~/.ssh/id_ed25519_sk
        GSSAPIAuthentication yes
    `);

    expect(candidates).toEqual([
      expect.objectContaining({
        name: 'aws-ssm',
        transportMode: 'systemOpenSsh',
        opensshAlias: 'aws-ssm',
        authMethod: 'auto',
        identityFile: undefined,
        compatibilityReasons: ['proxy-command'],
      }),
      expect.objectContaining({
        name: 'yubikey-prod',
        transportMode: 'systemOpenSsh',
        opensshAlias: 'yubikey-prod',
        authMethod: 'auto',
        identityFile: undefined,
        compatibilityReasons: expect.arrayContaining(['gssapi-auth', 'hardware-security-key']),
      }),
    ]);
  });

  it('syncs hosts recommended for systemOpenSsh with bound opensshAlias', async () => {
    const addProfile = vi.fn(async () => ({ id: 'synced-openssh-1' }));
    const result = await syncOpenSshConfigProfiles(
      [
        {
          alias: 'corp-tunnel',
          host: 'internal.corp.test',
          port: 22,
          username: 'alice',
          recommendedTransport: 'systemOpenSsh',
          compatibilityReasons: ['proxy-command'],
        },
      ],
      {
        existingProfiles: [],
        addProfile,
        updateProfile: vi.fn(async () => {}),
        removeProfile: vi.fn(async () => {}),
      },
    );

    expect(result.addedIds).toEqual(['synced-openssh-1']);
    expect(addProfile).toHaveBeenCalledWith(expect.objectContaining({
      name: 'corp-tunnel',
      transportMode: 'systemOpenSsh',
      opensshAlias: 'corp-tunnel',
      authMethod: 'auto',
    }));
  });
});
