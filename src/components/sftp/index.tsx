import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FolderIcon } from 'lucide-react';
import { useI18n } from '@/hooks/useI18n';
import { useAppStore } from '@/stores/appStore';
import { useProfileStore } from '@/stores/profileStore';
import {
  getSftpPaneConnection,
  getSftpPaneConnectionKey,
  getSftpPaneSource,
  useSftpStore,
  type SftpSide,
} from '@/stores/sftpStore';
import { EmptyState } from '@/components/ui/empty-state';
import { Button } from '@/components/ui/button';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import { SplitPane } from '@/components/ui/split-pane';
import { SftpPane } from './sftp-pane';
import { SftpTabBar } from './sftp-tab-bar';
import { SftpTabSwitcher } from './sftp-tab-switcher';
import { SftpTabContextMenu } from './sftp-tab-context-menu';
import { SftpNewConnectionMenu } from './sftp-new-connection-menu';
import { PromptDialog, PermissionsDialog } from './sftp-dialogs';
import { SftpPropertiesDialog } from './sftp-properties-dialog';
import { SftpPreviewDialog } from './sftp-preview-dialog';
import { SftpUploadConflictDialog } from './sftp-upload-conflict-dialog';
import { SftpDndContext, type SftpDndPayload } from './sftp-dnd-context';
import { TransferProgress } from './transfer-progress';
import { HostKeyDialog } from '@/components/terminal/host-key-dialog';
import { useSftpPaneActions, type PendingUploadConflict, type UploadConflictAction } from '@/hooks/useSftpPaneActions';
import { useLocalDirectory } from '@/hooks/useLocalDirectory';
import { useSftpConnection } from '@/hooks/useSftpConnection';
import { useSftpConnectionOpener } from '@/hooks/useSftpConnectionOpener';
import { useConnectSession } from '@/hooks/useConnectSession';
import { useSystemFileDrop } from '@/hooks/useSystemFileDrop';
import { useToast } from '@/hooks/useToast';
import { getBackendDirectoryListRequestKey, nextDirectoryListRequestId } from '@/hooks/utils';
import { invokeCancelRemoteCopy, invokeListLocalDirectory, invokeListRemoteDirectory } from '@/lib/ipc/tauri';
import { sshRouteKey } from '@/lib/connections/ssh-route';
import { consumePendingSftpConnectRequest } from '@/lib/host/host-navigation';
import { getLocalizedErrorMessage } from '@/lib/error';
import { getPlatform } from '@/lib/platform';
import { normalizePortablePath, parentPortablePath, portableBaseName, posixBaseName } from '@/lib/path-utils';
import {
  cancelQueuedPathOperation,
  registerPathOwnerCancellation,
  runPathOperation,
  useTransferStore,
} from '@/stores/transferStore';
import type { ConnectionProfile, RemoteConnectionRequest, RemoteFileKind, UploadConflictPolicy } from '@/types';
import { serializeSftpWorkspace } from '@/lib/sftp/sftp-workspace';
import {
  isPaneReadyForDrop,
  isTransferTargetCurrent,
  isTransferTargetEntriesReady,
} from '@/lib/sftp/transfer-target';
import {
  clearSftpWorkspace,
  flushSftpWorkspace,
  stageSftpWorkspace,
} from '@/lib/sftp/sftp-workspace-persistence';
import { createLogger } from '@/lib/logger';
import {
  copyRemoteTransferBatch,
  removeTransferResumeCandidate,
  upsertTransferResumeCandidate,
  type TransferResumeCandidate,
} from '@/lib/sftp/transfer-resume';

const logger = createLogger('sftp-workspace');

const Sftp: React.FC = () => {
  const { t } = useI18n();
  const connections = useSftpStore((state) => state.connections);
  const activeConnectionId = useSftpStore((state) => state.activeConnectionId);
  const connection = connections.find((c) => c.id === activeConnectionId);
  const addLocalConnection = useSftpStore((state) => state.addLocalConnection);
  const restoreWorkspace = useAppStore((state) => state.restoreWorkspace);
  const {
    open: openSftpConnection,
    verifyHostKey,
    hostKeyDialog,
    closeHostKeyDialog,
  } = useSftpConnectionOpener();

  const [newConnectionMenuOpen, setNewConnectionMenuOpen] = useState(false);
  const [tabContextMenu, setTabContextMenu] = useState<{
    connection: ReturnType<typeof useSftpStore.getState>['connections'][number];
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    const handleNewConnectionRequest = (): void => setNewConnectionMenuOpen((prev) => !prev);
    document.addEventListener('shellspan:new-sftp-connection', handleNewConnectionRequest);
    return () => document.removeEventListener('shellspan:new-sftp-connection', handleNewConnectionRequest);
  }, []);

  useEffect(() => {
    const openByProfileId = (
      profileId: string | undefined,
      initialDirectory?: string,
      locationRequest?: import('@/stores/sftpStore').SftpLocationRequest,
    ): boolean => {
      const profile = profileId ? useProfileStore.getState().getProfile(profileId) : undefined;
      if (!profile) return false;
      void openSftpConnection(profile, undefined, 'remote', locationRequest ?? initialDirectory);
      return true;
    };
    const handleConnectSftpProfile = (event: Event): void => {
      if (event.defaultPrevented) return;
      const detail = (event as CustomEvent<{
        profileId?: string;
        target?: 'terminal' | 'sftp';
        initialDirectory?: string;
        locationRequest?: import('@/stores/sftpStore').SftpLocationRequest;
      }>).detail;
      if (detail?.target !== 'sftp') return;
      if (openByProfileId(detail.profileId, detail.initialDirectory, detail.locationRequest)) {
        event.preventDefault();
      }
    };
    const pending = consumePendingSftpConnectRequest();
    if (pending) {
      openByProfileId(pending.profileId, pending.initialDirectory, pending.locationRequest);
    }
    document.addEventListener('shellspan:connect-profile', handleConnectSftpProfile);
    return () => document.removeEventListener('shellspan:connect-profile', handleConnectSftpProfile);
  }, [openSftpConnection]);

  useEffect(() => {
    if (!restoreWorkspace) {
      void clearSftpWorkspace().catch((error) => {
        logger.error('failed to clear SFTP workspace', error);
      });
      return;
    }
    if (connections.some((connection) => connection.pendingConnection)) return;
    stageSftpWorkspace(serializeSftpWorkspace(connections, activeConnectionId));
    const timer = window.setTimeout(() => {
      void flushSftpWorkspace().catch((error) => {
        logger.error('failed to save SFTP workspace', error);
      });
    }, 500);
    return () => window.clearTimeout(timer);
  }, [activeConnectionId, connections, restoreWorkspace]);

  if (!connection) {
    return (
      <div data-sftp-workspace className="flex h-full flex-col bg-app-bg">
        <SftpTabSwitcher />
        <SftpTabBar
          onNewTabClick={() => setNewConnectionMenuOpen(true)}
          onTabContextMenu={(conn, x, y) => setTabContextMenu({ connection: conn, x, y })}
        />
        <div className="relative min-h-0 flex-1">
          <div className="flex h-full items-center justify-center">
            <EmptyState
              icon={<FolderIcon />}
              title={t('sftp.empty')}
              description={t('sftp.empty.openFromWorkbench')}
              action={
                <Button
                  variant="default"
                  size="sm"
                  onClick={() => setNewConnectionMenuOpen(true)}
                >
                  {t('sftp.empty.open')}
                </Button>
              }
            />
          </div>
          <SftpNewConnectionMenu
            open={newConnectionMenuOpen}
            onClose={() => setNewConnectionMenuOpen(false)}
            onConnect={openSftpConnection}
            onOpenLocal={addLocalConnection}
          />
        </div>
        <TransferProgress />
        <SftpTabContextMenu
          open={!!tabContextMenu}
          x={tabContextMenu?.x ?? 0}
          y={tabContextMenu?.y ?? 0}
          connection={tabContextMenu?.connection ?? null}
          onClose={() => setTabContextMenu(null)}
        />
        <HostKeyDialog
          open={hostKeyDialog.open}
          onClose={closeHostKeyDialog}
          host={hostKeyDialog.host}
          port={hostKeyDialog.port}
          fingerprint={hostKeyDialog.fingerprint}
          mismatch={hostKeyDialog.mismatch}
          onTrust={hostKeyDialog.onTrust}
        />
      </div>
    );
  }

  return (
    <>
      <SftpTabSwitcher />
      <SftpContent
        key={connection.id}
        connection={connection}
        newConnectionMenuOpen={newConnectionMenuOpen}
        setNewConnectionMenuOpen={setNewConnectionMenuOpen}
        tabContextMenu={tabContextMenu}
        setTabContextMenu={setTabContextMenu}
        openSftpConnection={openSftpConnection}
        verifyHostKey={verifyHostKey}
      />
      <HostKeyDialog
        open={hostKeyDialog.open}
        onClose={closeHostKeyDialog}
        host={hostKeyDialog.host}
        port={hostKeyDialog.port}
        fingerprint={hostKeyDialog.fingerprint}
        mismatch={hostKeyDialog.mismatch}
        onTrust={hostKeyDialog.onTrust}
      />
    </>
  );
};

