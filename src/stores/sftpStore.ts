import { create } from 'zustand';
import { generateId } from '@/lib/utils';
import { sshRouteKey } from '@/lib/connections/ssh-route';
import {
  clearDirectoryListRequestIdsForConnection,
  nextDirectoryListRequestId,
} from '@/hooks/utils';
import {
  getDirectoryListingCacheStats,
  invalidateDirectoryListingCacheByConnectionId,
} from '@/lib/sftp/directory-listing-cache';
import { registerMemoryInventoryProvider } from '@/lib/host/memory-inventory';
import type {
  ConnectionProfile,
  LocalFileEntry,
  RemoteConnectionRequest,
  RemoteFileEntry,
  RemoteFileKind,
  SessionSummary,
} from '@/types';
import {
  buildRemoteConnectionRequest,
  invokeListSftpBookmarks,
  invokeAddSftpBookmark,
  invokeRemoveSftpBookmark,
  invokeDisconnectSftp,
} from '@/lib/ipc/tauri';
import type { SavedSftpTab } from '@/lib/sftp/sftp-workspace';
import { safeInvoke } from '@/lib/utils';
import { createLogger } from '@/lib/logger';
import {
  activatePathOperationOwner,
  cancelQueuedPathOperationsForOwner,
  hasActivePathOperation,
  useTransferStore,
} from './transferStore';
import type { FileEntry } from '@/components/sftp/utils';
import { usePortForwardStore } from './portForwardStore';

const logger = createLogger('sftpStore');

const LOCAL_BOOKMARK_HOST = '__local__';
const LOCAL_BOOKMARK_PORT = 0;
const LOCAL_BOOKMARK_USERNAME = '';

export type SftpSide = 'local' | 'remote';
export type SftpPaneSource = 'empty' | 'local' | 'remote';

export interface SftpLocationRequest {
  path: string;
  entryName?: string;
  routeKey: string;
  uploadPaths?: readonly string[];
}

export interface SftpPaneState {
  pathInput: string;
  filterQuery: string;
  selectedPaths: string[];
  revealRequest?: { path: string };
  locationRequest?: SftpLocationRequest;
  terminalUpload?: { paths: readonly string[]; destination: string; routeKey: string };
  hostKeyError?: boolean;
  batchMode: boolean;
  showHiddenFiles?: boolean;
}

export interface SftpRemoteClipboard {
  sourcePath: string;
  sourceName: string;
  kind: RemoteFileKind;
  sourceSide: SftpSide;
  sourceConnection: RemoteConnectionRequest;
  sourceConnectionKey: string;
}

export interface SftpResolvedOwners {
  ownerNames: Record<number, string>;
  groupNames: Record<number, string>;
}

export interface SftpConnection {
  id: string;
  sessionId?: string;
  profileId?: string;
  title: string;
  pinned?: boolean;
  connection: RemoteConnectionRequest;
  leftConnection?: RemoteConnectionRequest;
  leftTitle?: string;
  leftProfileId?: string;
  leftSource?: SftpPaneSource;
  rightSource?: SftpPaneSource;
  localPath: string;
  remotePath: string;
  localEntries: LocalFileEntry[];
  remoteEntries: RemoteFileEntry[];
  resolvedOwners?: Partial<Record<SftpSide, SftpResolvedOwners>>;
  localLoading: boolean;
  remoteLoading: boolean;
  localError?: string;
  remoteError?: string;
  localPane: SftpPaneState;
  remotePane: SftpPaneState;
  remoteBookmarks: Record<SftpSide, string[]>;
  remoteClipboard?: SftpRemoteClipboard;
  localOnly?: boolean;
  rightLocal?: boolean;
  splitRatio: number;
  restorePending?: Partial<Record<SftpSide, boolean>>;
  connectionAttemptIds?: Partial<Record<SftpSide, string>>;
  pendingConnection?: boolean;
}

export interface PendingSftpConnection {
  title: string;
  host: string;
  port: number;
  username: string;
  profileId: string;
  connection: RemoteConnectionRequest;
}

function createDefaultPaneState(): SftpPaneState {
  return {
    pathInput: '',
    filterQuery: '',
    selectedPaths: [],
    batchMode: false,
  };
}

function createDefaultConnection(
  id: string,
  summary: SessionSummary,
  connection: RemoteConnectionRequest,
  profileId?: string,
): SftpConnection {
  return {
    id,
    sessionId: summary.sessionId,
    profileId,
    title: summary.title,
    pinned: false,
    connection,
    localPath: '',
    remotePath: '',
    localEntries: [],
    remoteEntries: [],
    localLoading: false,
    remoteLoading: false,
    localPane: createDefaultPaneState(),
    remotePane: createDefaultPaneState(),
    remoteBookmarks: { local: [], remote: [] },
    leftSource: 'local',
    rightSource: 'remote',
    splitRatio: 0.5,
  };
}

