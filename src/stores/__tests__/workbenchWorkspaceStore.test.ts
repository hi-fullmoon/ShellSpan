import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  extractProjectKeyPath,
  localProjectKey,
  parseRemoteProjectKey,
  remoteProjectKey,
  resolveProjectDisplayName,
  useWorkbenchWorkspaceStore,
} from '../workbenchWorkspaceStore';

describe('workbenchWorkspaceStore local & remote projects', () => {
  beforeEach(() => {
    useWorkbenchWorkspaceStore.getState().resetForTests();
  });

  it('keeps same-path projects on different hosts separate', () => {
    const store = useWorkbenchWorkspaceStore.getState();
    const keyA = store.addRemoteProject({
      profileId: 'prof-a',
      path: '/srv/api-gateway/',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      alias: 'node-a',
    });
    const keyB = store.addRemoteProject({
      profileId: 'prof-b',
      path: '/srv/api-gateway',
      host: '47.242.88.19',
      port: 2222,
      username: 'deploy',
      alias: 'prod-hk-02',
    });
    store.addProject('/srv/api-gateway');

    expect(keyA).toBe('remote:prof-a:/srv/api-gateway');
    expect(keyB).toBe('remote:prof-b:/srv/api-gateway');

    const { projects } = useWorkbenchWorkspaceStore.getState();
    expect(projects).toHaveLength(3);
    expect(projects.map((item) => item.key)).toContain(localProjectKey('/srv/api-gateway'));
    expect(projects.map((item) => item.key)).toContain(remoteProjectKey('prof-a', '/srv/api-gateway'));
    expect(projects.map((item) => item.key)).toContain(remoteProjectKey('prof-b', '/srv/api-gateway'));
  });

  it('clears fullAccess elevation when switching projects or rebinding a remote host', () => {
    const store = useWorkbenchWorkspaceStore.getState();
    const keyA = store.addRemoteProject({
      profileId: 'prof-a',
      path: '/srv/app',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    const keyB = store.addRemoteProject({
      profileId: 'prof-b',
      path: '/srv/app',
      host: '10.0.0.2',
      port: 22,
      username: 'deploy',
    });
    expect(keyA).not.toBeNull();
    expect(keyB).not.toBeNull();

    store.setSelectedProject(keyA);
    store.setPermissionMode('fullAccess');
    expect(useWorkbenchWorkspaceStore.getState().permissionMode).toBe('fullAccess');

    // Switching to another host with the identical path must drop fullAccess.
    store.setSelectedProject(keyB);
    expect(useWorkbenchWorkspaceStore.getState().permissionMode).toBeNull();
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).toBeNull();

    // Rebinding the active project must also drop fullAccess.
    store.setPermissionMode('fullAccess');
    const rebound = store.rebindProject(keyB!, {
      profileId: 'prof-c',
      path: '/opt/app',
      host: '10.0.0.3',
      port: 2202,
      username: 'ops',
      alias: 'node-c',
    });
    expect(rebound).toBe('remote:prof-c:/opt/app');
    expect(useWorkbenchWorkspaceStore.getState().selectedProjectKey).toBe('remote:prof-c:/opt/app');
    expect(useWorkbenchWorkspaceStore.getState().permissionMode).toBeNull();
  });

  it('removes only the matching host entry when paths collide', () => {
    const store = useWorkbenchWorkspaceStore.getState();
    const keyA = store.addRemoteProject({
      profileId: 'prof-a',
      path: '/srv/shared',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    const keyB = store.addRemoteProject({
      profileId: 'prof-b',
      path: '/srv/shared',
      host: '10.0.0.2',
      port: 22,
      username: 'root',
    });

    store.removeProjectByKey(keyA!);
    const remaining = useWorkbenchWorkspaceStore.getState().projects.map((item) => item.key);
    expect(remaining).toEqual([keyB]);
  });

  it('migrates legacy v2 local-only project entries when v3 storage is absent', async () => {
    vi.resetModules();
    vi.doMock('@/lib/preferences/local-state', () => ({
      readLocalState: (key: string) => (
        key === 'shellspan.workbenchWorkspace.v2'
          ? JSON.stringify({
              selectedRoot: '/Users/dev/legacy-repo/',
              projects: [{ path: '/Users/dev/legacy-repo/', pinned: true, collapsed: false, addedAt: 123 }],
              hiddenAutoRoots: [],
              pinnedSessionIds: [],
              viewMode: 'grouped',
              sortBy: 'recent',
              generalGroupName: null,
              generalCollapsed: false,
              collapsedTerminalKeys: [],
              hiddenOfflineTerminalScopes: [],
              terminalOrder: [],
            })
          : null
      ),
      saveLocalState: () => undefined,
      onLocalStateHydrated: () => () => undefined,
    }));

    const { useWorkbenchWorkspaceStore: migratedStore } = await import('../workbenchWorkspaceStore');
    const state = migratedStore.getState();
    expect(state.selectedProjectKey).toBe('local:/Users/dev/legacy-repo');
    expect(state.projects).toEqual([
      {
        key: 'local:/Users/dev/legacy-repo',
        location: { kind: 'local', path: '/Users/dev/legacy-repo' },
        path: '/Users/dev/legacy-repo',
        pinned: true,
        collapsed: false,
        addedAt: 123,
      },
    ]);
    vi.doUnmock('@/lib/preferences/local-state');
    vi.resetModules();
  });

  it('renames local, remote, and auto-discovered projects and clears alias when blank or matching folder name', () => {
    const store = useWorkbenchWorkspaceStore.getState();
    store.addProject('/Users/dev/bijie-report');
    const localKey = localProjectKey('/Users/dev/bijie-report');
    const remoteKey = store.addRemoteProject({
      profileId: 'prof-a',
      path: '/srv/api-gateway',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
      alias: 'node-a',
    })!;

    store.renameProjectByKey(localKey, '  毕节报表  ');
    store.renameProjectByKey(remoteKey, '网关服务');
    // Auto-discovered local project (not yet in projects list) is persisted on rename.
    store.renameProjectByKey(localProjectKey('/Users/dev/auto-app'), '自动项目');

    let { projects } = useWorkbenchWorkspaceStore.getState();
    expect(resolveProjectDisplayName(projects, '/Users/dev/bijie-report')).toBe('毕节报表');
    expect(resolveProjectDisplayName(projects, localKey)).toBe('毕节报表');
    expect(resolveProjectDisplayName(projects, remoteKey)).toBe('网关服务');
    expect(resolveProjectDisplayName(projects, '/Users/dev/auto-app')).toBe('自动项目');

    // Pinning/collapsing preserves custom display name.
    store.togglePinProjectByKey(localKey);
    store.setProjectCollapsedByKey(localKey, true);
    projects = useWorkbenchWorkspaceStore.getState().projects;
    expect(projects.find((item) => item.key === localKey)?.displayName).toBe('毕节报表');

    // Rebinding remote project preserves custom display name.
    const reboundKey = store.rebindProject(remoteKey, {
      profileId: 'prof-b',
      path: '/opt/api-gateway',
      host: '10.0.0.2',
      port: 22,
      username: 'ops',
    })!;
    projects = useWorkbenchWorkspaceStore.getState().projects;
    expect(resolveProjectDisplayName(projects, reboundKey)).toBe('网关服务');

    // Setting alias back to folder name or blank restores default folder name.
    store.renameProjectByKey(localKey, 'bijie-report');
    store.renameProjectByKey(reboundKey, '   ');
    projects = useWorkbenchWorkspaceStore.getState().projects;
    expect(projects.find((item) => item.key === localKey)?.displayName).toBeUndefined();
    expect(projects.find((item) => item.key === reboundKey)?.displayName).toBeUndefined();
    expect(resolveProjectDisplayName(projects, '/Users/dev/bijie-report')).toBe('bijie-report');
    expect(resolveProjectDisplayName(projects, reboundKey)).toBe('api-gateway');
  });

  it('parses remote project keys containing host:port scopes and preserves hidden root remote keys on reload', async () => {
    expect(parseRemoteProjectKey('remote:ops@10.0.0.1:22:/srv/api-gateway')).toEqual({
      scope: 'ops@10.0.0.1:22',
      path: '/srv/api-gateway',
    });
    expect(extractProjectKeyPath('remote:ops@10.0.0.1:22:/srv/api-gateway')).toBe('/srv/api-gateway');
    expect(extractProjectKeyPath('remote:prof-1:/')).toBe('/');
    expect(resolveProjectDisplayName([], 'remote:ops@10.0.0.1:22:/srv/api-gateway')).toBe('api-gateway');

    vi.resetModules();
    vi.doMock('@/lib/preferences/local-state', () => ({
      readLocalState: (key: string) => (
        key === 'shellspan.workbenchWorkspace.v3'
          ? JSON.stringify({
              selectedRoot: null,
              selectedProjectKey: null,
              projects: [],
              hiddenAutoRoots: ['remote:prof-1:/', 'remote:ops@10.0.0.1:22:/srv/app/', '/Users/dev/hidden/'],
              pinnedSessionIds: [],
              viewMode: 'grouped',
              sortBy: 'recent',
              generalGroupName: null,
              generalCollapsed: false,
              collapsedTerminalKeys: [],
              hiddenOfflineTerminalScopes: [],
              terminalOrder: [],
            })
          : null
      ),
      saveLocalState: () => undefined,
      onLocalStateHydrated: () => () => undefined,
    }));

    const { useWorkbenchWorkspaceStore: reloadedStore } = await import('../workbenchWorkspaceStore');
    expect(reloadedStore.getState().hiddenAutoRoots).toEqual([
      'remote:prof-1:/',
      'remote:ops@10.0.0.1:22:/srv/app',
      '/Users/dev/hidden',
    ]);
    vi.doUnmock('@/lib/preferences/local-state');
    vi.resetModules();
  });
});
