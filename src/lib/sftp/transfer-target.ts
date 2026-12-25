import { getSftpPaneConnectionKey, getSftpPaneSource, type SftpConnection, type SftpSide } from '@/stores/sftpStore';

// A completed transfer may refresh only its original visible destination.
export function isTransferTargetCurrent(
  original: SftpConnection,
  current: SftpConnection | undefined,
  side: SftpSide,
  destination: string,
): current is SftpConnection {
  const source = getSftpPaneSource(original, side);
  return Boolean(current && current.id === original.id &&
    getSftpPaneSource(current, side) === source &&
    current.connectionAttemptIds?.[side] === undefined &&
    (source !== 'remote' || (
      current.restorePending?.[side] !== true &&
      getSftpPaneConnectionKey(current, side) === getSftpPaneConnectionKey(original, side)
    )) &&
    (side === 'local' ? current.localPath : current.remotePath) === destination);
}

// Whether a pane's cached directory entries are fresh enough to trust for
// conflict detection without fetching a detached directory listing.
export function isTransferTargetEntriesReady(
  original: SftpConnection,
  current: SftpConnection | undefined,
  side: SftpSide,
  destination: string,
): current is SftpConnection {
  if (!isTransferTargetCurrent(original, current, side, destination)) return false;
  const loading = side === 'local' ? current.localLoading : current.remoteLoading;
  const error = side === 'local' ? current.localError : current.remoteError;
  return !loading && !error;
}

// Whether a pane is connected, loaded, and ready to accept an incoming drop.
export function isPaneReadyForDrop(
  connection: SftpConnection,
  side: SftpSide,
): boolean {
  const source = getSftpPaneSource(connection, side);
  if (source === 'empty') return false;
  if (connection.connectionAttemptIds?.[side] !== undefined) return false;
  if (source === 'remote' && connection.restorePending?.[side] === true) return false;
  const loading = side === 'local' ? connection.localLoading : connection.remoteLoading;
  const error = side === 'local' ? connection.localError : connection.remoteError;
  const panePath = side === 'local' ? connection.localPath : connection.remotePath;
  return !loading && !error && Boolean(panePath);
}