interface SftpState {
  connections: SftpConnection[];
  activeConnectionId: string | null;
  // Local files live in the one shared filesystem, so unlike remoteClipboard
  // this is app-global: copy in one local pane, paste in any other.
  localClipboard: FileEntry[];
  setLocalClipboard: (entries: FileEntry[]) => void;
  localBookmarks: string[];
  localBookmarksHydrated: boolean;
  hydrateLocalBookmarks: () => Promise<void>;
  addLocalBookmark: (path: string) => void;
  removeLocalBookmark: (path: string) => void;
  addConnection: (
    summary: SessionSummary,
    connection: RemoteConnectionRequest,
    profileId?: string,
    options?: { insertAfterId?: string; pinned?: boolean },
  ) => void;
  beginConnectionAttempt: (
    pending: PendingSftpConnection,
    targetConnectionId?: string,
    targetSide?: SftpSide,
    attemptId?: string,
  ) => string;
  resolveConnectionAttempt: (
    attemptId: string,
    summary: SessionSummary,
    connection: RemoteConnectionRequest,
    profileId: string,
    initialDirectory?: string | SftpLocationRequest,
  ) => string | null;
  endConnectionAttempt: (attemptId: string) => void;
  addLocalConnection: () => void;
  addRestoredConnections: (
    tabs: SavedSftpTab[],
    activeConnectionId: string | null,
    profiles: ConnectionProfile[],
  ) => void;
  setPaneLocal: (id: string, side: SftpSide) => void;
  attachRemoteConnection: (
    id: string,
    side: SftpSide,
    summary: SessionSummary,
    connection: RemoteConnectionRequest,
    profileId?: string,
  ) => void;
  removeConnection: (id: string) => void;
  setActiveConnection: (id: string | null) => void;
  updateTitle: (id: string, title: string) => void;
  togglePin: (id: string) => void;
  reorderConnections: (activeId: string, insertIndex: number) => void;
  setPath: (id: string, side: SftpSide, path: string) => void;
  setEntries: (
    id: string,
    side: SftpSide,
    entries: LocalFileEntry[] | RemoteFileEntry[],
  ) => void;
  mergeResolvedOwners: (
    id: string,
    side: SftpSide,
    owners: SftpResolvedOwners,
  ) => void;
  setLoading: (id: string, side: SftpSide, loading: boolean) => void;
  setError: (id: string, side: SftpSide, error?: string, hostKeyError?: boolean) => void;
  updateConnectionRequest: (
    id: string,
    side: SftpSide,
    request: RemoteConnectionRequest,
  ) => void;
  setPaneState: (
    id: string,
    side: SftpSide,
    patch:
      | Partial<SftpPaneState>
      | ((prev: SftpPaneState) => Partial<SftpPaneState>),
  ) => void;
  setRemoteClipboard: (
    id: string,
    clipboard?: SftpRemoteClipboard,
  ) => void;
  hydrateSftpBookmarks: (host: string, port: number, username: string, connectionId: string, side: SftpSide) => Promise<void>;
  addRemoteBookmark: (id: string, side: SftpSide, path: string) => void;
  removeRemoteBookmark: (id: string, side: SftpSide, path: string) => void;
  setSplitRatio: (id: string, ratio: number) => void;
}

function updateConnection(
  state: SftpState,
  id: string,
  updater: (connection: SftpConnection) => SftpConnection,
): SftpConnection[] {
  return state.connections.map((connection) =>
    connection.id === id ? updater(connection) : connection,
  );
}

function getPaneKey(side: SftpSide): 'localPane' | 'remotePane' {
  return side === 'local' ? 'localPane' : 'remotePane';
}

function getPathKey(side: SftpSide): 'localPath' | 'remotePath' {
  return side === 'local' ? 'localPath' : 'remotePath';
}

function getEntriesKey(
  side: SftpSide,
): 'localEntries' | 'remoteEntries' {
  return side === 'local' ? 'localEntries' : 'remoteEntries';
}

function getLoadingKey(side: SftpSide): 'localLoading' | 'remoteLoading' {
  return side === 'local' ? 'localLoading' : 'remoteLoading';
}

function getErrorKey(side: SftpSide): 'localError' | 'remoteError' {
  return side === 'local' ? 'localError' : 'remoteError';
}

export function getSftpPaneSource(
  connection: SftpConnection,
  side: SftpSide,
): SftpPaneSource {
  return side === 'local'
    ? connection.leftSource ?? 'local'
    : connection.rightSource ?? (connection.localOnly ? (connection.rightLocal ? 'local' : 'empty') : 'remote');
}

