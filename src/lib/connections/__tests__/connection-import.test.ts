import { describe, expect, it, vi } from 'vitest';
import {
  OPENSSH_SYNC_GROUP,
  buildConnectionImportPreview,
  exportConnections,
  formatConnectionGroupLabel,
  importConnectionsTransactionally,
  isOpenSshConfigNotFoundError,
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
    authMethod: 'password',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });

  it('adds new hosts into ~/.ssh/config group, updates synced hosts, skips manual conflicts, and reuses existing keys', async () => {
    const candidates = parseOpenSshConfig(`
      Host synced-updated
        HostName 10.0.0.2
        User ops
        Port 2200
        IdentityFile ~/.ssh/id_rsa
      Host synced-unchanged
        HostName 10.0.0.3
        User root
        IdentityFile ~/.ssh/id_rsa
      Host manual-conflict
        HostName 10.0.0.4
        User root
      Host fresh-host
        HostName 10.0.0.5
        User deploy
        IdentityFile ~/.ssh/id_rsa
    `);

    const existingProfiles: ConnectionProfile[] = [
      makeProfile({
        id: 'p-synced-updated',
        name: 'synced-updated',
        host: '10.0.0.1',
        port: 22,
        username: 'root',
        authMethod: 'password',
        group: OPENSSH_SYNC_GROUP,
      }),
      makeProfile({
        id: 'p-synced-unchanged',
        name: 'synced-unchanged',
        host: '10.0.0.3',
        port: 22,
        username: 'root',
        authMethod: 'key',
        keychainKeyId: 'key-existing',
        group: OPENSSH_SYNC_GROUP,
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

    const addKey = vi.fn(async () => ({ id: 'key-new' }));
    const addProfile = vi.fn(async (profile) => ({ id: `added-${profile.name}` }));
    const updateProfile = vi.fn(async () => undefined);

    const result = await syncOpenSshConfigProfiles(candidates, {
      existingProfiles,
      existingKeys: [{ id: 'key-existing', label: 'id_rsa', kind: 'keyFile' }],
      getKey: vi.fn(async (id) => (id === 'key-existing' ? { id, privateKey: 'RSA KEY' } : undefined)),
      readTextFile: vi.fn(async () => 'RSA KEY'),
      addKey,
      removeKey: vi.fn(),
      addProfile,
      updateProfile,
      removeProfile: vi.fn(),
    });

    expect(result).toEqual({
      addedIds: ['added-fresh-host'],
      updatedIds: ['p-synced-updated'],
      unchangedIds: ['p-synced-unchanged'],
      skippedNames: ['manual-conflict'],
      keyIds: [],
      missingIdentityFiles: [],
    });
    expect(addKey).not.toHaveBeenCalled();
    expect(updateProfile).toHaveBeenCalledWith('p-synced-updated', {
      host: '10.0.0.2',
      port: 2200,
      username: 'ops',
      authMethod: 'key',
      keychainKeyId: 'key-existing',
    });
    expect(addProfile).toHaveBeenCalledWith(expect.objectContaining({
      name: 'fresh-host',
      host: '10.0.0.5',
      port: 22,
      username: 'deploy',
      authMethod: 'key',
      keychainKeyId: 'key-existing',
      group: OPENSSH_SYNC_GROUP,
    }));
  });

  it('continues syncing hosts when an IdentityFile cannot be read', async () => {
    const candidates = parseOpenSshConfig(`
      Host missing-key-host
        HostName 10.0.0.9
        User root
        IdentityFile ~/.ssh/deleted_key
    `);
    const addProfile = vi.fn(async () => ({ id: 'added-missing-key-host' }));
    const onIdentityFileError = vi.fn();

    const result = await syncOpenSshConfigProfiles(candidates, {
      existingProfiles: [],
      existingKeys: [],
      getKey: vi.fn(async () => undefined),
      readTextFile: vi.fn(async () => { throw new Error('No such file or directory'); }),
      addKey: vi.fn(async () => ({ id: 'key-1' })),
      removeKey: vi.fn(),
      addProfile,
      updateProfile: vi.fn(async () => undefined),
      removeProfile: vi.fn(),
      onIdentityFileError,
    });

    expect(result.addedIds).toEqual(['added-missing-key-host']);
    expect(result.missingIdentityFiles).toEqual(['~/.ssh/deleted_key']);
    expect(onIdentityFileError).toHaveBeenCalledTimes(1);
    expect(addProfile).toHaveBeenCalledWith(expect.objectContaining({
      name: 'missing-key-host',
      authMethod: 'key',
      keychainKeyId: undefined,
      group: OPENSSH_SYNC_GROUP,
    }));
  });

  it('rolls back updates, added profiles, and created keys when a later write fails', async () => {
    const candidates = parseOpenSshConfig(`
      Host existing-synced
        HostName 10.0.0.20
        User root
      Host added-first
        HostName 10.0.0.21
        User root
        IdentityFile ~/.ssh/new_key
      Host fails-here
        HostName 10.0.0.22
        User root
    `);

    const existing = makeProfile({
      id: 'p-existing',
      name: 'existing-synced',
      host: '10.0.0.10',
      group: OPENSSH_SYNC_GROUP,
    });
    const updateProfile = vi.fn(async () => undefined);
    const removeProfile = vi.fn(async () => undefined);
    const removeKey = vi.fn(async () => undefined);
    const addProfile = vi.fn()
      .mockResolvedValueOnce({ id: 'p-added-first' })
      .mockRejectedValueOnce(new Error('db failure'));

    await expect(syncOpenSshConfigProfiles(candidates, {
      existingProfiles: [existing],
      existingKeys: [],
      getKey: vi.fn(async () => undefined),
      readTextFile: vi.fn(async () => 'NEW KEY'),
      addKey: vi.fn(async () => ({ id: 'key-new' })),
      removeKey,
      addProfile,
      updateProfile,
      removeProfile,
    })).rejects.toThrow('db failure');

    expect(updateProfile).toHaveBeenNthCalledWith(1, 'p-existing', { host: '10.0.0.20' });
    expect(updateProfile).toHaveBeenNthCalledWith(2, 'p-existing', { host: '10.0.0.10' });
    expect(removeProfile).toHaveBeenCalledWith('p-added-first');
    expect(removeKey).toHaveBeenCalledWith('key-new');
  });

  it('migrates legacy ~/.ssh/config group profiles to SSH Config on re-sync', async () => {
    const candidates = parseOpenSshConfig('Host legacy\n  HostName 10.0.0.12\n  User root\n');
    const existing = makeProfile({
      id: 'p-legacy',
      name: 'legacy',
      host: '10.0.0.12',
      port: 22,
      username: 'root',
      group: '~/.ssh/config',
    });
    const updateProfile = vi.fn(async () => undefined);

    const result = await syncOpenSshConfigProfiles(candidates, {
      existingProfiles: [existing],
      existingKeys: [],
      getKey: vi.fn(async () => undefined),
      readTextFile: vi.fn(),
      addKey: vi.fn(),
      removeKey: vi.fn(),
      addProfile: vi.fn(),
      updateProfile,
      removeProfile: vi.fn(),
    });

    expect(result.updatedIds).toEqual(['p-legacy']);
    expect(updateProfile).toHaveBeenCalledWith('p-legacy', { group: OPENSSH_SYNC_GROUP });
  });

  it('formats canonical and legacy OpenSSH sync groups with the localized label', () => {
    expect(formatConnectionGroupLabel('SSH Config', 'SSH 配置')).toBe('SSH 配置');
    expect(formatConnectionGroupLabel('~/.ssh/config', 'SSH 配置')).toBe('SSH 配置');
    expect(formatConnectionGroupLabel('Production', 'SSH 配置')).toBe('Production');
    expect(formatConnectionGroupLabel('   ', 'SSH 配置')).toBe('');
  });

  it('detects file-not-found errors across POSIX and Windows messages', () => {
    expect(isOpenSshConfigNotFoundError(new Error('failed to read file /Users/a/.ssh/config: No such file or directory (os error 2)'))).toBe(true);
    expect(isOpenSshConfigNotFoundError('The system cannot find the file specified. (os error 2)')).toBe(true);
    expect(isOpenSshConfigNotFoundError(new Error('permission denied'))).toBe(false);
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
