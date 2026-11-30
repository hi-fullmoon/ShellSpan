import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openHostPath } from '@/lib/host/host-navigation';
import { useAppStore } from '@/stores/appStore';
import { useSftpStore, type SftpConnection } from '@/stores/sftpStore';
import type { ConnectionProfile } from '@/types';

const profile: ConnectionProfile = {
  id: 'profile-1',
  name: 'Production',
  host: 'prod.example.test',
  port: 22,
  username: 'deploy',
  authMethod: 'password',
  createdAt: 1,
  updatedAt: 1,
};

describe('host navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      activeSection: 'workbench',
      activeWorkbenchTab: 'connections',
    });
    useSftpStore.setState({ connections: [], activeConnectionId: null });
  });

  it('opens a path in the already open pane bound to the profile', () => {
    const connection = {
      id: 'sftp-1',
      profileId: profile.id,
      title: profile.name,
      connection: {
        host: profile.host,
        port: profile.port,
        username: profile.username,
        authMethod: profile.authMethod,
      },
    } as SftpConnection;
    useSftpStore.setState({ connections: [connection], activeConnectionId: null });
    const listener = vi.fn();
    document.addEventListener('shellspan:open-sftp-path', listener);

    openHostPath(profile, '/var/log/api');

    expect(useSftpStore.getState().activeConnectionId).toBe('sftp-1');
    expect(useAppStore.getState().activeSection).toBe('sftp');
    expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual({
      connectionId: 'sftp-1',
      side: 'remote',
      path: '/var/log/api',
    });
    document.removeEventListener('shellspan:open-sftp-path', listener);
  });

  it('creates a host-bound connection when a path has no open pane', () => {
    const listener = vi.fn();
    document.addEventListener('shellspan:connect-profile', listener);

    openHostPath(profile, '/srv/api');

    expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual({
      profileId: profile.id,
      target: 'sftp',
      initialDirectory: '/srv/api',
      sftpSide: 'remote',
    });
    document.removeEventListener('shellspan:connect-profile', listener);
  });
});