export function getSftpPaneConnection(
  connection: SftpConnection,
  side: SftpSide,
): RemoteConnectionRequest {
  return side === 'local'
    ? connection.leftConnection ?? connection.connection
    : connection.connection;
}

export function getSftpPaneConnectionKey(
  connection: SftpConnection,
  side: SftpSide,
): string {
  return sshRouteKey(getSftpPaneConnection(connection, side));
}

function isReconnectingRestoredRemotePane(
  current: SftpConnection,
  side: SftpSide,
  connectionRequest: RemoteConnectionRequest,
  profileId?: string,
): boolean {
  if (
    current.restorePending?.[side] !== true
    || getSftpPaneSource(current, side) !== 'remote'
  ) {
    return false;
  }
  const currentProfileId = side === 'local' ? current.leftProfileId : current.profileId;
  if (currentProfileId && profileId) {
    return currentProfileId === profileId;
  }
  return getSftpPaneConnectionKey(current, side) === sshRouteKey(connectionRequest);
}

// True while any tracked transfer still holds paths on this connection. The
// connection's own paths are fed back into hasActivePathOperation so its
// overlap check reduces to "any active transfer on this connection".
function hasActiveTransfer(connectionKey: string): boolean {
  const operations = useTransferStore.getState().operations;
  const paths = operations.flatMap((operation) => {
    const scopes: Array<{ connectionId?: string; paths: string[] }> =
      operation.pathScopes ?? [
        { connectionId: operation.connectionId, paths: operation.paths ?? [] },
      ];
    return scopes
      .filter((scope) => scope.connectionId === connectionKey)
      .flatMap((scope) => scope.paths);
  });
  return hasActivePathOperation(connectionKey, paths, operations);
}

// Disconnect the pooled backend SFTP session of every distinct remote pane of
// a closing tab or switched pane, unless another remaining SFTP pane still
// uses that same connection or a transfer is in flight.
function collectActiveRemoteConnectionKeys(connections: SftpConnection[]): Set<string> {
  const activeKeys = new Set<string>();
  for (const conn of connections) {
    for (const side of ['remote', 'local'] as SftpSide[]) {
      if (getSftpPaneSource(conn, side) !== 'remote') continue;
      activeKeys.add(getSftpPaneConnectionKey(conn, side));
    }
  }
  return activeKeys;
}

function disconnectUnusedRemoteConnections(
  candidates: Array<{ key: string; request: RemoteConnectionRequest }>,
  remainingConnections: SftpConnection[],
): void {
  const remainingKeys = collectActiveRemoteConnectionKeys(remainingConnections);
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.key)) continue;
    seen.add(candidate.key);
    if (remainingKeys.has(candidate.key) || hasActiveTransfer(candidate.key)) continue;
    invokeDisconnectSftp(candidate.request).catch((error) => {
      logger.error('failed to disconnect SFTP connection', error);
    });
  }
}

function disconnectRemotePanes(
  connection: SftpConnection,
  remainingConnections: SftpConnection[],
): void {
  const candidates: Array<{ key: string; request: RemoteConnectionRequest }> = [];
  for (const side of ['remote', 'local'] as SftpSide[]) {
    if (getSftpPaneSource(connection, side) !== 'remote') continue;
    candidates.push({
      key: getSftpPaneConnectionKey(connection, side),
      request: getSftpPaneConnection(connection, side),
    });
  }
  disconnectUnusedRemoteConnections(candidates, remainingConnections);
}

