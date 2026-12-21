import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  beginInFlightSftpOpen,
  consumePendingSftpConnectRequest,
  endInFlightSftpOpen,
  openHostPath,
} from '@/lib/host/host-navigation';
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

  it('creates a host-bound connection when a path has no open pane and queues pending connect when unhandled', () => {
    consumePendingSftpConnectRequest();
    const listener = vi.fn((event: Event) => {
      event.preventDefault();
    });
    document.addEventListener('shellspan:connect-profile', listener);

    openHostPath(profile, '/srv/api');

    expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual({
      profileId: profile.id,
      target: 'sftp',
      initialDirectory: '/srv/api',
    });
    expect(consumePendingSftpConnectRequest()).toBeNull();
    document.removeEventListener('shellspan:connect-profile', listener);

    openHostPath(profile, '/var/log/app');
    expect(useAppStore.getState().activeSection).toBe('sftp');
    expect(consumePendingSftpConnectRequest()).toEqual({
      profileId: profile.id,
      initialDirectory: '/var/log/app',
    });
    expect(consumePendingSftpConnectRequest()).toBeNull();
  });

  it('reuses an in-flight SFTP open and updates its target directory instead of dispatching a duplicate connect', () => {
    const connectListener = vi.fn();
    document.addEventListener('shellspan:connect-profile', connectListener);
    const inFlight = beginInFlightSftpOpen(profile.id, '/var/log');
    expect(inFlight).not.toBeNull();
    try {
      openHostPath(profile, '/etc/nginx');
      expect(connectListener).not.toHaveBeenCalled();
      expect(inFlight?.targetDirectory).toBe('/etc/nginx');
      expect(useAppStore.getState().activeSection).toBe('sftp');
    } finally {
      if (inFlight) endInFlightSftpOpen(profile.id, inFlight);
      document.removeEventListener('shellspan:connect-profile', connectListener);
    }
  });
});
