import { useCallback, useEffect, useRef } from 'react';
import {
  buildRemoteConnectionRequest,
  invokeCancelRemoteFileRead,
  invokeCopyRemotePath,
  invokeCancelDelete,
  invokeCancelDownload,
  invokeCancelRemoteCopy,
  invokeCancelUpload,
  invokeCreateRemoteEntry,
  invokeDeleteRemotePath,
  invokeDownloadRemotePaths,
  invokeListRemoteDirectory,
  invokeOpenRemoteFile,
  invokePreviewRemoteFile,
  invokeReadRemoteFileForEdit,
  invokeRenameRemotePath,
  invokeResolveRemoteEntryOwners,
  invokeUpdateRemotePermissions,
  invokeUploadLocalPaths,
  invokeWriteRemoteFile,
  parseRemoteFsError,
} from '@/lib/ipc/tauri';
import {
  getCachedDirectoryListingEntry,
  invalidateDirectoryListingCache,
  setCachedDirectoryListing,
} from '@/lib/sftp/directory-listing-cache';
import {
  getSftpPaneConnection,
  getSftpPaneConnectionKey,
  getSftpPaneSource,
  useSftpStore,
  type SftpConnection,
  type SftpLocationRequest,
} from '@/stores/sftpStore';
import { useTransferStore } from '@/stores/transferStore';
import { createLogger } from '@/lib/logger';
import { classifyError, getErrorMessage, getLocalizedErrorMessage } from '@/lib/error';
import { promptForMissingKeychainKey } from '@/lib/connections/keychain-key-prompt';
import { sshRouteKey } from '@/lib/connections/ssh-route';
import { normalizePortablePath, portableBaseName, posixBaseName } from '@/lib/path-utils';
import { isTransferTargetCurrent } from '@/lib/sftp/transfer-target';
import { notifyTransferCleanupWarnings } from '@/lib/sftp/transfer-resume';
import { useAppStore } from '@/stores/appStore';
import { useProfileStore } from '@/stores/profileStore';
import { useToastStore } from '@/stores/toastStore';
import { t } from '@/locales';
import {
  getBackendDirectoryListRequestKey,
  isLatestDirectoryListRequest,
  nextDirectoryListRequestId,
} from '@/hooks/utils';
import type { SftpSide } from '@/stores/sftpStore';
import type { DirectoryLoadOptions, DirectoryLoadResult } from '@/hooks/useLocalDirectory';
import type {
  ReadEditableFileResponse,
  ReadRemoteFileResponse,
  RemoteDirectoryListing,
  RemoteFileEntry,
  SaveFileDestination,
  TextLineEnding,
  TransferBatchResult,
  UploadConflictPolicy,
  WriteFileResponse,
} from '@/types';

const logger = createLogger('sftp');

function isRemoteHostKeyError(error: unknown): true | undefined {
  const type = parseRemoteFsError(error)?.type;
  return type === 'HostKeyUnknown' || type === 'HostKeyMismatch' ? true : undefined;
}

function isPreservableRemoteNavigationError(error: unknown): boolean {
  if (isRemoteHostKeyError(error)) return false;
  const { category } = classifyError(error);
  return (
    category !== 'host-key'
    && category !== 'authentication'
    && category !== 'network'
    && category !== 'timeout'
    && category !== 'cancelled'
  );
}

function createOperationId(connectionId: string, kind: string): string {
  return `${connectionId}-${kind}-${crypto.randomUUID()}`;
}

function pathBaseName(path: string): string {
  return portableBaseName(path);
}

function remoteJoin(directory: string, name: string): string {
  const base = directory === '/' ? '' : directory.replace(/\/+$/, '');
  return `${base}/${name}`;
}

function failedTransferItems(result: TransferBatchResult) {
  return result.items.filter((item) => item.status === 'failed');
}

function summarizeFailedItems(kind: 'upload' | 'download', result: TransferBatchResult): string | null {
  const failed = failedTransferItems(result);
  if (!failed.length) return null;
  const details = failed
    .map((item) => `${item.sourcePath}: ${item.error ?? 'unknown error'}`)
    .join('; ');
  return `failed to ${kind} ${failed.length} of ${result.items.length} entries: ${details}`;
}