export const useSftpStore = create<SftpState>()((set) => ({
  connections: [],
  activeConnectionId: null,
  localClipboard: [],
  localBookmarks: [],
  localBookmarksHydrated: false,

  setLocalClipboard: (entries) => set({ localClipboard: entries }),

  hydrateLocalBookmarks: async () => {
    if (useSftpStore.getState().localBookmarksHydrated) return;
    set({ localBookmarksHydrated: true });
    try {
      const rows = await invokeListSftpBookmarks(
        LOCAL_BOOKMARK_HOST,
        LOCAL_BOOKMARK_PORT,
        LOCAL_BOOKMARK_USERNAME,
      );
      const paths = rows
        .filter((r) => r.side === 'local')
        .map((r) => r.path);
      if (paths.length === 0) return;
      set((state) => ({
        localBookmarks: [...new Set([...state.localBookmarks, ...paths])],
      }));
      logger.info(`loaded ${paths.length} local SFTP bookmarks`);
    } catch (error) {
      set({ localBookmarksHydrated: false });
      logger.error('failed to hydrate local SFTP bookmarks', error);
    }
  },

  addLocalBookmark: (path) => {
    set((state) => ({
      localBookmarks: state.localBookmarks.includes(path)
        ? state.localBookmarks
        : [...state.localBookmarks, path],
    }));
    const now = Date.now();
    safeInvoke(invokeAddSftpBookmark, {
      id: `${LOCAL_BOOKMARK_HOST}:${LOCAL_BOOKMARK_PORT}:${LOCAL_BOOKMARK_USERNAME}:local:${path}`,
      host: LOCAL_BOOKMARK_HOST,
      port: LOCAL_BOOKMARK_PORT,
      username: LOCAL_BOOKMARK_USERNAME,
      path,
      side: 'local',
      createdAt: now,
    });
  },

  removeLocalBookmark: (path) => {
    set((state) => ({
      localBookmarks: state.localBookmarks.filter((p) => p !== path),
    }));
    const bookmarkId = `${LOCAL_BOOKMARK_HOST}:${LOCAL_BOOKMARK_PORT}:${LOCAL_BOOKMARK_USERNAME}:local:${path}`;
    safeInvoke(invokeRemoveSftpBookmark, bookmarkId);
  },

  addConnection: (summary, connection, profileId, options) =>
    set((state) => {
      const id = generateId();
      activatePathOperationOwner(id);
      const conn = createDefaultConnection(id, summary, connection, profileId);
      conn.pinned = options?.pinned ?? false;

      const sourceIndex = options?.insertAfterId
        ? state.connections.findIndex((c) => c.id === options.insertAfterId)
        : -1;

      let connections: SftpConnection[];
      if (sourceIndex >= 0) {
        connections = [...state.connections];
        connections.splice(sourceIndex + 1, 0, conn);
      } else {
        connections = [...state.connections, conn];
      }

      return {
        connections,
        activeConnectionId: id,
      };
    }),

  beginConnectionAttempt: (
    pending,
    targetConnectionId,
    targetSide = 'remote',
    attemptId = `pending-${generateId()}`,
  ) => {
    set((state) => {
      if (targetConnectionId) {
        const target = state.connections.find((connection) => connection.id === targetConnectionId);
        if (!target) return state;
        nextDirectoryListRequestId(`${targetConnectionId}:${targetSide}`);
        return {
          connections: updateConnection(state, targetConnectionId, (connection) => ({
            ...connection,
            connectionAttemptIds: {
              ...connection.connectionAttemptIds,
              [targetSide]: attemptId,
            },
            [getLoadingKey(targetSide)]: true,
            [getErrorKey(targetSide)]: undefined,
          })),
          activeConnectionId: targetConnectionId,
        };
      }

      activatePathOperationOwner(attemptId);
      const connection = createDefaultConnection(
        attemptId,
        {
          sessionId: attemptId,
          title: pending.title,
          host: pending.host,
          port: pending.port,
          username: pending.username,
        },
        pending.connection,
        pending.profileId,
      );
      connection.sessionId = undefined;
      connection.remoteLoading = true;
      connection.connectionAttemptIds = { remote: attemptId };
      connection.pendingConnection = true;
      return {
        connections: [...state.connections, connection],
        activeConnectionId: attemptId,
      };
    });
    return attemptId;
  },

  resolveConnectionAttempt: (
    attemptId,
    summary,
    connectionRequest,
    profileId,
    initialDirectory,
  ) => {
    let resolvedConnectionId: string | null = null;
    set((state) => {
      const target = state.connections.find((connection) =>
        connection.connectionAttemptIds?.local === attemptId
        || connection.connectionAttemptIds?.remote === attemptId,
      );
      if (!target) return state;
      const side: SftpSide = target.connectionAttemptIds?.local === attemptId
        ? 'local'
        : 'remote';
      const detachedCandidate = !target.pendingConnection && getSftpPaneSource(target, side) === 'remote'
        ? {
            key: getSftpPaneConnectionKey(target, side),
            request: getSftpPaneConnection(target, side),
          }
        : undefined;
      const reconnectingRestored = isReconnectingRestoredRemotePane(
        target,
        side,
        connectionRequest,
        profileId,
      );
      const locationRequest = typeof initialDirectory === 'object' ? initialDirectory : undefined;
      const directory = typeof initialDirectory === 'string' ? initialDirectory : locationRequest?.path;
      resolvedConnectionId = target.id;
      nextDirectoryListRequestId(`${target.id}:${side}`);
      const connections = updateConnection(state, target.id, (current) => ({
          ...current,
          ...(side === 'local'
            ? {
                leftSource: 'remote' as const,
                leftConnection: connectionRequest,
                leftTitle: summary.title,
                leftProfileId: profileId,
              }
            : {
                rightSource: 'remote' as const,
                sessionId: summary.sessionId,
                profileId,
                title: summary.title,
                connection: connectionRequest,
              }),
          localOnly: false,
          rightLocal: side === 'remote' ? false : current.rightLocal,
          [getPathKey(side)]: directory
            ?? (reconnectingRestored ? current[getPathKey(side)] : ''),
          [getEntriesKey(side)]: [],
          [getLoadingKey(side)]: false,
          [getErrorKey(side)]: undefined,
          [getPaneKey(side)]: { ...createDefaultPaneState(), locationRequest },
          pendingConnection: false,
          connectionAttemptIds: {
            ...current.connectionAttemptIds,
            [side]: undefined,
          },
          restorePending: { ...current.restorePending, [side]: false },
          remoteBookmarks: reconnectingRestored
            ? current.remoteBookmarks
            : { ...current.remoteBookmarks, [side]: [] },
          resolvedOwners: { ...current.resolvedOwners, [side]: undefined },
          remoteClipboard:
            current.remoteClipboard?.sourceSide === side
              ? undefined
              : current.remoteClipboard,
        }));
      if (detachedCandidate) {
        disconnectUnusedRemoteConnections([detachedCandidate], connections);
      }
      return {
        connections,
        activeConnectionId: target.id,
      };
    });
    return resolvedConnectionId;
  },

  endConnectionAttempt: (attemptId) => {
    set((state) => {
      const target = state.connections.find((connection) =>
        connection.connectionAttemptIds?.local === attemptId
        || connection.connectionAttemptIds?.remote === attemptId,
      );
      if (!target) return state;
      const side: SftpSide = target.connectionAttemptIds?.local === attemptId
        ? 'local'
        : 'remote';
      if (target.pendingConnection) {
        cancelQueuedPathOperationsForOwner(target.id);
        const connections = state.connections.filter((connection) => connection.id !== target.id);
        return {
          connections,
          activeConnectionId: state.activeConnectionId === target.id
            ? connections[connections.length - 1]?.id ?? null
            : state.activeConnectionId,
        };
      }
      return {
        connections: updateConnection(state, target.id, (connection) => ({
          ...connection,
          connectionAttemptIds: {
            ...connection.connectionAttemptIds,
            [side]: undefined,
          },
          [getLoadingKey(side)]: false,
        })),
      };
    });
  },

  addLocalConnection: () =>
    set((state) => {
      const id = generateId();
      activatePathOperationOwner(id);
      const conn = createDefaultConnection(
        id,
        { sessionId: id, title: 'Local', host: '', port: 0, username: '' },
        { host: '', port: 22, username: '', authMethod: 'password' },
      );
      conn.localOnly = true;
      conn.rightLocal = false;
      conn.rightSource = 'empty';
      return { connections: [...state.connections, conn], activeConnectionId: id };
    }),

  addRestoredConnections: (tabs, savedActiveConnectionId, profiles) =>
    set((state) => {
      const profileById = new Map(profiles.map((profile) => [profile.id, profile]));
      const restored = tabs.map((tab) => {
        const leftProfile = tab.leftProfileId
          ? profileById.get(tab.leftProfileId)
          : undefined;
        const rightProfile = tab.rightProfileId
          ? profileById.get(tab.rightProfileId)
          : undefined;
        const leftSource = tab.leftSource === 'remote' && !leftProfile
          ? 'local'
          : tab.leftSource;
        const rightSource = tab.rightSource === 'remote' && !rightProfile
          ? 'empty'
          : tab.rightSource;
        const primaryProfile = rightProfile ?? leftProfile;
        const request = primaryProfile
          ? buildRemoteConnectionRequest(primaryProfile)
          : { host: '', port: 22, username: '', authMethod: 'password' as const };
        const connection = createDefaultConnection(
          tab.id,
          {
            sessionId: tab.id,
            title: tab.title,
            host: primaryProfile?.host ?? '',
            port: primaryProfile?.port ?? 22,
            username: primaryProfile?.username ?? '',
          },
          request,
          rightProfile?.id,
        );
        connection.sessionId = undefined;
        connection.title = tab.title;
        connection.pinned = tab.pinned;
        connection.leftSource = leftSource;
        connection.rightSource = rightSource;
        connection.leftProfileId = leftProfile?.id;
        connection.leftConnection = leftProfile
          ? buildRemoteConnectionRequest(leftProfile)
          : undefined;
        connection.leftTitle = leftProfile?.name;
        connection.profileId = rightProfile?.id;
        connection.connection = rightProfile
          ? buildRemoteConnectionRequest(rightProfile)
          : request;
        connection.localPath = leftSource === 'local' && tab.leftSource === 'remote'
          ? ''
          : tab.localPath;
        connection.remotePath = tab.remotePath;
        connection.remoteBookmarks = {
          local: [...tab.remoteBookmarks.local],
          remote: [...tab.remoteBookmarks.remote],
        };
        connection.splitRatio = tab.splitRatio;
        connection.localOnly = leftSource !== 'remote' && rightSource !== 'remote';
        connection.rightLocal = rightSource === 'local';
        connection.restorePending = {
          local: leftSource === 'remote',
          remote: rightSource === 'remote',
        };
        activatePathOperationOwner(connection.id);
        return connection;
      });
      if (restored.length === 0) return state;
      const activeConnectionId = restored.some(
        (connection) => connection.id === savedActiveConnectionId,
      )
        ? savedActiveConnectionId
        : restored[0]?.id ?? null;
      return { connections: restored, activeConnectionId };
    }),

  setPaneLocal: (id, side) => {
    void usePortForwardStore.getState().stopOwnersByPrefix(`sftp:${id}:${side}:`);
    nextDirectoryListRequestId(`${id}:${side}`);
    invalidateDirectoryListingCacheByConnectionId(id, side);
    set((state) => {
      const previous = state.connections.find((conn) => conn.id === id);
      const detachedCandidate = previous && getSftpPaneSource(previous, side) === 'remote'
        ? {
            key: getSftpPaneConnectionKey(previous, side),
            request: getSftpPaneConnection(previous, side),
          }
        : undefined;
      const connections = updateConnection(state, id, (current) => ({
        ...current,
        ...(side === 'local'
          ? {
              leftSource: 'local' as const,
              leftConnection: undefined,
              leftTitle: undefined,
              leftProfileId: undefined,
              restorePending: { ...current.restorePending, local: false },
              // The tab title follows the remaining remote pane; without one
              // the tab is local-only and must not keep a stale host name.
              ...(getSftpPaneSource(current, 'remote') === 'remote'
                ? {}
                : { title: 'Local' }),
            }
          : {
              rightSource: 'local' as const,
              sessionId: undefined,
              profileId: undefined,
              connection: { host: '', port: 22, username: '', authMethod: 'password' as const },
              // Keep the left pane's remote title when it is the only remote
              // pane left, so the tab does not lose the host name.
              title: current.leftTitle ?? 'Local',
              restorePending: { ...current.restorePending, remote: false },
            }),
        localOnly:
          side === 'local'
            ? getSftpPaneSource(current, 'remote') !== 'remote'
            : getSftpPaneSource(current, 'local') !== 'remote',
        rightLocal: side === 'remote',
        [getPathKey(side)]: '',
        [getEntriesKey(side)]: [],
        [getLoadingKey(side)]: false,
        [getErrorKey(side)]: undefined,
        [getPaneKey(side)]: createDefaultPaneState(),
        remoteBookmarks: { ...current.remoteBookmarks, [side]: [] },
        resolvedOwners: { ...current.resolvedOwners, [side]: undefined },
        remoteClipboard:
          current.remoteClipboard?.sourceSide === side
            ? undefined
            : current.remoteClipboard,
      }));
      if (detachedCandidate) {
        disconnectUnusedRemoteConnections([detachedCandidate], connections);
      }
      return {
        connections,
        activeConnectionId: id,
      };
    });
  },

  attachRemoteConnection: (id, side, summary, connection, profileId) =>
    set((state) => {
      nextDirectoryListRequestId(`${id}:${side}`);
      const previous = state.connections.find((conn) => conn.id === id);
      const detachedCandidate = previous && getSftpPaneSource(previous, side) === 'remote'
        ? {
            key: getSftpPaneConnectionKey(previous, side),
            request: getSftpPaneConnection(previous, side),
          }
        : undefined;
      const connections = updateConnection(state, id, (current) => {
        const reconnectingRestored = isReconnectingRestoredRemotePane(
          current,
          side,
          connection,
          profileId,
        );
        return {
          ...current,
          ...(side === 'local'
            ? {
                leftSource: 'remote' as const,
                leftConnection: connection,
                leftTitle: summary.title,
                leftProfileId: profileId,
              }
            : {
                rightSource: 'remote' as const,
                sessionId: summary.sessionId,
                profileId,
                title: summary.title,
                connection,
              }),
          localOnly: false,
          rightLocal: side === 'remote' ? false : current.rightLocal,
          [getPathKey(side)]: reconnectingRestored ? current[getPathKey(side)] : '',
          [getEntriesKey(side)]: [],
          [getLoadingKey(side)]: false,
          [getErrorKey(side)]: undefined,
          [getPaneKey(side)]: createDefaultPaneState(),
          restorePending: { ...current.restorePending, [side]: false },
          remoteBookmarks: reconnectingRestored
            ? current.remoteBookmarks
            : { ...current.remoteBookmarks, [side]: [] },
          resolvedOwners: { ...current.resolvedOwners, [side]: undefined },
          remoteClipboard:
            current.remoteClipboard?.sourceSide === side
              ? undefined
              : current.remoteClipboard,
        };
      });
      if (detachedCandidate) {
        disconnectUnusedRemoteConnections([detachedCandidate], connections);
      }
      return {
        connections,
        activeConnectionId: id,
      };
    }),

  removeConnection: (id) => {
    void usePortForwardStore.getState().stopOwnersByPrefix(`sftp:${id}:`);
    clearDirectoryListRequestIdsForConnection(id);
    invalidateDirectoryListingCacheByConnectionId(id);
    set((state) => {
      const closing = state.connections.find((conn) => conn.id === id);
      const connections = state.connections.filter((conn) => conn.id !== id);
      const activeConnectionId =
        state.activeConnectionId === id
          ? connections[connections.length - 1]?.id ?? null
          : state.activeConnectionId;
      if (closing) {
        cancelQueuedPathOperationsForOwner(id);
        disconnectRemotePanes(closing, connections);
      }
      return { connections, activeConnectionId };
    });
  },

  setActiveConnection: (id) => set({ activeConnectionId: id }),

  updateTitle: (id, title) =>
    set((state) => ({
      connections: updateConnection(state, id, (connection) => ({
        ...connection,
        title,
      })),
    })),

  togglePin: (id) =>
    set((state) => {
      const pinnedConnections = state.connections.filter((c) => c.pinned);
      const unpinnedConnections = state.connections.filter((c) => !c.pinned);
      const target = state.connections.find((c) => c.id === id);
      if (!target) return state;

      const nextPinned = !target.pinned;
      const updated = { ...target, pinned: nextPinned };

      if (nextPinned) {
        return {
          connections: [
            ...pinnedConnections,
            updated,
            ...unpinnedConnections.filter((c) => c.id !== id),
          ],
        };
      }

      return {
        connections: [
          ...pinnedConnections.filter((c) => c.id !== id),
          updated,
          ...unpinnedConnections.filter((c) => c.id !== id),
        ],
      };
    }),

  reorderConnections: (activeId, insertIndex) =>
    set((state) => {
      const active = state.connections.find((c) => c.id === activeId);
      if (!active) return state;

      const pinnedCount = state.connections.filter((c) => c.pinned).length;
      const minIndex = active.pinned ? 0 : pinnedCount;
      // Pinned tabs must stay inside the pinned group at the front.
      const maxIndex = active.pinned
        ? pinnedCount - 1
        : state.connections.length - 1;
      const targetIndex = Math.min(Math.max(minIndex, insertIndex), maxIndex);

      const others = state.connections.filter((c) => c.id !== activeId);
      others.splice(targetIndex, 0, active);

      return { connections: others };
    }),

  setPath: (id, side, path) =>
    set((state) => ({
      connections: updateConnection(state, id, (connection) => ({
        ...connection,
        [getPathKey(side)]: path,
      })),
    })),

  setEntries: (id, side, entries) =>
    set((state) => ({
      connections: updateConnection(state, id, (connection) => ({
        ...connection,
        [getEntriesKey(side)]: entries,
      })),
    })),

  mergeResolvedOwners: (id, side, owners) =>
    set((state) => {
      const target = state.connections.find((connection) => connection.id === id);
      if (!target) return state;
      const existing = target.resolvedOwners?.[side];
      const nextOwnerNames = { ...existing?.ownerNames, ...owners.ownerNames };
      const nextGroupNames = { ...existing?.groupNames, ...owners.groupNames };
      const unchanged = existing !== undefined
        && Object.keys(nextOwnerNames).length === Object.keys(existing.ownerNames).length
        && Object.keys(nextGroupNames).length === Object.keys(existing.groupNames).length
        && Object.entries(owners.ownerNames).every(([uid, name]) => existing.ownerNames[Number(uid)] === name)
        && Object.entries(owners.groupNames).every(([gid, name]) => existing.groupNames[Number(gid)] === name);
      if (unchanged) return state;
      return {
        connections: updateConnection(state, id, (connection) => ({
          ...connection,
          resolvedOwners: {
            ...connection.resolvedOwners,
            [side]: {
              ownerNames: nextOwnerNames,
              groupNames: nextGroupNames,
            },
          },
        })),
      };
    }),

  setLoading: (id, side, loading) =>
    set((state) => ({
      connections: updateConnection(state, id, (connection) => ({
        ...connection,
        [getLoadingKey(side)]: loading,
      })),
    })),

  setError: (id, side, error, hostKeyError) =>
    set((state) => ({
      connections: updateConnection(state, id, (connection) => {
        const paneKey = getPaneKey(side);
        const pane = connection[paneKey];
        return {
          ...connection,
          [getErrorKey(side)]: error,
          [paneKey]: pane.hostKeyError === hostKeyError ? pane : { ...pane, hostKeyError },
        };
      }),
    })),

  updateConnectionRequest: (id, side, request) =>
    set((state) => ({
      connections: updateConnection(state, id, (connection) => ({
        ...connection,
        ...(side === 'local'
          ? { leftConnection: request }
          : { connection: request }),
      })),
    })),

  setPaneState: (id, side, patch) =>
    set((state) => ({
      connections: updateConnection(state, id, (connection) => {
        const paneKey = getPaneKey(side);
        const current = connection[paneKey];
        const nextPatch = typeof patch === 'function' ? patch(current) : patch;
        return {
          ...connection,
          [paneKey]: { ...current, ...nextPatch },
        };
      }),
    })),

  setRemoteClipboard: (id, clipboard) =>
    set((state) => ({
      connections: updateConnection(state, id, (connection) => ({
        ...connection,
        remoteClipboard: clipboard,
      })),
    })),

  hydrateSftpBookmarks: async (host, port, username, connectionId, side) => {
    try {
      const rows = await invokeListSftpBookmarks(host, port, username);
      const paths = rows
        .filter((r) => r.side === side)
        .map((r) => r.path);
      if (paths.length === 0) return;
      set((state) => ({
        connections: updateConnection(state, connectionId, (connection) => {
          if (getSftpPaneSource(connection, side) !== 'remote') return connection;
          const paneConnection = getSftpPaneConnection(connection, side);
          if (
            paneConnection.host !== host
            || paneConnection.port !== port
            || paneConnection.username !== username
          ) {
            return connection;
          }
          return {
            ...connection,
            remoteBookmarks: {
              ...connection.remoteBookmarks,
              [side]: [...new Set([...connection.remoteBookmarks[side], ...paths])],
            },
          };
        }),
      }));
      logger.info(`loaded ${paths.length} SFTP bookmarks for ${username}@${host}`);
    } catch (error) {
      logger.error('failed to hydrate SFTP bookmarks', error);
    }
  },

  addRemoteBookmark: (id, side, path) => {
    const connection = useSftpStore.getState().connections.find((c) => c.id === id);
    set((state) => ({
      connections: updateConnection(state, id, (conn) => ({
        ...conn,
        remoteBookmarks: {
          ...conn.remoteBookmarks,
          [side]: conn.remoteBookmarks[side].includes(path)
            ? conn.remoteBookmarks[side]
            : [...conn.remoteBookmarks[side], path],
        },
      })),
    }));
    // Write-through to SQLite (fire-and-forget)
    if (connection) {
      const paneConnection = getSftpPaneConnection(connection, side);
      const now = Date.now();
      safeInvoke(invokeAddSftpBookmark, {
        id: `${paneConnection.host}:${paneConnection.port}:${paneConnection.username}:${side}:${path}`,
        host: paneConnection.host,
        port: paneConnection.port,
        username: paneConnection.username,
        path,
        side,
        createdAt: now,
      });
    }
  },

  removeRemoteBookmark: (id, side, path) => {
    const connection = useSftpStore.getState().connections.find((c) => c.id === id);
    set((state) => ({
      connections: updateConnection(state, id, (conn) => ({
        ...conn,
        remoteBookmarks: {
          ...conn.remoteBookmarks,
          [side]: conn.remoteBookmarks[side].filter((p) => p !== path),
        },
      })),
    }));
    // Write-through to SQLite (fire-and-forget)
    if (connection) {
      const paneConnection = getSftpPaneConnection(connection, side);
      const bookmarkId = `${paneConnection.host}:${paneConnection.port}:${paneConnection.username}:${side}:${path}`;
      safeInvoke(invokeRemoveSftpBookmark, bookmarkId);
    }
  },

  setSplitRatio: (id, ratio) =>
    set((state) => ({
      connections: updateConnection(state, id, (connection) => ({
        ...connection,
        splitRatio: ratio,
      })),
    })),
}));

registerMemoryInventoryProvider('sftp', () => {
  const connections = useSftpStore.getState().connections;
  let totalLoadedEntries = 0;
  for (const conn of connections) {
    totalLoadedEntries += conn.localEntries.length + conn.remoteEntries.length;
  }
  const cacheStats = getDirectoryListingCacheStats();
  return {
    connectionTabs: connections.length,
    totalLoadedEntries,
    cachedDirectories: cacheStats.cachedDirectories,
    cachedEntries: cacheStats.totalCachedEntries,
  };
});
