import { useAppStore } from '@/stores/appStore';
import { getSftpPaneConnectionKey, getSftpPaneSource, useSftpStore, type SftpConnection, type SftpLocationRequest, type SftpSide } from '@/stores/sftpStore';
import { sshRouteKey } from '@/lib/connections/ssh-route';
import type { ConnectionProfile } from '@/types';

export interface InFlightSftpOpenEntry {
  targetDirectory?: string | SftpLocationRequest;
}

const inFlightNewSftpOpens = new Map<string, InFlightSftpOpenEntry>();

/** Register an in-flight SFTP new-tab open; returns null and updates target if already opening. */
export function beginInFlightSftpOpen(
  profileId: string,
  targetDirectory?: string | SftpLocationRequest,
): InFlightSftpOpenEntry | null {
  if (updateInFlightSftpOpenTarget(profileId, targetDirectory)) return null;
  const entry: InFlightSftpOpenEntry = { targetDirectory };
  inFlightNewSftpOpens.set(profileId, entry);
  return entry;
}

/** Update the pending target directory when an SFTP new-tab open is already in flight. */
export function updateInFlightSftpOpenTarget(
  profileId: string,
  targetDirectory?: string | SftpLocationRequest,
): boolean {
  const existing = inFlightNewSftpOpens.get(profileId);
  if (!existing) return false;
  if (targetDirectory !== undefined) {
    existing.targetDirectory = targetDirectory;
  }
  return true;
}

export function endInFlightSftpOpen(profileId: string, entry: InFlightSftpOpenEntry): void {
  if (inFlightNewSftpOpens.get(profileId) === entry) {
    inFlightNewSftpOpens.delete(profileId);
  }
}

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

export interface PendingSftpConnectRequest {
  readonly profileId: string;
  readonly initialDirectory?: string;
  readonly locationRequest?: SftpLocationRequest;
}

let pendingSftpConnectRequest: PendingSftpConnectRequest | null = null;

export function consumePendingSftpConnectRequest(): PendingSftpConnectRequest | null {
  const next = pendingSftpConnectRequest;
  pendingSftpConnectRequest = null;
  return next;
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
    (connection.profileId === profile.id && getSftpPaneSource(connection, 'remote') === 'remote')
    || (connection.leftProfileId === profile.id && getSftpPaneSource(connection, 'local') === 'remote')
  ));
  if (openConnection) {
    const openSide = (
      openConnection.profileId === profile.id
      && getSftpPaneSource(openConnection, 'remote') === 'remote'
    ) ? 'remote' : 'local';
    state.setActiveConnection(openConnection.id);
    useAppStore.getState().setActiveSection('sftp');
    if (openConnection.pendingConnection || Boolean(openConnection.connectionAttemptIds?.[openSide])) {
      updateInFlightSftpOpenTarget(profile.id, path);
    } else {
      document.dispatchEvent(new CustomEvent('shellspan:open-sftp-path', {
        detail: { connectionId: openConnection.id, side: openSide, path },
      }));
    }
    return true;
  }
  if (updateInFlightSftpOpenTarget(profile.id, locationRequest ?? path)) {
    useAppStore.getState().setActiveSection('sftp');
    return true;
  }
  const event = new CustomEvent('shellspan:connect-profile', {
    cancelable: true,
    detail: {
      profileId: profile.id,
      target: 'sftp',
      initialDirectory: path,
      ...(locationRequest && { locationRequest }),
    },
  });
  const handled = !document.dispatchEvent(event);
  if (!handled) {
    pendingSftpConnectRequest = {
      profileId: profile.id,
      initialDirectory: path,
      ...(locationRequest && { locationRequest }),
    };
    useAppStore.getState().setActiveSection('sftp');
  }
  return true;
}