async function runWithConfiguredRetries(
  task: () => Promise<void>,
  shouldRetry: () => boolean = () => true,
): Promise<void> {
  const retryCount = useAppStore.getState().sftpRetryCount;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retryCount; attempt += 1) {
    try {
      await task();
      return;
    } catch (error) {
      lastError = error;
      if (!shouldRetry()) throw error;
      const classification = classifyError(error);
      if (!classification.retryable || classification.category === 'cancelled') {
        throw error;
      }
      if (attempt < retryCount) {
        // Sleep in short slices so a cancellation observed by shouldRetry
        // interrupts the backoff instead of waiting out the full delay.
        const delayMs = 750 * (attempt + 1);
        const sliceMs = 100;
        for (let elapsed = 0; elapsed < delayMs; elapsed += sliceMs) {
          if (!shouldRetry()) throw lastError;
          await new Promise((resolve) =>
            window.setTimeout(resolve, Math.min(sliceMs, delayMs - elapsed)),
          );
        }
      }
    }
  }
  throw lastError;
}

export function useSftpConnection(connection: SftpConnection, side: SftpSide = 'remote'): {
  loadRemoteDirectory: (
    path?: string,
    canApply?: () => boolean,
    location?: SftpLocationRequest,
    options?: DirectoryLoadOptions,
  ) => Promise<DirectoryLoadResult>;
  createRemoteEntry: (parentPath: string, name: string, kind: 'file' | 'directory') => Promise<void>;
  renameRemotePath: (path: string, newName: string) => Promise<void>;
  copyRemotePath: (sourcePath: string, destinationDirectory: string) => Promise<void>;
  deleteRemotePaths: (paths: string[]) => Promise<void>;
  updateRemotePermissions: (path: string, permissions: number) => Promise<void>;
  uploadLocalPaths: (localPaths: string[], destinationDirectory: string, operationId?: string, conflictPolicies?: UploadConflictPolicy[]) => Promise<void>;
  downloadRemotePaths: (remotePaths: string[], destinationDirectory: string, operationId?: string, conflictPolicies?: UploadConflictPolicy[], saveDestination?: SaveFileDestination) => Promise<void>;
  openRemoteFile: (path: string, applicationId?: string) => Promise<void>;
  previewRemoteFile: (path: string) => Promise<ReadRemoteFileResponse>;
  readRemoteFileForEdit: (path: string) => Promise<ReadEditableFileResponse>;
  writeRemoteFile: (params: {
    path: string;
    content: string;
    expectedSha256?: string | null;
    expectedSize?: number | null;
    force?: boolean;
    lineEnding?: TextLineEnding;
    hasBom?: boolean;
  }) => Promise<WriteFileResponse>;
  cancelRemoteFileOpen: () => void;
  cancelRemoteFilePreview: () => void;
  invalidatePaneListingCache: () => void;
} {
  const remoteConnection = getSftpPaneConnection(connection, side);
  const remoteConnectionKey = getSftpPaneConnectionKey(connection, side);
  const profileId = side === 'local' ? connection.leftProfileId : connection.profileId;
  const directoryCacheScope = JSON.stringify([
    connection.id,
    side,
    remoteConnectionKey,
    profileId ?? '',
    remoteConnection.authMethod,
    remoteConnection.keychainKeyId ?? '',
    remoteConnection.jumpHost?.authMethod ?? '',
    remoteConnection.jumpHost?.keychainKeyId ?? '',
  ]);
  const panePath = side === 'local' ? connection.localPath : connection.remotePath;
  const setPath = useSftpStore((state) => state.setPath);
  const setEntries = useSftpStore((state) => state.setEntries);
  const mergeResolvedOwners = useSftpStore((state) => state.mergeResolvedOwners);
  const setLoading = useSftpStore((state) => state.setLoading);
  const setError = useSftpStore((state) => state.setError);
  const setPaneState = useSftpStore((state) => state.setPaneState);
  const updateConnectionRequest = useSftpStore((state) => state.updateConnectionRequest);
  const addOperation = useTransferStore((state) => state.addOperation);
  const markOperationRunning = useTransferStore(
    (state) => state.markOperationRunning,
  );
  const markOperationFailed = useTransferStore(
    (state) => state.markOperationFailed,
  );
  const markOperationCompleted = useTransferStore(
    (state) => state.markOperationCompleted,
  );
  const markOperationCancelled = useTransferStore(
    (state) => state.markOperationCancelled,
  );
  const openRemoteFileOperationRef = useRef<string | undefined>(undefined);
  const previewRemoteFileOperationRef = useRef<string | undefined>(undefined);
  const locallyCancelledRemoteFileReadsRef = useRef(new Set<string>());

  const cancelRemoteFileReadOperation = useCallback((operationId: string | undefined) => {
    if (!operationId) return;
    locallyCancelledRemoteFileReadsRef.current.add(operationId);
    void invokeCancelRemoteFileRead(operationId).catch((error) => {
      logger.warn(`Failed to cancel remote file read operation_id=${operationId}`, error);
    });
  }, []);

  const cancelRemoteFileOpen = useCallback(() => {
    const operationId = openRemoteFileOperationRef.current;
    openRemoteFileOperationRef.current = undefined;
    cancelRemoteFileReadOperation(operationId);
  }, [cancelRemoteFileReadOperation]);

  const cancelRemoteFilePreview = useCallback(() => {
    const operationId = previewRemoteFileOperationRef.current;
    previewRemoteFileOperationRef.current = undefined;
    cancelRemoteFileReadOperation(operationId);
  }, [cancelRemoteFileReadOperation]);

  useEffect(() => () => {
    cancelRemoteFileOpen();
    cancelRemoteFilePreview();
  }, [
    cancelRemoteFileOpen,
    cancelRemoteFilePreview,
    connection.id,
    side,
    remoteConnection.profileId,
    remoteConnection.host,
    remoteConnection.port,
    remoteConnection.username,
    remoteConnection.authMethod,
    remoteConnection.password,
    remoteConnection.keychainKeyId,
    remoteConnection.privateKeyData,
    remoteConnection.passphrase,
    remoteConnection.jumpHost?.host,
    remoteConnection.jumpHost?.port,
    remoteConnection.jumpHost?.username,
    remoteConnection.jumpHost?.authMethod,
    remoteConnection.jumpHost?.password,
    remoteConnection.jumpHost?.keychainKeyId,
    remoteConnection.jumpHost?.privateKeyData,
    remoteConnection.jumpHost?.passphrase,
  ]);

  // Fills in owner/group names after the listing is already on screen: ids
  // that miss the backend identity cache are resolved via a single remote
  // exec, then merged into the pane's resolved-owner lookup map so large
  // directory entry arrays are never cloned and re-sorted a second time.
  const resolveEntryOwners = useCallback(
    async (
      listing: RemoteDirectoryListing,
      isLatest: () => boolean,
      backendRequestKey: string,
      requestId: number,
    ) => {
      if (!isLatest()) return;
      const existingOwners = useSftpStore
        .getState()
        .connections.find((item) => item.id === connection.id)
        ?.resolvedOwners?.[side];
      const ownerIdSet = new Set<number>();
      const groupIdSet = new Set<number>();
      for (const entry of listing.entries) {
        if (
          entry.ownerUid !== undefined
          && !entry.ownerName
          && existingOwners?.ownerNames[entry.ownerUid] === undefined
        ) {
          ownerIdSet.add(entry.ownerUid);
        }
        if (
          entry.groupGid !== undefined
          && !entry.groupName
          && existingOwners?.groupNames[entry.groupGid] === undefined
        ) {
          groupIdSet.add(entry.groupGid);
        }
      }
      if (ownerIdSet.size === 0 && groupIdSet.size === 0) return;
      if (!isLatest()) return;
      try {
        const owners = await invokeResolveRemoteEntryOwners({
          ...remoteConnection,
          requestKey: backendRequestKey,
          requestId,
          ownerIds: Array.from(ownerIdSet),
          groupIds: Array.from(groupIdSet),
        });
        if (!isLatest()) return;
        const current = useSftpStore
          .getState()
          .connections.find((item) => item.id === connection.id);
        if (!current) return;
        const currentPath = side === 'local' ? current.localPath : current.remotePath;
        if (currentPath !== listing.path) return;
        mergeResolvedOwners(connection.id, side, owners);
      } catch (error) {
        if (!isLatest()) return;
        logger.warn('Failed to resolve remote entry owners', error);
      }
    },
    [connection.id, mergeResolvedOwners, remoteConnection, side],
  );

  const loadRemoteDirectory = useCallback(
    async (
      path?: string,
      canApply: () => boolean = () => true,
      location?: SftpLocationRequest,
      options?: DirectoryLoadOptions,
    ): Promise<DirectoryLoadResult> => {
      const isCurrentRemotePane = (): boolean => {
        const current = useSftpStore.getState().connections.find(({ id }) => id === connection.id);
        return current !== undefined
          && getSftpPaneSource(current, side) === 'remote'
          && current.connectionAttemptIds?.[side] === undefined
          && getSftpPaneConnectionKey(current, side) === remoteConnectionKey;
      };
      if (!canApply() || !isCurrentRemotePane()) return { status: 'ignored' };
      const requestKey = `${connection.id}:${side}`;
      const requestId = nextDirectoryListRequestId(requestKey);
      const isLatest = () => isLatestDirectoryListRequest(requestKey, requestId)
        && isCurrentRemotePane()
        && canApply();
      const isCurrentLocation = () => {
        if (!location) return true;
        const current = useSftpStore.getState().connections.find(({ id }) => id === connection.id);
        return (side === 'local' ? current?.localPane : current?.remotePane)?.locationRequest === location;
      };
      const backendRequestKey = getBackendDirectoryListRequestKey(requestKey);
      const requestedPath = path ?? '';
      const normalizedPath = requestedPath || undefined;
      const cachedEntry = getCachedDirectoryListingEntry(directoryCacheScope, requestedPath);
      const cached = cachedEntry?.listing;
      const canPreserveOnError = options?.preserveCurrentOnError === true && !cached;
      if (cached) {
        // Render the cached listing instantly and revalidate below; only a
        // cold load shows the loading state. Clear any loading flag left by an
        // earlier uncached request that this cached load superseded.
        setLoading(connection.id, side, false);
        setPath(connection.id, side, cached.path);
        setEntries(connection.id, side, cached.entries);
      } else {
        setLoading(connection.id, side, true);
      }
      if (!canPreserveOnError) {
        setError(connection.id, side);
      }
      if (
        cachedEntry
        && !location
        && options?.skipRevalidateWithinMs !== undefined
        && cachedEntry.ageMs < options.skipRevalidateWithinMs
      ) {
        setError(connection.id, side);
        void resolveEntryOwners(cachedEntry.listing, isLatest, backendRequestKey, requestId);
        return { status: 'loaded', path: cachedEntry.listing.path };
      }
      const applyListing = (listing: RemoteDirectoryListing): void => {
        setError(connection.id, side);
        setPath(connection.id, side, listing.path);
        setEntries(connection.id, side, listing.entries);
        setCachedDirectoryListing(directoryCacheScope, listing.path, listing);
        if (requestedPath !== listing.path) {
          setCachedDirectoryListing(directoryCacheScope, requestedPath, listing);
        }
        if (location) {
          const entryName = location.entryName;
          const entry = entryName === undefined ? undefined : listing.entries.find(({ name }) => name === entryName);
          setPaneState(connection.id, side, {
            locationRequest: undefined,
            ...(entry && { selectedPaths: [entry.path], revealRequest: { path: entry.path } }),
            ...(location.uploadPaths?.length && {
              terminalUpload: { paths: location.uploadPaths, destination: listing.path, routeKey: location.routeKey },
            }),
          });
          if (entryName !== undefined && !entry) {
            useToastStore.getState().addToast(t('sftp.location.entryMissing'), 'error');
          }
        }
        void resolveEntryOwners(listing, isLatest, backendRequestKey, requestId);
      };
      const handleDirectoryError = (directoryError: unknown): DirectoryLoadResult => {
        if (canPreserveOnError && isPreservableRemoteNavigationError(directoryError)) {
          if (location) {
            setPaneState(connection.id, side, { locationRequest: undefined });
          }
          return { status: 'preserved-error', error: directoryError };
        }
        setError(
          connection.id,
          side,
          getLocalizedErrorMessage(directoryError),
          isRemoteHostKeyError(directoryError),
        );
        return { status: 'error', error: directoryError };
      };
      try {
        const listing = await invokeListRemoteDirectory({
          ...remoteConnection,
          path: normalizedPath,
          requestKey: backendRequestKey,
          requestId,
        });
        if (!isLatest() || !isCurrentLocation()) return { status: 'ignored' };
        applyListing(listing);
        return { status: 'loaded', path: listing.path };
      } catch (error) {
        if (!isLatest() || !isCurrentLocation()) return { status: 'ignored' };
        logger.error(`Failed to list remote directory${path ? `: ${path}` : ''}`, error);

        const message = getErrorMessage(error);
        const profileId = side === 'local' ? connection.leftProfileId : connection.profileId;
        if (
          profileId &&
          remoteConnection.authMethod === 'key' &&
          remoteConnection.keychainKeyId &&
          message.toLowerCase().startsWith('keychain key not found:')
        ) {
          const profile = useProfileStore.getState().getProfile(profileId);
          if (profile && (!location || sshRouteKey(profile) === location.routeKey)) {
            const recovered = await promptForMissingKeychainKey(profile);
            if (!isLatest() || !isCurrentLocation()) return { status: 'ignored' };
            if (recovered && (!location || sshRouteKey(recovered) === location.routeKey)) {
              const newRequest = buildRemoteConnectionRequest(recovered);
              updateConnectionRequest(connection.id, side, newRequest);
              try {
                const retryListing = await invokeListRemoteDirectory({
                  ...newRequest,
                  path: normalizedPath,
                  requestKey: backendRequestKey,
                  requestId,
                });
                if (!isLatest() || !isCurrentLocation()) return { status: 'ignored' };
                applyListing(retryListing);
                return { status: 'loaded', path: retryListing.path };
              } catch (retryError) {
                // Fall through to the shared error path instead of letting the
                // retry failure escape as an unhandled rejection.
                if (!isLatest() || !isCurrentLocation()) return { status: 'ignored' };
                return handleDirectoryError(retryError);
              }
            }
          }
        }

        if (!isLatest() || !isCurrentLocation()) return { status: 'ignored' };
        return handleDirectoryError(error);
      } finally {
        if (isLatestDirectoryListRequest(requestKey, requestId) && isCurrentRemotePane()) {
          setLoading(connection.id, side, false);
        }
      }
    },
    [connection.id, connection.leftProfileId, connection.profileId, directoryCacheScope, remoteConnection, remoteConnectionKey, setPath, setEntries, setLoading, setError, setPaneState, updateConnectionRequest, resolveEntryOwners, side],
  );

  // Mutating operations invalidate this pane's cached listings up front so
  // the reload after the mutation never flashes the pre-mutation entries.
  const invalidatePaneListingCache = useCallback((): void => {
    invalidateDirectoryListingCache(directoryCacheScope);
  }, [directoryCacheScope]);

  const isCurrentPaneTarget = useCallback(
    () =>
      isTransferTargetCurrent(
        connection,
        useSftpStore.getState().connections.find((item) => item.id === connection.id),
        side,
        panePath,
      ),
    [connection, panePath, side],
  );

  const createRemoteEntry = useCallback(
    async (parentPath: string, name: string, kind: 'file' | 'directory') => {
      invalidatePaneListingCache();
      await invokeCreateRemoteEntry({
        ...remoteConnection,
        parentPath,
        name,
        kind,
      });
      await loadRemoteDirectory(panePath, isCurrentPaneTarget);
    },
    [remoteConnection, panePath, loadRemoteDirectory, invalidatePaneListingCache, isCurrentPaneTarget],
  );

  const renameRemotePath = useCallback(
    async (path: string, newName: string) => {
      invalidatePaneListingCache();
      await invokeRenameRemotePath({
        ...remoteConnection,
        path,
        newName,
      });
      await loadRemoteDirectory(panePath, isCurrentPaneTarget);
    },
    [remoteConnection, panePath, loadRemoteDirectory, invalidatePaneListingCache, isCurrentPaneTarget],
  );

  const copyRemotePath = useCallback(
    async (sourcePath: string, destinationDirectory: string) => {
      invalidatePaneListingCache();
      const operationId = createOperationId(connection.id, 'copy');
      const runCopy = async (): Promise<void> => {
        markOperationRunning(operationId);
        try {
          await invokeCopyRemotePath({
            ...remoteConnection,
            sourcePath,
            destinationDirectory,
            operationId,
          });
          markOperationCompleted(operationId);
          await loadRemoteDirectory(panePath, () => isTransferTargetCurrent(
            connection,
            useSftpStore.getState().connections.find((item) => item.id === connection.id),
            side,
            panePath,
          ));
        } catch (copyError) {
          const operation = useTransferStore.getState().operations.find(
            (item) => item.operationId === operationId,
          );
          if (operation?.status === 'cancelling') {
            // The backend observed the cancel flag, cleaned up the staged
            // hidden temp file/tree, and reported the copy as cancelled.
            markOperationCancelled(operationId);
            return;
          }
          markOperationFailed(
            operationId,
            getLocalizedErrorMessage(copyError),
          );
          throw copyError;
        }
      };
      const sourceName = posixBaseName(sourcePath);
      const destinationBase = destinationDirectory === '/' ? '' : destinationDirectory.replace(/\/+$/, '');
      const destinationPath = `${destinationBase}/${sourceName}`;
      addOperation({
        operationId,
        kind: 'remote-copy',
        route: {
          source: { host: `${remoteConnection.username}@${remoteConnection.host}:${remoteConnection.port}`, path: sourcePath },
          destination: { host: `${remoteConnection.username}@${remoteConnection.host}:${remoteConnection.port}`, path: destinationDirectory },
        },
        ownerId: connection.id,
        connectionId: remoteConnectionKey,
        paths: [sourcePath],
        pathScopes: [
          { connectionId: remoteConnectionKey, paths: [sourcePath] },
          { connectionId: remoteConnectionKey, paths: [destinationPath] },
        ],
        currentPath: sourcePath,
        totalBytes: 0,
        processedBytes: 0,
        totalSteps: 1,
        completedSteps: 0,
        status: 'running',
        retry: runCopy,
        cancel: () => invokeCancelRemoteCopy(operationId),
      });
      await runCopy();
    },
    [remoteConnection, remoteConnectionKey, connection, side, panePath, loadRemoteDirectory, addOperation, markOperationRunning, markOperationFailed, markOperationCompleted, markOperationCancelled],
  );

  const deleteRemotePaths = useCallback(
    async (paths: string[]) => {
      invalidatePaneListingCache();
      const operationId = createOperationId(connection.id, 'delete');
      addOperation({
        operationId,
        kind: 'delete',
        ownerId: connection.id,
        connectionId: remoteConnectionKey,
        paths,
        currentPath: paths[0],
        totalBytes: 0,
        processedBytes: 0,
        // The backend deletes single-pass without a pre-count; the total grows
        // rsync-style as entries are discovered, starting from 0.
        totalSteps: 0,
        completedSteps: 0,
        status: 'running',
        cancel: () => invokeCancelDelete(operationId),
      });
      try {
        await invokeDeleteRemotePath({
          ...remoteConnection,
          paths,
          operationId,
        });
        // Mark completion explicitly: queued backend progress events can be
        // delivered after the invoke resolves and would otherwise
        // regress the counters, leaving the paths "busy" forever.
        markOperationCompleted(operationId);
        await loadRemoteDirectory(panePath, isCurrentPaneTarget);
      } catch (error) {
        const operation = useTransferStore.getState().operations.find(
          (item) => item.operationId === operationId,
        );
        if (operation?.status === 'cancelling') {
          // The backend observed the cancel flag and reported the delete as
          // cancelled; paths already deleted stay deleted.
          markOperationCancelled(operationId);
          await loadRemoteDirectory(panePath, isCurrentPaneTarget);
          return;
        }
        markOperationFailed(
          operationId,
          getLocalizedErrorMessage(error),
        );
        await loadRemoteDirectory(panePath, isCurrentPaneTarget);
        throw error;
      }
    },
    [
      addOperation,
      remoteConnection,
      remoteConnectionKey,
      connection.id,
      panePath,
      loadRemoteDirectory,
      invalidatePaneListingCache,
      isCurrentPaneTarget,
      markOperationFailed,
      markOperationCompleted,
      markOperationCancelled,
    ],
  );

  const updateRemotePermissions = useCallback(
    async (path: string, permissions: number) => {
      invalidatePaneListingCache();
      await invokeUpdateRemotePermissions({
        ...remoteConnection,
        path,
        permissions,
      });
      await loadRemoteDirectory(panePath, isCurrentPaneTarget);
    },
    [remoteConnection, panePath, loadRemoteDirectory, invalidatePaneListingCache, isCurrentPaneTarget],
  );

  const uploadLocalPaths = useCallback(
    async (localPaths: string[], destinationDirectory: string, operationId = createOperationId(connection.id, 'upload'), conflictPolicies: UploadConflictPolicy[] = []) => {
      let currentLocalPaths = localPaths;
      let currentConflictPolicies = conflictPolicies;
      let attemptNumber = 0;
      let activeAttemptId = operationId;
      let runUpload: () => Promise<void>;
      const setUploadOperationRunning = () => {
        const currentTargetPaths = currentLocalPaths.map((path) =>
          remoteJoin(destinationDirectory, pathBaseName(path)),
        );
        addOperation({
          operationId,
          activeAttemptId,
          kind: 'upload',
          route: {
            source: { path: localPaths.join('\n') },
            destination: { host: `${remoteConnection.username}@${remoteConnection.host}:${remoteConnection.port}`, path: destinationDirectory },
          },
          ownerId: connection.id,
          connectionId: remoteConnectionKey,
          paths: currentTargetPaths,
          currentPath: currentLocalPaths[0],
          totalBytes: 0,
          processedBytes: 0,
          totalSteps: currentLocalPaths.length,
          completedSteps: 0,
          status: 'running',
          retry: runUpload,
          cancel: () => invokeCancelUpload(activeAttemptId),
        });
      };
      runUpload = async (): Promise<void> => {
        markOperationRunning(operationId);
        try {
          await runWithConfiguredRetries(
            async () => {
              attemptNumber += 1;
              activeAttemptId = attemptNumber === 1 ? operationId : `${operationId}:attempt-${attemptNumber}`;
              setUploadOperationRunning();
              if (
                useTransferStore.getState().operations.find(
                  (item) => item.operationId === operationId,
                )?.status === 'cancelling'
              ) {
                throw new Error('upload cancelled');
              }
              const batchResult = await invokeUploadLocalPaths({
                ...remoteConnection,
                destinationDirectory,
                localPaths: currentLocalPaths,
                conflictPolicies: currentConflictPolicies,
                operationId: activeAttemptId,
              });
              notifyTransferCleanupWarnings(batchResult.items);
              const failureMessage = summarizeFailedItems('upload', batchResult);
              if (failureMessage) {
                const failedSources = new Set(
                  failedTransferItems(batchResult).map((item) =>
                    normalizePortablePath(item.sourcePath),
                  ),
                );
                const previousLocalPaths = currentLocalPaths;
                const previousPolicies = currentConflictPolicies;
                const nextLocalPaths = previousLocalPaths.filter((path) =>
                  failedSources.has(normalizePortablePath(path)),
                );
                if (nextLocalPaths.length > 0) {
                  currentLocalPaths = nextLocalPaths;
                  currentConflictPolicies = previousPolicies.filter((_, index) =>
                    failedSources.has(normalizePortablePath(previousLocalPaths[index] ?? '')),
                  );
                  setUploadOperationRunning();
                }
                throw new Error(failureMessage);
              }
            },
            () =>
              useTransferStore.getState().operations.find(
                (item) => item.operationId === operationId,
              )?.status !== 'cancelling',
          );
          // The backend's final progress event is the only other completion
          // signal; mark completion explicitly in case that event is lost.
          const operation = useTransferStore.getState().operations.find(
            (item) => item.operationId === operationId,
          );
          if (operation?.status === 'cancelling') {
            // The upload finished before the cancel request took effect.
            markOperationCancelled(operationId);
          } else {
            markOperationCompleted(operationId);
          }
        } catch (error) {
          const operation = useTransferStore.getState().operations.find(
            (item) => item.operationId === operationId,
          );
          if (operation?.status === 'cancelling') {
            markOperationCancelled(operationId);
            return;
          }
          markOperationFailed(
            operationId,
            getLocalizedErrorMessage(error),
          );
          throw error;
        }
      };

      await runUpload();
    },
    [
      remoteConnection,
      remoteConnectionKey,
      connection.id,
      panePath,
      addOperation,
      markOperationFailed,
      markOperationRunning,
      markOperationCompleted,
      markOperationCancelled,
    ],
  );

  const downloadRemotePaths = useCallback(
    async (remotePaths: string[], destinationDirectory: string, operationId = createOperationId(connection.id, 'download'), conflictPolicies: UploadConflictPolicy[] = [], saveDestination?: SaveFileDestination) => {
      let currentRemotePaths = remotePaths;
      let currentConflictPolicies = conflictPolicies;
      let attemptNumber = 0;
      let activeAttemptId = operationId;
      let runDownload: () => Promise<void>;
      const setDownloadOperationRunning = () => {
        addOperation({
          operationId,
          activeAttemptId,
          kind: 'download',
          route: {
            source: { host: `${remoteConnection.username}@${remoteConnection.host}:${remoteConnection.port}`, path: remotePaths.join('\n') },
            destination: { path: saveDestination?.path ?? destinationDirectory },
          },
          ownerId: connection.id,
          connectionId: remoteConnectionKey,
          paths: currentRemotePaths,
          currentPath: currentRemotePaths[0],
          totalBytes: 0,
          processedBytes: 0,
          totalSteps: currentRemotePaths.length,
          completedSteps: 0,
          status: 'running',
          retry: runDownload,
          cancel: () => invokeCancelDownload(activeAttemptId),
        });
      };
      runDownload = async (): Promise<void> => {
        try {
          await runWithConfiguredRetries(
            async () => {
              attemptNumber += 1;
              activeAttemptId = attemptNumber === 1 ? operationId : `${operationId}:attempt-${attemptNumber}`;
              setDownloadOperationRunning();
              if (
                useTransferStore.getState().operations.find(
                  (item) => item.operationId === operationId,
                )?.status === 'cancelling'
              ) {
                throw new Error('download cancelled');
              }
              const batchResult = await invokeDownloadRemotePaths({
                ...remoteConnection,
                remotePaths: currentRemotePaths,
                destinationDirectory,
                saveDestination,
                conflictPolicies: currentConflictPolicies,
                operationId: activeAttemptId,
              });
              const failureMessage = summarizeFailedItems('download', batchResult);
              if (failureMessage) {
                const failedSources = new Set(
                  failedTransferItems(batchResult).map((item) =>
                    normalizePortablePath(item.sourcePath),
                  ),
                );
                const previousRemotePaths = currentRemotePaths;
                const previousPolicies = currentConflictPolicies;
                const nextRemotePaths = previousRemotePaths.filter((path) =>
                  failedSources.has(normalizePortablePath(path)),
                );
                if (nextRemotePaths.length > 0) {
                  currentRemotePaths = nextRemotePaths;
                  currentConflictPolicies = previousPolicies.filter((_, index) =>
                    failedSources.has(normalizePortablePath(previousRemotePaths[index] ?? '')),
                  );
                  setDownloadOperationRunning();
                }
                throw new Error(failureMessage);
              }
            },
            () =>
              useTransferStore.getState().operations.find(
                (item) => item.operationId === operationId,
              )?.status !== 'cancelling',
          );
          // The backend's final progress event is the only other completion
          // signal; mark completion explicitly in case that event is lost.
          const operation = useTransferStore.getState().operations.find(
            (item) => item.operationId === operationId,
          );
          if (operation?.status === 'cancelling' && !saveDestination) {
            // Preserve the existing cancel handling for directory downloads.
            markOperationCancelled(operationId);
          } else {
            markOperationCompleted(operationId);
          }
        } catch (error) {
          const operation = useTransferStore.getState().operations.find(
            (item) => item.operationId === operationId,
          );
          if (operation?.status === 'cancelling') {
            useTransferStore.getState().markOperationCancelled(operationId);
            return;
          }
          markOperationFailed(
            operationId,
            getLocalizedErrorMessage(error),
          );
          throw error;
        }
      };
      await runDownload();
    },
    [remoteConnection, remoteConnectionKey, connection.id, addOperation, markOperationFailed, markOperationCompleted, markOperationCancelled],
  );

  const openRemoteFile = useCallback(
    async (path: string, applicationId?: string) => {
      const previousOperationId = openRemoteFileOperationRef.current;
      openRemoteFileOperationRef.current = undefined;
      cancelRemoteFileReadOperation(previousOperationId);

      const operationId = createOperationId(connection.id, 'open');
      openRemoteFileOperationRef.current = operationId;
      try {
        await invokeOpenRemoteFile({
          ...remoteConnection,
          path,
          operationId,
          applicationId,
        });
      } catch (error) {
        if (!locallyCancelledRemoteFileReadsRef.current.has(operationId)) {
          throw error;
        }
      } finally {
        locallyCancelledRemoteFileReadsRef.current.delete(operationId);
        if (openRemoteFileOperationRef.current === operationId) {
          openRemoteFileOperationRef.current = undefined;
        }
      }
    },
    [cancelRemoteFileReadOperation, connection.id, remoteConnection],
  );

  const previewRemoteFile = useCallback(
    async (path: string): Promise<ReadRemoteFileResponse> => {
      cancelRemoteFilePreview();
      const operationId = createOperationId(connection.id, 'preview');
      previewRemoteFileOperationRef.current = operationId;
      try {
        return await invokePreviewRemoteFile({
          ...remoteConnection,
          path,
          operationId,
        });
      } finally {
        locallyCancelledRemoteFileReadsRef.current.delete(operationId);
        if (previewRemoteFileOperationRef.current === operationId) {
          previewRemoteFileOperationRef.current = undefined;
        }
      }
    },
    [cancelRemoteFilePreview, connection.id, remoteConnection],
  );

  const readRemoteFileForEdit = useCallback(
    async (path: string): Promise<ReadEditableFileResponse> => {
      cancelRemoteFilePreview();
      const operationId = createOperationId(connection.id, 'edit-read');
      previewRemoteFileOperationRef.current = operationId;
      try {
        return await invokeReadRemoteFileForEdit({
          ...remoteConnection,
          path,
          operationId,
        });
      } finally {
        locallyCancelledRemoteFileReadsRef.current.delete(operationId);
        if (previewRemoteFileOperationRef.current === operationId) {
          previewRemoteFileOperationRef.current = undefined;
        }
      }
    },
    [cancelRemoteFilePreview, connection.id, remoteConnection],
  );

  const writeRemoteFile = useCallback(
    async (params: {
      path: string;
      content: string;
      expectedSha256?: string | null;
      expectedSize?: number | null;
      force?: boolean;
      lineEnding?: TextLineEnding;
      hasBom?: boolean;
    }): Promise<WriteFileResponse> => {
      const operationId = createOperationId(connection.id, 'edit-write');
      const response = await invokeWriteRemoteFile({
        ...remoteConnection,
        path: params.path,
        content: params.content,
        expectedSha256: params.expectedSha256,
        expectedSize: params.expectedSize,
        force: params.force,
        lineEnding: params.lineEnding,
        hasBom: params.hasBom,
        operationId,
      });
      if (response.status === 'saved') {
        invalidatePaneListingCache();
      }
      return response;
    },
    [connection.id, invalidatePaneListingCache, remoteConnection],
  );

  return {
    loadRemoteDirectory,
    createRemoteEntry,
    renameRemotePath,
    copyRemotePath,
    deleteRemotePaths,
    updateRemotePermissions,
    uploadLocalPaths,
    downloadRemotePaths,
    openRemoteFile,
    previewRemoteFile,
    readRemoteFileForEdit,
    writeRemoteFile,
    cancelRemoteFileOpen,
    cancelRemoteFilePreview,
    invalidatePaneListingCache,
  };
}