interface SftpContentProps {
  connection: ReturnType<typeof useSftpStore.getState>['connections'][number];
  newConnectionMenuOpen: boolean;
  setNewConnectionMenuOpen: (v: boolean) => void;
  tabContextMenu: {
    connection: ReturnType<typeof useSftpStore.getState>['connections'][number];
    x: number;
    y: number;
  } | null;
  setTabContextMenu: (
    value: {
      connection: ReturnType<typeof useSftpStore.getState>['connections'][number];
      x: number;
      y: number;
    } | null,
  ) => void;
  openSftpConnection: (profile: ConnectionProfile, targetConnectionId?: string, targetSide?: SftpSide) => Promise<void>;
  verifyHostKey: (connection: RemoteConnectionRequest, onVerified: () => void) => Promise<void>;
}

interface UploadQueue {
  // Bound once at enqueue time; conflict resolution must never use a newer
  // render's pane connections or action callbacks.
  process: () => Promise<void>;
  paths: string[];
  destination: string;
  side: 'local' | 'remote';
  index: number;
  accepted: string[];
  policies: UploadConflictPolicy[];
  remembered: UploadConflictAction | undefined;
  sourceSide?: SftpSide;
  sourceLocal: boolean;
  sourceMetadata?: Record<string, { kind?: RemoteFileKind; size?: number; modifiedAt?: number }>;
  localParentCache?: Map<string, Awaited<ReturnType<typeof invokeListLocalDirectory>>['entries']>;
  // Id of the pending transfer row created while the batch waited in the
  // chain. The real operation reuses it (addOperation merges by id) so the
  // row keeps its list position when the batch starts.
  operationId?: string;
  // Set when the user cancels the batch while it is still queued (pending);
  // the chain task skips it once its turn comes.
  cancelled?: boolean;
  // Guards against duplicate resolution clicks during exit animation or async work.
  awaitingConflict?: boolean;
}

