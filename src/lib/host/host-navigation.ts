import { useAppStore } from '@/stores/appStore';
import { getSftpPaneConnectionKey, getSftpPaneSource, useSftpStore, type SftpConnection, type SftpLocationRequest, type SftpSide } from '@/stores/sftpStore';
import { sshRouteKey } from '@/lib/connections/ssh-route';
import type { ConnectionProfile } from '@/types';

export function findSftpPaneForLocation(
  connections: readonly SftpConnection[],
  profileId: string,
  routeKey: string,
): { connection: SftpConnection; side: SftpSide } | undefined {
  const sides: readonly SftpSide[] = ['remote', 'local'];
  for (const connection of connections) {
    const side = sides.find(candidate => (
      (candidate === 'remote' ? connection.profileId : connection.leftProfileId) === profileId
      && getSftpPaneSource(connection, candidate) === 'remote'
      && !connection.restorePending?.[candidate] && !connection.connectionAttemptIds?.[candidate]
      && routeKey === getSftpPaneConnectionKey(connection, candidate)
    ));
    if (side) return { connection, side };
  }
}

export function openHostPath(
  profile: ConnectionProfile,
  path: string,
  locationRequest?: SftpLocationRequest,
): boolean {
  const state = useSftpStore.getState();
  if (locationRequest) {
    const pane = findSftpPaneForLocation(state.connections, profile.id, locationRequest.routeKey);
    if (pane) {
      const { connection, side } = pane;
      state.setPaneState(connection.id, side, { locationRequest });
      state.setActiveConnection(connection.id);
      useAppStore.getState().setActiveSection('sftp');
      return true;
    }
    if (locationRequest.routeKey !== sshRouteKey(profile)) return false;
  }
  const openConnection = !locationRequest && state.connections.find((connection) => (
    connection.profileId === profile.id || connection.leftProfileId === profile.id
  ));
  if (openConnection) {
    const openSide = openConnection.profileId === profile.id ? 'remote' : 'local';
    state.setActiveConnection(openConnection.id);
    useAppStore.getState().setActiveSection('sftp');
    document.dispatchEvent(new CustomEvent('shellspan:open-sftp-path', {
      detail: { connectionId: openConnection.id, side: openSide, path },
    }));
    return true;
  }
  document.dispatchEvent(new CustomEvent('shellspan:connect-profile', {
    detail: {
      profileId: profile.id,
      target: 'sftp',
      initialDirectory: path,
      sftpSide: 'remote',
      ...(locationRequest && { locationRequest }),
    },
  }));
  return true;
}
