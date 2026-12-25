import { beforeEach, describe, expect, it } from 'vitest';
import { useSftpStore } from '@/stores/sftpStore';
import {
  isPaneReadyForDrop,
  isTransferTargetCurrent,
  isTransferTargetEntriesReady,
} from '../transfer-target';

describe('transfer destination identity', () => {
  beforeEach(() => useSftpStore.setState({ connections: [], activeConnectionId: null }));

  it('allows refresh only for the original host and directory', () => {
    const remote = { host: 'host-a', port: 22, username: 'user', authMethod: 'password' as const };
    useSftpStore.getState().addConnection({ sessionId: 'a', title: 'A', ...remote }, remote);
    const original = useSftpStore.getState().connections[0];
    useSftpStore.getState().setPath(original.id, 'remote', '/original');
    const snapshot = useSftpStore.getState().connections[0];
    expect(isTransferTargetCurrent(snapshot, snapshot, 'remote', '/original')).toBe(true);
    useSftpStore.getState().setPath(original.id, 'remote', '/other');
    expect(isTransferTargetCurrent(snapshot, useSftpStore.getState().connections[0], 'remote', '/original')).toBe(false);
    useSftpStore.getState().attachRemoteConnection(original.id, 'remote', { sessionId: 'b', title: 'B', ...remote, host: 'host-b' }, { ...remote, host: 'host-b' });
    useSftpStore.getState().setPath(original.id, 'remote', '/original');
    expect(isTransferTargetCurrent(snapshot, useSftpStore.getState().connections[0], 'remote', '/original')).toBe(false);
    useSftpStore.getState().setPaneLocal(original.id, 'remote');
    useSftpStore.getState().setPath(original.id, 'remote', '/original');
    expect(isTransferTargetCurrent(snapshot, useSftpStore.getState().connections[0], 'remote', '/original')).toBe(false);
    expect(isTransferTargetCurrent(snapshot, undefined, 'remote', '/original')).toBe(false);
  });

  it('rejects unready, restorePending, connecting, loading, and errored panes for drop and conflict reads', () => {
    const remote = { host: 'host-a', port: 22, username: 'user', authMethod: 'password' as const };
    useSftpStore.getState().addConnection({ sessionId: 'a', title: 'A', ...remote }, remote);
    const id = useSftpStore.getState().connections[0]!.id;
    useSftpStore.getState().setPath(id, 'remote', '/var/www');
    const ready = useSftpStore.getState().connections[0]!;

    expect(isPaneReadyForDrop(ready, 'remote')).toBe(true);
    expect(isTransferTargetEntriesReady(ready, ready, 'remote', '/var/www')).toBe(true);

    const restorePending = { ...ready, restorePending: { local: false, remote: true } };
    expect(isPaneReadyForDrop(restorePending, 'remote')).toBe(false);
    expect(isTransferTargetCurrent(ready, restorePending, 'remote', '/var/www')).toBe(false);
    expect(isTransferTargetEntriesReady(ready, restorePending, 'remote', '/var/www')).toBe(false);

    const loading = { ...ready, remoteLoading: true };
    expect(isPaneReadyForDrop(loading, 'remote')).toBe(false);
    // Loading does not block in-flight directory refresh (`isTransferTargetCurrent`),
    // but blocks trusting cached entries for conflict detection.
    expect(isTransferTargetCurrent(ready, loading, 'remote', '/var/www')).toBe(true);
    expect(isTransferTargetEntriesReady(ready, loading, 'remote', '/var/www')).toBe(false);

    const errored = { ...ready, remoteError: 'disconnected' };
    expect(isPaneReadyForDrop(errored, 'remote')).toBe(false);
    expect(isTransferTargetEntriesReady(ready, errored, 'remote', '/var/www')).toBe(false);
  });
});