export const SftpContent: React.FC<SftpContentProps> = ({
  connection,
  newConnectionMenuOpen,
  setNewConnectionMenuOpen,
  tabContextMenu,
  setTabContextMenu,
  openSftpConnection,
  verifyHostKey,
}) => {
  const { t } = useI18n();
  const sftpVisible = useAppStore((state) => state.activeSection === 'sftp');
  const leftSource = getSftpPaneSource(connection, 'local');
  const rightSource = getSftpPaneSource(connection, 'remote');
  const rightConnecting = connection.connectionAttemptIds?.remote !== undefined;
  const leftIsLocal = leftSource === 'local';
  const rightIsLocal = rightSource === 'local';
  const enqueueUploadBatchRef = useRef<((input: Omit<UploadQueue, 'process'>) => void) | null>(null);
  const enqueueLeftLocalUpload = useCallback(
    (paths: string[], destination: string): void => {
      if (!destination) return;
      enqueueUploadBatchRef.current?.({
        paths,
        destination,
        side: 'local',
        sourceLocal: true,
        index: 0,
        accepted: [],
        policies: [],
        remembered: undefined,
      });
    },
    [],
  );
  const enqueueRightLocalUpload = useCallback(
    (paths: string[], destination: string): void => {
      if (!destination) return;
      enqueueUploadBatchRef.current?.({
        paths,
        destination,
        side: 'remote',
        sourceLocal: true,
        index: 0,
        accepted: [],
        policies: [],
        remembered: undefined,
      });
    },
    [],
  );
  const localActions = useSftpPaneActions(connection, 'local', leftIsLocal, enqueueLeftLocalUpload);
  const remoteActions = useSftpPaneActions(connection, 'remote', rightIsLocal, enqueueRightLocalUpload);
  const { loadLocalDirectory } = useLocalDirectory(connection, 'local');
  const { loadLocalDirectory: loadRightLocalDirectory } = useLocalDirectory(connection, 'remote');
  const leftRemote = useSftpConnection(connection, 'local');
  const rightRemote = useSftpConnection(connection, 'remote');
  const { error, info } = useToast();
  const setPaneState = useSftpStore((state) => state.setPaneState);
  const setPaneLocal = useSftpStore((state) => state.setPaneLocal);
  const setSplitRatio = useSftpStore((state) => state.setSplitRatio);
  const addLocalConnection = useSftpStore((state) => state.addLocalConnection);
  const addTransferOperation = useTransferStore((state) => state.addOperation);
  const markTransferRunning = useTransferStore((state) => state.markOperationRunning);
  const markTransferCompleted = useTransferStore((state) => state.markOperationCompleted);
  const markTransferFailed = useTransferStore((state) => state.markOperationFailed);
  const markTransferCancelled = useTransferStore((state) => state.markOperationCancelled);
  const removeTransferOperation = useTransferStore((state) => state.removeOperation);

  const reconnectRestoredPane = useCallback((side: SftpSide): void => {
    const profileId = side === 'local' ? connection.leftProfileId : connection.profileId;
    if (!profileId) return;
    const profile = useProfileStore.getState().getProfile(profileId);
    if (!profile) return;
    void openSftpConnection(profile, connection.id, side);
  }, [connection.id, connection.leftProfileId, connection.profileId, openSftpConnection]);

  const { openLocal } = useConnectSession();
  const openTerminalForPane = useCallback((side: SftpSide): void => {
    const path = side === 'local' ? connection.localPath : connection.remotePath;
    if (!path) return;
    if (getSftpPaneSource(connection, side) === 'local') {
      void openLocal(undefined, { initialDirectory: path });
      return;
    }
    const profileId = side === 'local' ? connection.leftProfileId : connection.profileId;
    if (!profileId) return;
    document.dispatchEvent(new CustomEvent('shellspan:connect-profile', {
      detail: { profileId, target: 'terminal', initialDirectory: path },
    }));
  }, [connection, openLocal]);

  const selectedRemotePaths = useMemo(
    () => new Set(connection.remotePane.selectedPaths),
    [connection.remotePane.selectedPaths],
  );
  const selectedLocalPaths = useMemo(
    () => new Set(connection.localPane.selectedPaths),
    [connection.localPane.selectedPaths],
  );
  const handleLocalSelectedPathsChange = useCallback(
    (paths: Set<string>): void => {
      setPaneState(connection.id, 'local', { selectedPaths: Array.from(paths) });
    },
    [connection.id, setPaneState],
  );
  const handleRemoteSelectedPathsChange = useCallback(
    (paths: Set<string>): void => {
      setPaneState(connection.id, 'remote', { selectedPaths: Array.from(paths) });
    },
    [connection.id, setPaneState],
  );

  const uploadQueueRef = useRef<UploadQueue | null>(null);
  // FIFO chain of upload batches: a drag/drop that arrives while another batch
  // is still running (or waiting on a conflict dialog) is queued instead of
  // rejected.
  const uploadChainRef = useRef<Promise<void>>(Promise.resolve());
  // Signalled by handleUploadConflictResolution when the active batch ends
  // (completed or cancelled), releasing the next queued batch.
  const uploadBatchDoneRef = useRef<(() => void) | null>(null);
  const uploadQueueMountedRef = useRef(true);
  const ownedUploadBatchCancelsRef = useRef(new Set<() => void>());
  const [uploadConflict, setUploadConflict] = useState<PendingUploadConflict | undefined>(undefined);
  const [sourceTargetSide, setSourceTargetSide] = useState<SftpSide | null>(null);
  const [activePaneSide, setActivePaneSide] = useState<SftpSide>('local');

  useEffect(() => {
    if (!newConnectionMenuOpen) {
      setSourceTargetSide(null);
    }
  }, [newConnectionMenuOpen]);

  const releaseUploadBatch = useCallback((): void => {
    if (uploadQueueRef.current) {
      uploadQueueRef.current.cancelled = true;
      uploadQueueRef.current.awaitingConflict = false;
    }
    uploadQueueRef.current = null;
    if (uploadQueueMountedRef.current) setUploadConflict(undefined);
    const resolve = uploadBatchDoneRef.current;
    uploadBatchDoneRef.current = null;
    resolve?.();
  }, []);

  useEffect(() => {
    uploadQueueMountedRef.current = true;
    return () => {
      uploadQueueMountedRef.current = false;
      for (const cancel of [...ownedUploadBatchCancelsRef.current]) cancel();
      ownedUploadBatchCancelsRef.current.clear();
    };
  }, []);

  const leftPaneRef = useRef<HTMLDivElement>(null);
  const rightPaneRef = useRef<HTMLDivElement>(null);

  const sourceBaseName = (path: string, sourceLocal: boolean): string =>
    (sourceLocal ? portableBaseName(path) : posixBaseName(path));

  const normalizeComparableLocalPath = (value: string): string => {
    const isPosixAbsolute = value.startsWith('/') && !value.startsWith('//');
    let normalized = isPosixAbsolute ? value : normalizePortablePath(value);
    while (normalized.length > 1 && normalized.endsWith('/')) {
      normalized = normalized.slice(0, -1);
    }
    return /^[A-Za-z]:/.test(normalized) || normalized.startsWith('//')
      ? normalized.toLowerCase()
      : normalized;
  };

  const localPathsEqual = (left: string, right: string): boolean =>
    normalizeComparableLocalPath(left) === normalizeComparableLocalPath(right);

  const isLocalSameOrDescendant = (ancestor: string, target: string): boolean => {
    const normalizedAncestor = normalizeComparableLocalPath(ancestor);
    const normalizedTarget = normalizeComparableLocalPath(target);
    return (
      normalizedTarget === normalizedAncestor
      || normalizedTarget.startsWith(normalizedAncestor === '/' ? '/' : `${normalizedAncestor}/`)
    );
  };

  const remoteDestinationPath = (directory: string, sourcePath: string, sourceLocal: boolean): string => {
    const base = directory === '/' ? '' : directory.replace(/\/+$/, '');
    return `${base}/${sourceBaseName(sourcePath, sourceLocal)}`;
  };

  const processUploadQueue = React.useCallback(async () => {
    const queue = uploadQueueRef.current;
    if (!queue) return;
    // The batch may have been cancelled from its pending row while a conflict
    // dialog was open; never dispatch a cancelled batch.
    if (queue.cancelled) {
      uploadQueueRef.current = null;
      if (uploadQueueMountedRef.current) setUploadConflict(undefined);
      return;
    }

    let detachedListing: Awaited<ReturnType<typeof invokeListLocalDirectory>> | Awaited<ReturnType<typeof invokeListRemoteDirectory>> | undefined;
    if (!queue.localParentCache) {
      queue.localParentCache = new Map();
    }
    const localParentCache = queue.localParentCache;
    while (queue.index < queue.paths.length) {
      // Read the latest entries on every conflict check: a refresh landing
      // while the queue waits on a conflict dialog must not be judged against
      // the snapshot taken when the queue started.
      const latestConnection = useSftpStore
        .getState()
        .connections.find((candidate) => candidate.id === connection.id);
      const originalSource = getSftpPaneSource(connection, queue.side);
      // A pane may now show another host/directory, or still be loading/errored.
      // Never use an unready listing to decide whether an entry can be overwritten.
      const latestEntries = isTransferTargetEntriesReady(connection, latestConnection, queue.side, queue.destination)
        ? (queue.side === 'local' ? latestConnection.localEntries : latestConnection.remoteEntries)
        : (detachedListing ??= originalSource === 'local'
          ? await invokeListLocalDirectory(queue.destination)
          : await invokeListRemoteDirectory({
            ...getSftpPaneConnection(connection, queue.side), path: queue.destination,
            requestKey: getBackendDirectoryListRequestKey(`${connection.id}:conflict:${queue.operationId}`),
            requestId: nextDirectoryListRequestId(`${connection.id}:conflict:${queue.operationId}`),
          })).entries;
      if (queue.cancelled) return;
      const targetLocal = queue.side === 'local' ? leftIsLocal : rightIsLocal;
      const platform = getPlatform();
      const caseInsensitiveTarget = targetLocal && (platform === 'macos' || platform === 'windows');
      const conflictKey = (entryName: string): string =>
        (caseInsensitiveTarget ? entryName.toLowerCase() : entryName);
      const existingByName = new Map(latestEntries.map((entry) => [conflictKey(entry.name), entry]));
      // Names claimed earlier in this batch are not in the listing yet, but
      // they will be once the upload runs. Count them as conflicts too,
      // otherwise a second same-name file would be dispatched with a 'fail'
      // policy and silently never arrive.
      for (const acceptedPath of queue.accepted) {
        const acceptedName = sourceBaseName(acceptedPath, queue.sourceLocal);
        const acceptedKey = conflictKey(acceptedName);
        if (!existingByName.has(acceptedKey)) {
          existingByName.set(acceptedKey, { path: acceptedPath, name: acceptedName, kind: 'file' });
        }
      }

      const path = queue.paths[queue.index];
      const name = sourceBaseName(path, queue.sourceLocal);

      // Finder/Explorer can report a system drop back onto the directory the
      // item already belongs to. Ignore it before presenting a false conflict.
      if (
        targetLocal &&
        queue.sourceLocal &&
        (localPathsEqual(parentPortablePath(path), queue.destination)
          || isLocalSameOrDescendant(path, queue.destination))
      ) {
        queue.index += 1;
        continue;
      }

      const existing = existingByName.get(conflictKey(name));

      if (!existing) {
        queue.accepted.push(path);
        queue.policies.push('fail');
        queue.index += 1;
        continue;
      }

      const defaultConflictPolicy = useAppStore.getState().sftpConflictPolicy;
      if (defaultConflictPolicy !== 'ask') {
        if (defaultConflictPolicy === 'overwrite') {
          queue.accepted.push(path);
          queue.policies.push('overwrite');
        }
        queue.index += 1;
        continue;
      }

      if (queue.remembered) {
        if (
          queue.remembered === 'overwrite' ||
          queue.remembered === 'replace'
        ) {
          queue.accepted.push(path);
          queue.policies.push(queue.remembered);
        }
        queue.index += 1;
        continue;
      }

      const remainingConflicts = queue.paths
        .slice(queue.index + 1)
        .reduce(
          (count, remainingPath) =>
            count + (existingByName.has(conflictKey(sourceBaseName(remainingPath, queue.sourceLocal))) ? 1 : 0),
          0,
        );

      let sourceMeta = queue.sourceMetadata?.[path];
      if (!sourceMeta && queue.sourceLocal) {
        const localCandidates = [
          ...(latestConnection && getSftpPaneSource(latestConnection, 'local') === 'local'
            ? latestConnection.localEntries
            : []),
          ...(latestConnection && getSftpPaneSource(latestConnection, 'remote') === 'local'
            ? latestConnection.remoteEntries
            : []),
        ];
        const matchedLocal = localCandidates.find((entry) => localPathsEqual(entry.path, path));
        if (matchedLocal) {
          sourceMeta = { kind: matchedLocal.kind, size: matchedLocal.size, modifiedAt: matchedLocal.modifiedAt };
        } else {
          try {
            const parentDir = parentPortablePath(path);
            if (parentDir && !localPathsEqual(parentDir, path)) {
              let parentEntries = localParentCache.get(parentDir);
              if (!parentEntries) {
                const parentListing = await invokeListLocalDirectory(parentDir);
                if (queue.cancelled) return;
                parentEntries = parentListing.entries;
                localParentCache.set(parentDir, parentEntries);
              }
              const found = parentEntries.find((entry) => localPathsEqual(entry.path, path));
              if (found) {
                sourceMeta = { kind: found.kind, size: found.size, modifiedAt: found.modifiedAt };
              }
            }
          } catch {
            // Optional metadata lookup: never block conflict resolution on stat failure.
          }
        }
      }

      queue.awaitingConflict = true;
      setUploadConflict({
        localPath: path,
        targetName: name,
        existingKind: existing.kind,
        remainingConflicts,
        existingSize: existing.size,
        existingModifiedAt: existing.modifiedAt,
        sourceKind: sourceMeta?.kind,
        sourceSize: sourceMeta?.size,
        sourceModifiedAt: sourceMeta?.modifiedAt,
        destinationPath: queue.destination,
      });
      return;
    }

    try {
      if (queue.accepted.length > 0) {
        const targetLocal = queue.side === 'local' ? leftIsLocal : rightIsLocal;
        if (targetLocal && queue.sourceLocal) {
          const targetActions = queue.side === 'local' ? localActions : remoteActions;
          await targetActions.copyWithPolicies(
            queue.accepted,
            queue.destination,
            queue.policies,
            queue.operationId,
          );
        } else if (targetLocal && queue.sourceSide) {
          const sourceRemote = queue.sourceSide === 'local' ? leftRemote : rightRemote;
          const sourceConnectionKey = getSftpPaneConnectionKey(connection, queue.sourceSide);
          await runPathOperation(
            [{ connectionId: sourceConnectionKey, paths: queue.accepted }],
            () => sourceRemote.downloadRemotePaths(
              queue.accepted,
              queue.destination,
              queue.operationId,
              queue.policies,
            ),
            {
              ownerId: connection.id,
              queueKey: queue.operationId,
              onQueued: () => info(t('sftp.transfer.queued')),
            },
          );
        } else if (queue.sourceLocal) {
          const targetActions = queue.side === 'local' ? localActions : remoteActions;
          await targetActions.uploadWithPolicies(
            queue.accepted,
            queue.destination,
            queue.policies,
            queue.operationId,
          );
        } else if (queue.sourceSide) {
          const sourceConnectionKey = getSftpPaneConnectionKey(connection, queue.sourceSide);
          const destinationConnectionKey = getSftpPaneConnectionKey(connection, queue.side);
          const operationId = queue.operationId ?? `${connection.id}-remote-copy-${crypto.randomUUID()}`;
          const request = {
            sourceConnection: getSftpPaneConnection(connection, queue.sourceSide),
            destinationConnection: getSftpPaneConnection(connection, queue.side),
            sourcePaths: queue.accepted,
            destinationDirectory: queue.destination,
            conflictPolicies: queue.policies,
            operationId,
          };
          const sourceProfileId = queue.sourceSide === 'local'
            ? connection.leftProfileId
            : connection.profileId;
          const destinationProfileId = queue.side === 'local'
            ? connection.leftProfileId
            : connection.profileId;
          const resumeCandidate: TransferResumeCandidate | undefined =
            sourceProfileId && destinationProfileId
              ? {
                  schemaVersion: 1,
                  operationId,
                  sourceProfileId,
                  destinationProfileId,
                  sourceRouteKey: sshRouteKey(request.sourceConnection),
                  destinationRouteKey: sshRouteKey(request.destinationConnection),
                  sourcePaths: [...queue.accepted],
                  destinationDirectory: queue.destination,
                  conflictPolicies: [...queue.policies],
                  createdAt: new Date().toISOString(),
                }
              : undefined;
          const targetRemote = queue.side === 'local' ? leftRemote : rightRemote;
          const transferScopes = [
            { connectionId: sourceConnectionKey, paths: queue.accepted },
            {
              connectionId: destinationConnectionKey,
              paths: queue.accepted.map((path) =>
                remoteDestinationPath(queue.destination, path, queue.sourceLocal),
              ),
            },
          ];
          let remoteCopyAttempt = 0;
          const runRemoteCopy = async (): Promise<void> => {
            remoteCopyAttempt += 1;
            const attemptId = remoteCopyAttempt === 1 ? operationId : `${operationId}:attempt-${remoteCopyAttempt}`;
            request.operationId = attemptId;
            markTransferRunning(operationId);
            useTransferStore.getState().setOperationAttempt(
              operationId,
              attemptId,
              () => invokeCancelRemoteCopy(attemptId),
            );
            try {
              const savePending = resumeCandidate && (() => upsertTransferResumeCandidate({
                ...resumeCandidate,
                sourcePaths: request.sourcePaths,
                conflictPolicies: request.conflictPolicies,
              }));
              await savePending?.();
              if (
                useTransferStore.getState().operations.find(
                  (item) => item.operationId === operationId,
                )?.status === 'cancelling'
              ) {
                markTransferCancelled(operationId);
                if (resumeCandidate) {
                  await removeTransferResumeCandidate(operationId);
                }
                return;
              }
              await copyRemoteTransferBatch(request, savePending);
              if (
                useTransferStore.getState().operations.find(
                  (item) => item.operationId === operationId,
                )?.status === 'cancelling'
              ) {
                markTransferCancelled(operationId);
                if (resumeCandidate) {
                  await removeTransferResumeCandidate(operationId);
                }
                return;
              }
              markTransferCompleted(operationId);
              if (resumeCandidate) {
                await removeTransferResumeCandidate(operationId).catch((cleanupError: unknown) =>
                  logger.warn('Failed to remove the completed transfer recovery entry', cleanupError),
                );
              }
              targetRemote.invalidatePaneListingCache();
              await targetRemote.loadRemoteDirectory(queue.destination, () => isTransferTargetCurrent(
                connection,
                useSftpStore.getState().connections.find((item) => item.id === connection.id),
                queue.side,
                queue.destination,
              ));
            } catch (copyError) {
              const operation = useTransferStore.getState().operations.find(
                (item) => item.operationId === operationId,
              );
              if (operation?.status === 'cancelling') {
                markTransferCancelled(operationId);
                if (resumeCandidate) {
                  await removeTransferResumeCandidate(operationId);
                }
                return;
              }
              markTransferFailed(
                operationId,
                getLocalizedErrorMessage(copyError),
              );
              throw copyError;
            }
          };
          try {
            await runPathOperation(
              transferScopes,
              async () => {
                addTransferOperation({
                  operationId,
                  kind: 'remote-copy',
                  ownerId: connection.id,
                  connectionId: sourceConnectionKey,
                  paths: queue.accepted,
                  pathScopes: transferScopes,
                  currentPath: queue.accepted[0],
                  totalBytes: 0,
                  processedBytes: 0,
                  totalSteps: queue.accepted.length,
                  completedSteps: 0,
                  status: 'running',
                  retry: runRemoteCopy,
                  cancel: () => invokeCancelRemoteCopy(operationId),
                  onDiscard: resumeCandidate
                    ? () => removeTransferResumeCandidate(operationId)
                    : undefined,
                });
                await runRemoteCopy();
              },
              {
                ownerId: connection.id,
                queueKey: operationId,
                onQueued: () => info(t('sftp.transfer.queued')),
              },
            );
          } catch {
            // The task row keeps the failure and retry action visible.
          }
        }
      }
    } catch {
      // The remote-to-local download branch rethrows on failure (unlike the
      // other branches, which report through the transfer store). Surface it
      // here so the rejection is never unhandled; the finally block below
      // still releases the queue so later drops are not blocked forever.
      error(t('sftp.transfer.downloadFailed'));
    } finally {
      uploadQueueRef.current = null;
      if (uploadQueueMountedRef.current) setUploadConflict(undefined);
    }
  }, [addTransferOperation, connection, error, info, leftIsLocal, leftRemote, localActions, markTransferCancelled, markTransferCompleted, markTransferFailed, markTransferRunning, remoteActions, rightIsLocal, rightRemote, t]);

  const refreshAfterQueue = useCallback(
    async (side: 'local' | 'remote', destination: string) => {
      const source = side === 'local' ? leftSource : rightSource;
      const isCurrentTarget = () => {
        const current = useSftpStore.getState().connections.find((item) => item.id === connection.id);
        return isTransferTargetCurrent(connection, current, side, destination);
      };
      // Invalidate the original cache even when it is no longer visible.
      if (source === 'remote') (side === 'local' ? leftRemote : rightRemote).invalidatePaneListingCache();
      if (!isCurrentTarget()) return;
      const path = destination;
      if (source === 'local') {
        await (side === 'local' ? loadLocalDirectory(path, isCurrentTarget) : loadRightLocalDirectory(path, isCurrentTarget));
      } else {
        const target = side === 'local' ? leftRemote : rightRemote;
        await target.loadRemoteDirectory(path, isCurrentTarget);
      }
      // Completion never clears selection: the user may have selected new
      // entries while the transfer was running, even in the same directory.
    },
    [connection, leftRemote, leftSource, loadLocalDirectory, loadRightLocalDirectory, rightRemote, rightSource],
  );

  // Appends a batch to the FIFO chain. Each batch owns uploadQueueRef while it
  // runs; a batch paused on a conflict dialog holds the chain until the dialog
  // flow signals completion through uploadBatchDoneRef.
  const enqueueUploadBatch = useCallback(
    (input: Omit<UploadQueue, 'process'>) => {
      const queue: UploadQueue = {
        ...input,
        process: async () => {
          try {
            await processUploadQueue();
          } catch (batchError) {
            if (queue.operationId && !queue.cancelled) markTransferFailed(queue.operationId, getLocalizedErrorMessage(batchError));
            if (uploadQueueRef.current === queue) releaseUploadBatch();
          }
        },
      };
      // Register every batch before dispatch, including conflict waits, so its
      // original route remains available throughout the task lifecycle.
      let pendingOperationId: string | undefined;
      {
        const operationId = `${connection.id}-queued-${crypto.randomUUID()}`;
        pendingOperationId = operationId;
        queue.operationId = operationId;
        const targetLocal = queue.side === 'local' ? leftIsLocal : rightIsLocal;
        addTransferOperation({
          operationId,
          // No connectionId/paths: the batch has not touched anything yet, so
          // it must not mark paths busy for hasActivePathOperation. The real
          // operation registers its scopes when the batch starts.
          kind:
            targetLocal && queue.sourceLocal
              ? 'upload'
              : targetLocal
                ? 'download'
                : queue.sourceLocal
                  ? 'upload'
                  : 'remote-copy',
          ownerId: connection.id,
          route: {
            source: {
              host: queue.sourceLocal ? undefined : (() => {
                const remote = getSftpPaneConnection(connection, queue.sourceSide ?? 'local');
                return `${remote.username}@${remote.host}:${remote.port}`;
              })(),
              path: queue.paths.join('\n'),
            },
            destination: {
              host: targetLocal ? undefined : (() => {
                const remote = getSftpPaneConnection(connection, queue.side);
                return `${remote.username}@${remote.host}:${remote.port}`;
              })(),
              path: queue.destination,
            },
          },
          currentPath: queue.paths[0],
          totalBytes: 0,
          processedBytes: 0,
          totalSteps: queue.paths.length,
          completedSteps: 0,
          status: 'pending',
          cancel: async () => cancelBatch(),
        });
      }
      let unregisterOwnerCancellation = (): void => {};
      const cancelBatch = (): void => {
        queue.cancelled = true;
        if (queue.operationId) cancelQueuedPathOperation(queue.operationId);
        if (pendingOperationId) {
          const operation = useTransferStore
            .getState()
            .operations.find((item) => item.operationId === pendingOperationId);
          if (operation?.status === 'pending' || operation?.status === 'cancelling') {
            removeTransferOperation(pendingOperationId);
          }
        }
        if (uploadQueueRef.current === queue) releaseUploadBatch();
        unregisterOwnerCancellation();
        ownedUploadBatchCancelsRef.current.delete(cancelBatch);
      };
      unregisterOwnerCancellation = registerPathOwnerCancellation(
        connection.id,
        cancelBatch,
      );
      ownedUploadBatchCancelsRef.current.add(cancelBatch);
      const runBatch = async (): Promise<void> => {
        try {
          // The pending row stays in place: the batch's real operation reuses
          // its id, so the row becomes the running transfer instead of being
          // replaced by a new entry at the top of the store.
          if (queue.cancelled) return;
          uploadQueueRef.current = queue;
          await queue.process();
          // processUploadQueue returns early while a conflict dialog is open;
          // handleUploadConflictResolution drives the queue to its end and
          // clears uploadQueueRef, then signals uploadBatchDoneRef.
          while (uploadQueueRef.current) {
            await new Promise<void>((resolve) => {
              uploadBatchDoneRef.current = resolve;
            });
          }
          // Nothing was dispatched (every entry skipped, or the batch was
          // cancelled from its row while a conflict dialog was open): drop the
          // leftover pending row. A dispatched batch already turned it into
          // the real operation.
          if (pendingOperationId) {
            const operation = useTransferStore
              .getState()
              .operations.find((item) => item.operationId === pendingOperationId);
            if (operation?.status === 'pending') {
              removeTransferOperation(pendingOperationId);
            }
          }
          if (!queue.cancelled && uploadQueueMountedRef.current) {
            await refreshAfterQueue(queue.side, queue.destination);
          }
        } catch (batchError) {
          logger.warn('Failed to refresh transfer destination', batchError);
          if (uploadQueueRef.current === queue) releaseUploadBatch();
        } finally {
          unregisterOwnerCancellation();
          ownedUploadBatchCancelsRef.current.delete(cancelBatch);
        }
      };
      // Catch so a failed batch never rejects the chain and starves later ones.
      uploadChainRef.current = uploadChainRef.current.then(runBatch, runBatch);
    },
    [addTransferOperation, connection, leftIsLocal, markTransferFailed, processUploadQueue, refreshAfterQueue, releaseUploadBatch, removeTransferOperation, rightIsLocal],
  );
  enqueueUploadBatchRef.current = enqueueUploadBatch;

  const handleUploadConflictResolution = async (
    action: UploadConflictAction,
    applyToRemaining: boolean,
  ): Promise<void> => {
    const queue = uploadQueueRef.current;
    if (!queue || !queue.awaitingConflict) return;
    queue.awaitingConflict = false;

    if (action === 'cancel') {
      releaseUploadBatch();
      return;
    }

    if (applyToRemaining) {
      queue.remembered = action;
    }

    if (action === 'overwrite' || action === 'replace') {
      const currentPath = queue.paths[queue.index];
      if (currentPath !== undefined) {
        queue.accepted.push(currentPath);
        queue.policies.push(action);
      }
    }

    queue.index += 1;
    setUploadConflict(undefined);
    await queue.process();
    if (!uploadQueueRef.current) {
      // Batch finished: the queued chain task refreshes and releases the next
      // batch.
      uploadBatchDoneRef.current?.();
      uploadBatchDoneRef.current = null;
    }
  };

  const handleDragEnd = (
    payload: SftpDndPayload,
    targetSide: 'local' | 'remote',
    targetPath?: string,
  ): void => {
    if (payload.side === targetSide) return;
    if (!isPaneReadyForDrop(connection, targetSide)) return;
    const destination = targetPath ?? (targetSide === 'local' ? connection.localPath : connection.remotePath);
    if (!destination) return;
    const paths = payload.entries.map((entry) => entry.path);
    const sourceLocal = payload.side === 'local' ? leftIsLocal : rightIsLocal;
    const sourceMetadata = Object.fromEntries(
      payload.entries.map((entry) => [
        entry.path,
        { kind: entry.kind, size: entry.size, modifiedAt: entry.modifiedAt },
      ]),
    );
    enqueueUploadBatch({
      paths,
      destination,
      side: targetSide,
      sourceSide: payload.side,
      sourceLocal,
      sourceMetadata,
      index: 0,
      accepted: [],
      policies: [],
      remembered: undefined,
    });
    setPaneState(connection.id, payload.side, { selectedPaths: [] });
  };

  const canSystemDrop = useCallback(
    (side: 'local' | 'remote') => isPaneReadyForDrop(connection, side),
    [connection],
  );

  const handleSystemDrop = useCallback(
    (paths: string[], side: 'local' | 'remote') => {
      const destination = side === 'local' ? connection.localPath : connection.remotePath;
      if (!destination) return;
      enqueueUploadBatch({
        paths,
        destination,
        side,
        sourceLocal: true,
        index: 0,
        accepted: [],
        policies: [],
        remembered: undefined,
      });
    },
    [connection.localPath, connection.remotePath, enqueueUploadBatch],
  );

  const handleSystemDropRejected = useCallback(
    (side: 'local' | 'remote') => {
      const label = side === 'local' ? t('sftp.local') : t('sftp.remote');
      error(t('sftp.drop.rejected', { side: label }));
    },
    [error, t],
  );

  useEffect(() => {
    for (const side of ['local', 'remote'] as const) {
      const current = useSftpStore.getState().connections.find(({ id }) => id === connection.id);
      if (!current) return;
      const pane = side === 'local' ? current.localPane : current.remotePane;
      const upload = pane.terminalUpload;
      if (!upload) continue;
      setPaneState(connection.id, side, { terminalUpload: undefined });
      if (getSftpPaneSource(current, side) !== 'remote' || getSftpPaneConnectionKey(current, side) !== upload.routeKey) continue;
      enqueueUploadBatch({
        paths: [...upload.paths],
        destination: upload.destination,
        side,
        sourceLocal: true,
        index: 0,
        accepted: [],
        policies: [],
        remembered: undefined,
      });
    }
  }, [connection.id, connection.localPane.terminalUpload, connection.remotePane.terminalUpload, enqueueUploadBatch, setPaneState]);

  const { dragActive: systemDragActive, hoveredSide: systemHoveredSide } = useSystemFileDrop({
    enabled: sftpVisible,
    leftPaneRef,
    rightPaneRef,
    onDrop: handleSystemDrop,
    onDropRejected: handleSystemDropRejected,
    canDrop: canSystemDrop,
  });

  return (
    <SftpDndContext onDragEnd={handleDragEnd}>
      <div data-sftp-workspace className="flex h-full flex-col bg-app-bg">
        <SftpTabBar
          onNewTabClick={() => {
            setSourceTargetSide(null);
            setNewConnectionMenuOpen(true);
          }}
          onTabContextMenu={(conn, x, y) => setTabContextMenu({ connection: conn, x, y })}
        />
        <div className="flex-1 min-h-0">
          <SplitPane
            className="sftp-split-pane"
            minWidth={280}
            split={connection.splitRatio}
            onSplitChange={(ratio) => setSplitRatio(connection.id, ratio)}
            left={
              <SftpPane
                ref={leftPaneRef}
                connection={connection}
                side="local"
                actions={localActions}
                selectedPaths={selectedLocalPaths}
                onSelectedPathsChange={handleLocalSelectedPathsChange}
                systemDropActive={systemDragActive}
                systemDropHovered={systemHoveredSide === 'local'}
                localMode={leftIsLocal}
                active={activePaneSide === 'local'}
                onActivate={() => setActivePaneSide('local')}
                onOpenTerminal={(leftIsLocal ? Boolean(connection.localPath) : Boolean(connection.leftProfileId))
                  ? () => openTerminalForPane('local')
                  : undefined}
                onTitleClick={() => {
                  setSourceTargetSide('local');
                  setNewConnectionMenuOpen(true);
                }}
                onVerifyHostKey={(onVerified) => {
                  void verifyHostKey(getSftpPaneConnection(connection, 'local'), onVerified);
                }}
                onReconnect={() => reconnectRestoredPane('local')}
              />
            }
            right={rightSource === 'empty' && !rightConnecting ? (
              <div className="flex h-full flex-col items-center justify-center gap-4 bg-app-surface p-8 text-center">
                <div className="flex flex-col gap-1">
                  <p className="text-sm font-semibold text-app-text">{t('sftp.source.emptyTitle')}</p>
                  <p className="max-w-xs text-xs text-app-text-soft">{t('sftp.source.emptyDescription')}</p>
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" onClick={() => setPaneLocal(connection.id, 'remote')}>
                    {t('sftp.source.local')}
                  </Button>
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() => {
                      setSourceTargetSide('remote');
                      setNewConnectionMenuOpen(true);
                    }}
                  >
                    {t('sftp.source.remote')}
                  </Button>
                </div>
              </div>
            ) : (
              <SftpPane
                ref={rightPaneRef}
                connection={connection}
                side="remote"
                actions={remoteActions}
                selectedPaths={selectedRemotePaths}
                onSelectedPathsChange={handleRemoteSelectedPathsChange}
                onVerifyHostKey={(onVerified) => {
                  void verifyHostKey(getSftpPaneConnection(connection, 'remote'), onVerified);
                }}
                onReconnect={() => reconnectRestoredPane('remote')}
                systemDropActive={systemDragActive}
                systemDropHovered={systemHoveredSide === 'remote'}
                localMode={rightIsLocal}
                active={activePaneSide === 'remote'}
                onActivate={() => setActivePaneSide('remote')}
                onOpenTerminal={(rightIsLocal ? Boolean(connection.remotePath) : Boolean(connection.profileId))
                  ? () => openTerminalForPane('remote')
                  : undefined}
                onTitleClick={() => {
                  setSourceTargetSide('remote');
                  setNewConnectionMenuOpen(true);
                }}
              />
            )}
          />
        </div>

        <PromptDialog
          open={localActions.createMode === 'folder'}
          onClose={() => localActions.setCreateMode(null)}
          onConfirm={(value) => {
            if (value.trim()) localActions.handleCreate(value.trim(), 'directory');
          }}
          title={t('common.newFolder')}
          description={connection.localPath || undefined}
          label={t('common.newFolder')}
          confirmText={t('common.create')}
        />

        <PromptDialog
          open={localActions.createMode === 'file'}
          onClose={() => localActions.setCreateMode(null)}
          onConfirm={(value) => {
            if (value.trim()) localActions.handleCreate(value.trim(), 'file');
          }}
          title={t('sftp.contextMenu.newFile')}
          description={connection.localPath || undefined}
          label={t('common.name')}
          confirmText={t('common.create')}
        />

        <PromptDialog
          open={remoteActions.createMode === 'folder'}
          onClose={() => remoteActions.setCreateMode(null)}
          onConfirm={(value) => {
            if (value.trim()) remoteActions.handleCreate(value.trim(), 'directory');
          }}
          title={t('common.newFolder')}
          description={connection.remotePath || undefined}
          label={t('common.newFolder')}
          confirmText={t('common.create')}
        />

        <PromptDialog
          open={remoteActions.createMode === 'file'}
          onClose={() => remoteActions.setCreateMode(null)}
          onConfirm={(value) => {
            if (value.trim()) remoteActions.handleCreate(value.trim(), 'file');
          }}
          title={t('sftp.contextMenu.newFile')}
          description={connection.remotePath || undefined}
          label={t('common.name')}
          confirmText={t('common.create')}
        />

        <PromptDialog
          open={localActions.renameTarget !== undefined}
          onClose={() => localActions.setRenameTarget(undefined)}
          onConfirm={localActions.handleRename}
          title={t('common.rename')}
          label={t('common.rename')}
          confirmText={t('common.save')}
          defaultValue={localActions.renameTarget?.name}
          selectStemOnFocus={localActions.renameTarget?.kind !== 'directory'}
        />

        <PromptDialog
          open={remoteActions.renameTarget !== undefined}
          onClose={() => remoteActions.setRenameTarget(undefined)}
          onConfirm={remoteActions.handleRename}
          title={t('common.rename')}
          label={t('common.rename')}
          confirmText={t('common.save')}
          defaultValue={remoteActions.renameTarget?.name}
          selectStemOnFocus={remoteActions.renameTarget?.kind !== 'directory'}
        />

        <PermissionsDialog
          open={localActions.permissionsTarget !== undefined}
          onClose={() => localActions.setPermissionsTarget(undefined)}
          onConfirm={localActions.handlePermissions}
          defaultValue={localActions.permissionsTarget?.permissions}
          targetName={localActions.permissionsTarget?.name}
          targetKind={localActions.permissionsTarget?.kind}
        />

        <PermissionsDialog
          open={remoteActions.permissionsTarget !== undefined}
          onClose={() => remoteActions.setPermissionsTarget(undefined)}
          onConfirm={remoteActions.handlePermissions}
          defaultValue={remoteActions.permissionsTarget?.permissions}
          targetName={remoteActions.permissionsTarget?.name}
          targetKind={remoteActions.permissionsTarget?.kind}
        />

        <SftpPropertiesDialog
          entry={localActions.propertiesTarget}
          open={localActions.propertiesTarget !== undefined}
          onClose={() => localActions.setPropertiesTarget(undefined)}
          onEditPermissions={!leftIsLocal ? localActions.onEditPermissions : undefined}
        />

        <SftpPropertiesDialog
          entry={remoteActions.propertiesTarget}
          open={remoteActions.propertiesTarget !== undefined}
          onClose={() => remoteActions.setPropertiesTarget(undefined)}
          onEditPermissions={!rightIsLocal ? remoteActions.onEditPermissions : undefined}
        />

        <SftpPreviewDialog
          target={localActions.previewTarget}
          content={localActions.previewContent}
          error={localActions.previewError}
          open={localActions.previewTarget !== undefined}
          onClose={localActions.closePreview}
          onRetry={localActions.onRetryPreview}
          fileActions={localActions.previewFileActions}
          editActions={localActions.previewEditActions}
          navigation={localActions.previewNavigation}
        />

        <SftpPreviewDialog
          target={remoteActions.previewTarget}
          content={remoteActions.previewContent}
          error={remoteActions.previewError}
          open={remoteActions.previewTarget !== undefined}
          onClose={remoteActions.closePreview}
          onRetry={remoteActions.onRetryPreview}
          fileActions={remoteActions.previewFileActions}
          editActions={remoteActions.previewEditActions}
          navigation={remoteActions.previewNavigation}
        />

        <ConfirmationDialog
          open={localActions.pendingDangerousOpen !== undefined}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) localActions.cancelDangerousOpen?.();
          }}
          title={t('sftp.openWarning.title')}
          description={t('sftp.openWarning.description', {
            name: localActions.pendingDangerousOpen?.name ?? '',
          })}
          confirmLabel={t('sftp.openWarning.confirm')}
          confirmVariant="destructive"
          onConfirm={() => {
            void localActions.confirmDangerousOpen?.();
          }}
        />

        <ConfirmationDialog
          open={remoteActions.pendingDangerousOpen !== undefined}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) remoteActions.cancelDangerousOpen?.();
          }}
          title={t('sftp.openWarning.title')}
          description={t('sftp.openWarning.description', {
            name: remoteActions.pendingDangerousOpen?.name ?? '',
          })}
          confirmLabel={t('sftp.openWarning.confirm')}
          confirmVariant="destructive"
          onConfirm={() => {
            void remoteActions.confirmDangerousOpen?.();
          }}
        />

        <SftpUploadConflictDialog
          conflict={uploadConflict}
          open={uploadConflict !== undefined}
          onClose={releaseUploadBatch}
          onResolve={(action, applyToRemaining) => {
            void handleUploadConflictResolution(action, applyToRemaining);
          }}
        />

        <TransferProgress />
      </div>
      <SftpNewConnectionMenu
        open={newConnectionMenuOpen}
        mode={sourceTargetSide ? 'switch-source' : 'new-tab'}
        currentSource={
          sourceTargetSide === 'local'
            ? (leftIsLocal ? { kind: 'local' } : { kind: 'remote', profileId: connection.leftProfileId })
            : sourceTargetSide === 'remote'
              ? (rightIsLocal ? { kind: 'local' } : rightSource === 'remote' ? { kind: 'remote', profileId: connection.profileId } : undefined)
              : undefined
        }
        onClose={() => {
          setNewConnectionMenuOpen(false);
          setSourceTargetSide(null);
        }}
        onConnect={(profile) =>
          openSftpConnection(
            profile,
            sourceTargetSide ? connection.id : undefined,
            sourceTargetSide ?? 'remote',
          )
        }
        onOpenLocal={() => {
          if (sourceTargetSide) {
            setPaneLocal(connection.id, sourceTargetSide);
          } else {
            addLocalConnection();
          }
        }}
      />
      <SftpTabContextMenu
        open={!!tabContextMenu}
        x={tabContextMenu?.x ?? 0}
        y={tabContextMenu?.y ?? 0}
        connection={tabContextMenu?.connection ?? null}
        onClose={() => setTabContextMenu(null)}
      />
    </SftpDndContext>
  );
};

export default Sftp;
