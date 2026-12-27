import { writeClipboardText } from '@/lib/clipboard';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  invokeCopyLocalPaths,
  invokeCancelRemoteCopy,
  invokeGetFileOpenDefaultIcon,
  invokeListFileOpenApplications,
  invokeOpenLocalFileWithApplication,
  invokePickLocalFiles,
  invokePickLocalFolder,
  invokePickPreviewSaveDestination,
  invokeReadLocalFileForEdit,
  invokeRenameLocalPath,
  invokeRevealPath,
  invokeSaveLocalPreviewFile,
  invokeTrashLocalPaths,
  invokePasteLocalPaths,
  invokeWriteLocalFile,
} from '@/lib/ipc/tauri';
import { useLocalDirectory } from '@/hooks/useLocalDirectory';
import { parentPortablePath, parentPosixPath, portableBaseName } from '@/lib/path-utils';
import { useSftpConnection } from '@/hooks/useSftpConnection';
import { useToast } from '@/hooks/useToast';
import { useI18n } from '@/hooks/useI18n';
import {
  getSftpPaneConnection,
  getSftpPaneConnectionKey,
  getSftpPaneSource,
  useSftpStore,
  type SftpConnection,
  type SftpSide,
} from '@/stores/sftpStore';
import {
  runPathOperation,
  useTransferStore,
  type PathOperationScope,
} from '@/stores/transferStore';
import { createLogger } from '@/lib/logger';
import { getLocalizedErrorMessage, getToastErrorMessage } from '@/lib/error';
import type { FileEntry } from '@/components/sftp/utils';
import type {
  FileOpenApplication,
  ReadEditableFileResponse,
  ReadRemoteFileResponse,
  RemoteFileEntry,
  RemoteFileKind,
  TextLineEnding,
  UploadConflictPolicy,
  WriteFileResponse,
} from '@/types';
import { useAppStore } from '@/stores/appStore';
import { isTransferTargetCurrent } from '@/lib/sftp/transfer-target';
import { copyRemoteTransferBatch } from '@/lib/sftp/transfer-resume';
import { isDangerousRemoteOpenFileName } from '@/lib/sftp/sftp-preview';

const logger = createLogger('sftp');
const MAX_PREVIEW_CACHE_ENTRIES = 20;
const MAX_PREVIEW_CACHE_BYTES = 16 * 1024 * 1024;
const previewEntryCollator = typeof Intl !== 'undefined' ? new Intl.Collator(undefined) : null;

interface PreviewCacheEntry {
  content: ReadRemoteFileResponse;
  bytes: number;
  size?: number;
  modifiedAt?: number;
}

export type UploadConflictAction = 'overwrite' | 'replace' | 'skip' | 'cancel';

export interface PendingUploadConflict {
  localPath: string;
  targetName: string;
  existingKind: RemoteFileKind;
  remainingConflicts: number;
  existingSize?: number;
  existingModifiedAt?: number;
  sourceKind?: RemoteFileKind;
  sourceSize?: number;
  sourceModifiedAt?: number;
  destinationPath?: string;
}

export type SftpPreviewTarget = Pick<FileEntry, 'path' | 'name' | 'size'>;

export interface SftpPreviewFileActions {
  isRemote: boolean;
  open: (target: SftpPreviewTarget, applicationId?: string) => Promise<void>;
  getDefaultApplicationIcon: (target: Pick<SftpPreviewTarget, 'path' | 'name'>) => Promise<string | null>;
  listApplications: (target: SftpPreviewTarget) => Promise<FileOpenApplication[]>;
  reveal: (target: SftpPreviewTarget) => Promise<void>;
  saveAs: (target: SftpPreviewTarget) => Promise<void>;
}

export interface SftpPreviewEditActions {
  isRemote: boolean;
  maxEditBytes: number;
  readForEdit: (path: string) => Promise<ReadEditableFileResponse>;
  saveFile: (params: {
    path: string;
    content: string;
    expectedSha256?: string | null;
    expectedSize?: number | null;
    force?: boolean;
    lineEnding?: TextLineEnding;
    hasBom?: boolean;
  }) => Promise<WriteFileResponse>;
  onSaved?: (path: string, content: string, response: WriteFileResponse) => void;
}

export interface SftpPreviewNavigation {
  index: number;
  total: number;
  hasPrevious: boolean;
  hasNext: boolean;
  onPrevious: () => void;
  onNext: () => void;
}

export interface PendingDangerousOpen {
  path: string;
  name: string;
  applicationId?: string;
}

export interface UseSftpPaneActionsResult {
  createMode: 'file' | 'folder' | null;
  renameTarget?: FileEntry;
  permissionsTarget?: RemoteFileEntry;
  propertiesTarget?: FileEntry;
  previewTarget?: SftpPreviewTarget;
  previewContent?: ReadRemoteFileResponse;
  previewError?: string;
  previewFileActions?: SftpPreviewFileActions;
  previewEditActions?: SftpPreviewEditActions;
  previewNavigation?: SftpPreviewNavigation;
  onRetryPreview?: () => Promise<void>;
  onVisibleFilesChange?: (files: FileEntry[]) => void;
  pendingDangerousOpen?: PendingDangerousOpen;
  confirmDangerousOpen?: () => Promise<void>;
  cancelDangerousOpen?: () => void;
  hasLocalClipboard: boolean;
  onOpen: (entry: FileEntry) => void;
  onOpenWithDefaultEditor: (entry?: Pick<FileEntry, 'path' | 'kind'>) => Promise<void>;
  onRevealInFileManager?: (targetPath?: string) => Promise<void>;
  onPreview: (entry?: FileEntry) => Promise<void>;
  onDownload: (entry?: FileEntry) => Promise<void>;
  onBatchDownload: (entries?: FileEntry[]) => Promise<void>;
  uploadWithPolicies: (localPaths: string[], destinationDirectory: string, policies: UploadConflictPolicy[], operationId?: string) => Promise<void>;
  copyWithPolicies: (sourcePaths: string[], destinationDirectory: string, policies: UploadConflictPolicy[], operationId?: string) => Promise<void>;
  onCopy: (entry?: FileEntry | FileEntry[]) => boolean;
  onPaste: () => Promise<void>;
  onRename: (entry?: FileEntry) => void;
  onDelete: (entries?: FileEntry[]) => Promise<void>;
  onCopyName: (entry?: FileEntry) => Promise<boolean>;
  onCopyPath: (entry?: FileEntry) => Promise<boolean>;
  onCopyContainingDirectory: (entry?: FileEntry) => Promise<boolean>;
  onNewFile: () => void;
  onNewFolder: () => void;
  onUploadFiles: () => Promise<void>;
  onUploadFolders: () => Promise<void>;
  onEditPermissions: (entry?: FileEntry) => void;
  onProperties: (entry?: FileEntry) => void;
  onToggleBookmark: (path?: string) => void;
  onRefresh: () => Promise<void>;
  onToggleBatchMode: () => void;
  onCopyCurrentDirectoryPath: () => Promise<boolean>;
  setCreateMode: (mode: 'file' | 'folder' | null) => void;
  setRenameTarget: (entry?: FileEntry) => void;
  setPermissionsTarget: (entry?: RemoteFileEntry) => void;
  setPropertiesTarget: (entry?: FileEntry) => void;
  closePreview: () => void;
  handleCreate: (name: string, kind: 'file' | 'directory') => Promise<void>;
  handleRename: (newName: string) => Promise<void>;
  handlePermissions: (permissions: number) => Promise<void>;
}

export function parentDirectoryPath(path: string, isLocal = true): string {
  return isLocal ? parentPortablePath(path) : parentPosixPath(path);
}

function remoteDestinationPath(directory: string, sourcePath: string): string {
  const name = portableBaseName(sourcePath);
  const base = directory === '/' ? '' : directory.replace(/\/+$/, '');
  return `${base}/${name}`;
}

export function useSftpPaneActions(
  connection: SftpConnection,
  side: SftpSide,
  localMode?: boolean,
  onEnqueueLocalUpload?: (localPaths: string[], destinationDirectory: string) => void,
): UseSftpPaneActionsResult {
  const isLocal = localMode ?? side === 'local';
  const path = side === 'local' ? connection.localPath : connection.remotePath;
  const entries = side === 'local' ? connection.localEntries : connection.remoteEntries;
  const pane = side === 'local' ? connection.localPane : connection.remotePane;
  const remoteBookmarks = connection.remoteBookmarks[side];
  const remoteConnection = getSftpPaneConnection(connection, side);
  const remoteConnectionKey = getSftpPaneConnectionKey(connection, side);

  const { loadLocalDirectory, createLocalEntry, openLocalPath, previewLocalFile } = useLocalDirectory(connection, side);
  const {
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
  } = useSftpConnection(connection, side);
  const {
    addOperation,
    markOperationCompleted,
    markOperationCancelled,
    markOperationFailed,
    markOperationRunning,
    removeOperation,
  } = useTransferStore(
    useShallow((state) => ({
      addOperation: state.addOperation,
      markOperationCompleted: state.markOperationCompleted,
      markOperationCancelled: state.markOperationCancelled,
      markOperationFailed: state.markOperationFailed,
      markOperationRunning: state.markOperationRunning,
      removeOperation: state.removeOperation,
    })),
  );
  const { error, info, success } = useToast();
  const { t } = useI18n();

  const setPaneState = useSftpStore((state) => state.setPaneState);
  const setRemoteClipboard = useSftpStore((state) => state.setRemoteClipboard);
  const addRemoteBookmark = useSftpStore((state) => state.addRemoteBookmark);
  const removeRemoteBookmark = useSftpStore((state) => state.removeRemoteBookmark);
  const localBookmarks = useSftpStore((state) => state.localBookmarks);
  const addLocalBookmark = useSftpStore((state) => state.addLocalBookmark);
  const removeLocalBookmark = useSftpStore((state) => state.removeLocalBookmark);
  // App-global local clipboard: copy in one local pane, paste in any other.
  const localClipboard = useSftpStore((state) => state.localClipboard);
  const setLocalClipboard = useSftpStore((state) => state.setLocalClipboard);

  const [createMode, setCreateMode] = useState<'file' | 'folder' | null>(null);
  const [renameTarget, setRenameTarget] = useState<FileEntry | undefined>(undefined);
  const [permissionsTarget, setPermissionsTarget] = useState<RemoteFileEntry | undefined>(undefined);
  const [propertiesTarget, setPropertiesTarget] = useState<FileEntry | undefined>(undefined);
  const [previewTarget, setPreviewTarget] = useState<SftpPreviewTarget | undefined>(undefined);
  const [previewContent, setPreviewContent] = useState<ReadRemoteFileResponse | undefined>(undefined);
  const [previewError, setPreviewError] = useState<string | undefined>(undefined);
  const [orderedPreviewFiles, setOrderedPreviewFiles] = useState<FileEntry[] | null>(null);
  const [pendingDangerousOpen, setPendingDangerousOpen] = useState<PendingDangerousOpen | undefined>(undefined);
  const previewRequestIdRef = useRef(0);
  const lastPreviewEntryRef = useRef<FileEntry | undefined>(undefined);
  const previewCacheRef = useRef<Map<string, PreviewCacheEntry>>(new Map());
  const previewCacheBytesRef = useRef(0);

  const clearPreviewCache = useCallback(() => {
    previewCacheRef.current.clear();
    previewCacheBytesRef.current = 0;
  }, []);

  const readCachedPreview = useCallback((target: FileEntry): ReadRemoteFileResponse | undefined => {
    const cache = previewCacheRef.current;
    const entry = cache.get(target.path);
    if (!entry) return undefined;
    if (entry.size !== target.size || entry.modifiedAt !== target.modifiedAt) {
      previewCacheBytesRef.current -= entry.bytes;
      cache.delete(target.path);
      return undefined;
    }
    cache.delete(target.path);
    cache.set(target.path, entry);
    return entry.content;
  }, []);

  const cachePreviewContent = useCallback((target: FileEntry, content: ReadRemoteFileResponse) => {
    const bytes = content.contentBytes
      ? content.contentBytes.byteLength
      : content.content.length * 2;
    if (bytes > MAX_PREVIEW_CACHE_BYTES) return;
    const cache = previewCacheRef.current;
    const existing = cache.get(target.path);
    if (existing) {
      previewCacheBytesRef.current -= existing.bytes;
      cache.delete(target.path);
    }
    cache.set(target.path, {
      content,
      bytes,
      size: target.size,
      modifiedAt: target.modifiedAt,
    });
    previewCacheBytesRef.current += bytes;
    while (cache.size > MAX_PREVIEW_CACHE_ENTRIES || previewCacheBytesRef.current > MAX_PREVIEW_CACHE_BYTES) {
      const oldest = cache.entries().next().value;
      if (!oldest) break;
      cache.delete(oldest[0]);
      previewCacheBytesRef.current -= oldest[1].bytes;
    }
  }, []);

  // Pending remote reads belong to the pane source and exact authentication
  // generation that started them. Cancel both open and preview work before a
  // source/credential change; invalidating the preview id also keeps an old
  // completion from repainting the new pane or surfacing a cancellation toast.
  useEffect(() => () => {
    previewRequestIdRef.current += 1;
    cancelRemoteFileOpen();
    cancelRemoteFilePreview();
    clearPreviewCache();
    setPreviewTarget(undefined);
    setPreviewContent(undefined);
    setPreviewError(undefined);
    setOrderedPreviewFiles(null);
    lastPreviewEntryRef.current = undefined;
    setPendingDangerousOpen(undefined);
  }, [
    cancelRemoteFileOpen,
    cancelRemoteFilePreview,
    clearPreviewCache,
    connection.id,
    side,
    isLocal,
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

  const defaultShowHiddenFiles = useAppStore((state) => state.sftpShowHiddenFiles);
  const showHiddenFiles = pane.showHiddenFiles ?? defaultShowHiddenFiles;
  const selectedPaths = pane.selectedPaths;
  const selectedEntries = useMemo(() => {
    if (selectedPaths.length === 0) return [];
    const selectedSet = new Set(selectedPaths);
    const revealPath = pane.revealRequest && selectedSet.has(pane.revealRequest.path)
      ? pane.revealRequest.path
      : undefined;
    return entries.filter((entry) =>
      selectedSet.has(entry.path)
      && (showHiddenFiles || !entry.name.startsWith('.') || entry.path === revealPath),
    );
  }, [entries, pane.revealRequest, selectedPaths, showHiddenFiles]);

  const runAfterPathsIdle = useCallback(
    <T,>(
      scopes: PathOperationScope[],
      task: () => Promise<T> | T,
      queueKey?: string,
    ) =>
      runPathOperation(scopes, task, {
        ownerId: connection.id,
        queueKey,
        onQueued: () => info(t('sftp.transfer.queued')),
      }),
    [connection.id, info, t],
  );

  const reload = useCallback(async () => {
    if (isLocal) {
      await loadLocalDirectory(path);
    } else {
      await loadRemoteDirectory(path);
    }
  }, [isLocal, loadLocalDirectory, loadRemoteDirectory, path]);

  const clearSelection = useCallback(() => {
    setPaneState(connection.id, side, { selectedPaths: [] });
  }, [connection.id, setPaneState, side]);

  const reloadAfterTransfer = useCallback(async () => {
    const canApply = () => isTransferTargetCurrent(
      connection,
      useSftpStore.getState().connections.find((item) => item.id === connection.id),
      side,
      path,
    );
    if (isLocal) await loadLocalDirectory(path, canApply);
    else await loadRemoteDirectory(path, canApply);
  }, [connection, isLocal, loadLocalDirectory, loadRemoteDirectory, path, side]);

  const onOpen = useCallback(
    (entry: FileEntry) => {
      if (entry.kind !== 'directory') return;
      if (isLocal) {
        loadLocalDirectory(entry.path);
      } else {
        loadRemoteDirectory(entry.path);
      }
      clearSelection();
    },
    [isLocal, loadLocalDirectory, loadRemoteDirectory, clearSelection],
  );

  const executeOpenWithDefaultEditor = useCallback(
    async (targetPath: string, applicationId?: string) => {
      try {
        if (isLocal && applicationId) {
          await invokeOpenLocalFileWithApplication(targetPath, applicationId);
        } else if (isLocal) {
          await openLocalPath(targetPath);
        } else {
          await openRemoteFile(targetPath, applicationId);
        }
      } catch (err) {
        logger.warn(`Failed to open ${isLocal ? 'local' : 'remote'} file: ${targetPath}`, err);
        error(getToastErrorMessage(err));
      }
    },
    [isLocal, openLocalPath, openRemoteFile, error],
  );

  const onOpenWithDefaultEditor = useCallback(
    async (entry?: Pick<FileEntry, 'path' | 'kind'> & { name?: string }, applicationId?: string) => {
      const target = entry ?? selectedEntries[0];
      if (!target || target.kind === 'directory') return;
      const targetName = target.name ?? target.path.split(/[\\/]/).filter(Boolean).pop() ?? target.path;
      if (!isLocal && isDangerousRemoteOpenFileName(targetName)) {
        setPendingDangerousOpen({ path: target.path, name: targetName, applicationId });
        return;
      }
      await executeOpenWithDefaultEditor(target.path, applicationId);
    },
    [executeOpenWithDefaultEditor, isLocal, selectedEntries],
  );

  const confirmDangerousOpen = useCallback(async () => {
    const pending = pendingDangerousOpen;
    if (!pending) return;
    setPendingDangerousOpen(undefined);
    await executeOpenWithDefaultEditor(pending.path, pending.applicationId);
  }, [executeOpenWithDefaultEditor, pendingDangerousOpen]);

  const cancelDangerousOpen = useCallback(() => {
    setPendingDangerousOpen(undefined);
  }, []);

  const loadPreview = useCallback(
    async (entry?: FileEntry, options?: { bypassCache?: boolean }) => {
      const target = entry ?? selectedEntries[0];
      if (!target || target.kind === 'directory') return;
      if (options?.bypassCache) {
        const existing = previewCacheRef.current.get(target.path);
        if (existing) {
          previewCacheBytesRef.current -= existing.bytes;
          previewCacheRef.current.delete(target.path);
        }
      } else {
        const cached = readCachedPreview(target);
        if (cached) {
          previewRequestIdRef.current += 1;
          if (!isLocal) cancelRemoteFilePreview();
          lastPreviewEntryRef.current = target;
          setPreviewTarget({ path: cached.path, name: cached.name, size: cached.size });
          setPreviewContent(cached);
          setPreviewError(undefined);
          return;
        }
      }
      const requestId = ++previewRequestIdRef.current;
      lastPreviewEntryRef.current = target;
      setPreviewTarget({ path: target.path, name: target.name, size: target.size });
      setPreviewContent(undefined);
      setPreviewError(undefined);
      try {
        const content = isLocal
          ? await previewLocalFile(target.path)
          : await previewRemoteFile(target.path);
        if (previewRequestIdRef.current === requestId) {
          cachePreviewContent(target, content);
          setPreviewTarget({ path: content.path, name: content.name, size: content.size });
          setPreviewContent(content);
          setPreviewError(undefined);
        }
      } catch (err) {
        if (previewRequestIdRef.current !== requestId) return;
        setPreviewContent(undefined);
        setPreviewError(getToastErrorMessage(err));
        logger.warn(`Failed to preview ${isLocal ? 'local' : 'remote'} file: ${target.path}`, err);
      }
    },
    [cachePreviewContent, cancelRemoteFilePreview, isLocal, previewLocalFile, previewRemoteFile, readCachedPreview, selectedEntries],
  );

  const onPreview = useCallback(
    (entry?: FileEntry) => loadPreview(entry),
    [loadPreview],
  );

  const onRetryPreview = useCallback(async () => {
    const target = lastPreviewEntryRef.current
      ?? (previewTarget ? { path: previewTarget.path, name: previewTarget.name, kind: 'file' as const, size: previewTarget.size } : undefined);
    if (target) {
      await loadPreview(target, { bypassCache: true });
    }
  }, [loadPreview, previewTarget]);

  const closePreview = useCallback(() => {
    previewRequestIdRef.current += 1;
    cancelRemoteFilePreview();
    clearPreviewCache();
    setPreviewTarget(undefined);
    setPreviewContent(undefined);
    setPreviewError(undefined);
    lastPreviewEntryRef.current = undefined;
    setPendingDangerousOpen(undefined);
  }, [cancelRemoteFilePreview, clearPreviewCache]);

  const onVisibleFilesChange = useCallback((files: FileEntry[]) => {
    setOrderedPreviewFiles((prev) => {
      if (
        prev !== null
        && prev.length === files.length
        && prev.every((item, index) => item.path === files[index]?.path)
      ) {
        return prev;
      }
      return files;
    });
  }, []);

  useEffect(() => {
    setOrderedPreviewFiles(null);
    clearPreviewCache();
  }, [clearPreviewCache, path]);

  const defaultPreviewableEntries = useMemo(
    () => {
      if (!previewTarget) return [];
      return entries
        .filter((entry) => entry.kind === 'file' && (showHiddenFiles || !entry.name.startsWith('.')))
        .sort((left, right) => (
          previewEntryCollator ? previewEntryCollator.compare(left.name, right.name) : left.name.localeCompare(right.name)
        ));
    },
    [entries, previewTarget, showHiddenFiles],
  );
  const previewableEntries = orderedPreviewFiles ?? defaultPreviewableEntries;
  const previewNavigation = useMemo<SftpPreviewNavigation | undefined>(() => {
    if (!previewTarget || previewableEntries.length <= 1) return undefined;
    const currentIndex = previewableEntries.findIndex((entry) => entry.path === previewTarget.path);
    if (currentIndex === -1) return undefined;
    return {
      index: currentIndex,
      total: previewableEntries.length,
      hasPrevious: currentIndex > 0,
      hasNext: currentIndex < previewableEntries.length - 1,
      onPrevious: () => {
        const previous = previewableEntries[currentIndex - 1];
        if (previous) void onPreview(previous);
      },
      onNext: () => {
        const next = previewableEntries[currentIndex + 1];
        if (next) void onPreview(next);
      },
    };
  }, [onPreview, previewTarget, previewableEntries]);

  const getDefaultApplicationIcon = useCallback<SftpPreviewFileActions['getDefaultApplicationIcon']>(
    ({ name, path }) => invokeGetFileOpenDefaultIcon(name, isLocal ? path : undefined),
    [isLocal],
  );

  const previewFileActions = useMemo<SftpPreviewFileActions>(() => ({
    isRemote: !isLocal,
    open: (target, applicationId) => onOpenWithDefaultEditor({ path: target.path, kind: 'file' }, applicationId),
    getDefaultApplicationIcon,
    listApplications: (target) => invokeListFileOpenApplications(target.name, isLocal ? target.path : undefined),
    reveal: async (target) => {
      try {
        if (isLocal) {
          await invokeRevealPath(target.path);
          return;
        }
        const directory = parentPosixPath(target.path);
        const requestId = previewRequestIdRef.current;
        const currentConnection = () => useSftpStore.getState().connections.find((item) => item.id === connection.id);
        const isCurrentSource = () => {
          const current = currentConnection();
          return current !== undefined && getSftpPaneSource(current, side) === 'remote'
            && getSftpPaneConnectionKey(current, side) === remoteConnectionKey;
        };
        await loadRemoteDirectory(directory, isCurrentSource);
        const current = currentConnection();
        if (!current || !isCurrentSource() || requestId !== previewRequestIdRef.current) return;
        const listing = side === 'local' ? current.localEntries : current.remoteEntries;
        const listingError = side === 'local' ? current.localError : current.remoteError;
        const listedPath = side === 'local' ? current.localPath : current.remotePath;
        if (listingError) {
          error(listingError);
        } else if (listedPath !== directory || !listing.some((entry) => entry.path === target.path)) {
          error(t('sftp.preview.revealMissing'));
        } else {
          setPaneState(connection.id, side, { selectedPaths: [target.path], revealRequest: { path: target.path } });
          closePreview();
        }
      } catch (err) {
        error(getToastErrorMessage(err));
      }
    },
    saveAs: async (target) => {
      try {
        const requestId = previewRequestIdRef.current;
        const destination = await invokePickPreviewSaveDestination(target.name, t('sftp.preview.saveAs'), isLocal ? target.path : undefined);
        if (!destination || requestId !== previewRequestIdRef.current) return;
        if (isLocal) {
          await invokeSaveLocalPreviewFile(target.path, destination);
          success(t('sftp.preview.fileSaved'));
          return;
        }
        await runAfterPathsIdle([{ connectionId: remoteConnectionKey, paths: [target.path] }], () =>
          downloadRemotePaths([target.path], parentPortablePath(destination.path), undefined, [], destination),
        );
      } catch (err) {
        error(getToastErrorMessage(err));
      }
    },
  }), [
    closePreview,
    connection.id,
    downloadRemotePaths,
    error,
    getDefaultApplicationIcon,
    isLocal,
    loadRemoteDirectory,
    onOpenWithDefaultEditor,
    remoteConnectionKey,
    runAfterPathsIdle,
    setPaneState,
    side,
    success,
    t,
  ]);

  const onDownload = useCallback(
    async (entry?: FileEntry) => {
      if (isLocal) return;
      const target = entry ?? selectedEntries[0];
      if (!target) return;
      const targetScope = [{ connectionId: remoteConnectionKey, paths: [target.path] }];
      try {
        const configuredDirectory = useAppStore.getState().sftpDownloadDirectory;
        const folders = configuredDirectory ? [configuredDirectory] : await invokePickLocalFolder();
        if (!folders.length) return;
        await runAfterPathsIdle(targetScope, () =>
          downloadRemotePaths([target.path], folders[0]),
        );
      } catch (err) {
        logger.warn(`Failed to download: ${target.path}`, err);
        error(getToastErrorMessage(err));
      }
    },
    [downloadRemotePaths, isLocal, remoteConnectionKey, runAfterPathsIdle, selectedEntries, error],
  );

  const onBatchDownload = useCallback(
    async (entriesToDownload?: FileEntry[]) => {
      const targets = entriesToDownload?.length ? entriesToDownload : selectedEntries;
      if (isLocal || !targets.length) return;
      const selectedRemotePaths = targets.map((entry) => entry.path);
      const selectedScopes = [{ connectionId: remoteConnectionKey, paths: selectedRemotePaths }];
      try {
        const configuredDirectory = useAppStore.getState().sftpDownloadDirectory;
        const folders = configuredDirectory ? [configuredDirectory] : await invokePickLocalFolder();
        if (!folders.length) return;
        await runAfterPathsIdle(selectedScopes, () =>
          downloadRemotePaths(selectedRemotePaths, folders[0]),
        );
      } catch (err) {
        logger.warn('Batch download failed', err);
        error(getToastErrorMessage(err));
      }
    },
    [downloadRemotePaths, isLocal, remoteConnectionKey, runAfterPathsIdle, selectedEntries, error],
  );

  const onCopy = useCallback(
    (entry?: FileEntry | FileEntry[]) => {
      if (isLocal) {
        const targets = Array.isArray(entry) ? entry : entry ? [entry] : selectedEntries;
        if (!targets.length) return false;
        setLocalClipboard(targets);
        return true;
      }
      const target = Array.isArray(entry) ? entry[0] : (entry ?? selectedEntries[0]);
      if (!target) return false;
      setRemoteClipboard(connection.id, {
        sourcePath: target.path,
        sourceName: target.name,
        kind: target.kind,
        sourceSide: side,
        sourceConnection: remoteConnection,
        sourceConnectionKey: remoteConnectionKey,
      });
      return true;
    },
    [connection.id, isLocal, remoteConnection, remoteConnectionKey, selectedEntries, setRemoteClipboard, side],
  );

  const onPaste = useCallback(async () => {
    if (isLocal) {
      if (!localClipboard.length) return;
      try {
        await invokePasteLocalPaths(
          localClipboard.map((entry) => entry.path),
          path,
          t('sftp.copySuffix'),
        );
        await reloadAfterTransfer();
      } catch (err) {
        logger.warn('Local paste failed', err);
        error(getToastErrorMessage(err));
      }
      return;
    }
    if (!connection.remoteClipboard) return;
    const clipboard = connection.remoteClipboard;
    const destinationBase = path === '/' ? '' : path.replace(/\/+$/, '');
    const destinationPath = `${destinationBase}/${clipboard.sourceName}`;
    const transferScopes = [
      { connectionId: clipboard.sourceConnectionKey, paths: [clipboard.sourcePath] },
      { connectionId: remoteConnectionKey, paths: [destinationPath] },
    ];
    try {
      await runAfterPathsIdle(transferScopes, async () => {
        if (clipboard.sourceConnectionKey === remoteConnectionKey) {
          await copyRemotePath(clipboard.sourcePath, path);
        } else {
          const operationId = `${connection.id}-remote-copy-${crypto.randomUUID()}`;
          const request = {
            sourceConnection: clipboard.sourceConnection,
            destinationConnection: remoteConnection,
            sourcePaths: [clipboard.sourcePath],
            destinationDirectory: path,
            conflictPolicies: ['fail'] as UploadConflictPolicy[],
            operationId,
          };
          let pasteCopyAttempt = 0;
          const runRemoteCopy = async (): Promise<void> => {
            pasteCopyAttempt += 1;
            const attemptId = pasteCopyAttempt === 1 ? operationId : `${operationId}:attempt-${pasteCopyAttempt}`;
            request.operationId = attemptId;
            markOperationRunning(operationId);
            useTransferStore.getState().setOperationAttempt(
              operationId,
              attemptId,
              () => invokeCancelRemoteCopy(attemptId),
            );
            try {
              if (
                useTransferStore.getState().operations.find(
                  (item) => item.operationId === operationId,
                )?.status === 'cancelling'
              ) {
                markOperationCancelled(operationId);
                return;
              }
              await copyRemoteTransferBatch(request);
              if (
                useTransferStore.getState().operations.find(
                  (item) => item.operationId === operationId,
                )?.status === 'cancelling'
              ) {
                markOperationCancelled(operationId);
                return;
              }
              markOperationCompleted(operationId);
              void reloadAfterTransfer();
            } catch (copyError) {
              const operation = useTransferStore.getState().operations.find(
                (item) => item.operationId === operationId,
              );
              if (operation?.status === 'cancelling') {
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
          addOperation({
            operationId,
            kind: 'remote-copy',
            route: {
              source: { host: `${clipboard.sourceConnection.username}@${clipboard.sourceConnection.host}:${clipboard.sourceConnection.port}`, path: clipboard.sourcePath },
              destination: { host: `${remoteConnection.username}@${remoteConnection.host}:${remoteConnection.port}`, path },
            },
            ownerId: connection.id,
            connectionId: clipboard.sourceConnectionKey,
            paths: [clipboard.sourcePath],
            pathScopes: transferScopes,
            currentPath: clipboard.sourcePath,
            totalBytes: 0,
            processedBytes: 0,
            totalSteps: 1,
            completedSteps: 0,
            status: 'running',
            retry: runRemoteCopy,
            cancel: () => invokeCancelRemoteCopy(operationId),
          });
          await runRemoteCopy();
        }
      });
    } catch (err) {
      logger.warn('Paste failed', err);
      error(getToastErrorMessage(err));
    }
  }, [addOperation, connection.id, connection.remoteClipboard, copyRemotePath, isLocal, localClipboard, markOperationCancelled, markOperationCompleted, markOperationFailed, markOperationRunning, path, runAfterPathsIdle, reloadAfterTransfer, remoteConnection, remoteConnectionKey, t, error]);

  const onCopyName = useCallback(
    async (entry?: FileEntry) => {
      const target = entry ?? selectedEntries[0];
      if (!target) return false;
      try {
        await writeClipboardText(target.name);
        return true;
      } catch (err) {
        logger.warn('Failed to copy name', err);
        error(t('sftp.feedback.copyNameFailed'));
        return false;
      }
    },
    [selectedEntries, error, t],
  );

  const onCopyPath = useCallback(
    async (entry?: FileEntry) => {
      const target = entry ?? selectedEntries[0];
      if (!target) return false;
      try {
        await writeClipboardText(target.path);
        return true;
      } catch (err) {
        logger.warn('Failed to copy path', err);
        error(t('sftp.feedback.copyPathFailed'));
        return false;
      }
    },
    [selectedEntries, error, t],
  );

  const onCopyContainingDirectory = useCallback(
    async (entry?: FileEntry) => {
      const target = entry ?? selectedEntries[0];
      if (!target) return false;
      const dir = target.kind === 'directory' ? target.path : parentDirectoryPath(target.path, isLocal);
      try {
        await writeClipboardText(dir);
        return true;
      } catch (err) {
        logger.warn('Failed to copy directory path', err);
        error(t('sftp.feedback.copyDirectoryFailed'));
        return false;
      }
    },
    [selectedEntries, error, isLocal, t],
  );

  const onCopyCurrentDirectoryPath = useCallback(async () => {
    if (!path) return false;
    try {
      await writeClipboardText(path);
      return true;
    } catch (err) {
      logger.warn('Failed to copy current directory path', err);
      error(t('sftp.feedback.copyCurrentDirectoryFailed'));
      return false;
    }
  }, [path, error, t]);

  const onNewFile = useCallback(() => {
    setCreateMode('file');
  }, []);

  const onNewFolder = useCallback(() => {
    setCreateMode('folder');
  }, []);

  const handleCreate = useCallback(
    async (name: string, kind: 'file' | 'directory') => {
      try {
        if (isLocal) {
          await createLocalEntry(path, name, kind);
        } else {
          await createRemoteEntry(path, name, kind);
        }
        clearSelection();
      } catch (err) {
        logger.warn(`Failed to create ${kind}: ${name}`, err);
        error(getToastErrorMessage(err));
      } finally {
        setCreateMode(null);
      }
    },
    [clearSelection, createLocalEntry, createRemoteEntry, isLocal, path, error],
  );

  const onRename = useCallback(
    (entry?: FileEntry) => {
      const target = entry ?? selectedEntries[0];
      if (!target) return;
      setRenameTarget(target);
    },
    [selectedEntries],
  );

  const handleRename = useCallback(
    async (newName: string) => {
      if (!renameTarget) return;
      try {
        if (isLocal) {
          await invokeRenameLocalPath(renameTarget.path, newName);
          await reloadAfterTransfer();
        } else {
          await runAfterPathsIdle(
            [{ connectionId: remoteConnectionKey, paths: [renameTarget.path] }],
            () => renameRemotePath(renameTarget.path, newName),
          );
        }
        clearSelection();
      } catch (err) {
        logger.warn(`Failed to rename: ${renameTarget.path}`, err);
        error(getToastErrorMessage(err));
      } finally {
        setRenameTarget(undefined);
      }
    },
    [clearSelection, isLocal, runAfterPathsIdle, remoteConnectionKey, renameRemotePath, renameTarget, reloadAfterTransfer, error],
  );

  const onDelete = useCallback(
    async (entriesToDelete?: FileEntry[]) => {
      const targets = entriesToDelete?.length ? entriesToDelete : selectedEntries;
      if (!targets.length) return;
      if (isLocal) {
        try {
          await invokeTrashLocalPaths(targets.map((entry) => entry.path));
          await reloadAfterTransfer();
          clearSelection();
        } catch (err) {
          logger.warn('Failed to trash local paths', err);
          error(getToastErrorMessage(err));
        }
        return;
      }
      try {
        const targetPaths = targets.map((entry) => entry.path);
        await runAfterPathsIdle(
          [{ connectionId: remoteConnectionKey, paths: targetPaths }],
          () => deleteRemotePaths(targetPaths),
        );
        clearSelection();
      } catch (err) {
        logger.warn('Failed to delete remote paths', err);
        error(getToastErrorMessage(err));
      }
    },
    [clearSelection, deleteRemotePaths, isLocal, reloadAfterTransfer, runAfterPathsIdle, remoteConnectionKey, selectedEntries, error],
  );

  const onUploadFiles = useCallback(async () => {
    if (isLocal) return;
    try {
      const files = await invokePickLocalFiles();
      if (!files.length) return;
      if (onEnqueueLocalUpload) {
        onEnqueueLocalUpload(files, path);
        return;
      }
      const defaultPolicy = useAppStore.getState().sftpConflictPolicy;
      const policies: UploadConflictPolicy[] = files.map(() =>
        defaultPolicy === 'ask' ? 'fail' : defaultPolicy,
      );
      const targetPaths = files.map((file) => remoteDestinationPath(path, file));
      await runAfterPathsIdle(
        [{ connectionId: remoteConnectionKey, paths: targetPaths }],
        () => uploadLocalPaths(files, path, undefined, policies),
      );
      await reloadAfterTransfer();
    } catch (err) {
      logger.warn('Failed to upload files', err);
      error(getToastErrorMessage(err));
    }
  }, [isLocal, onEnqueueLocalUpload, path, reloadAfterTransfer, remoteConnectionKey, runAfterPathsIdle, uploadLocalPaths, error]);

  const onUploadFolders = useCallback(async () => {
    if (isLocal) return;
    try {
      const folders = await invokePickLocalFolder();
      if (!folders.length) return;
      if (onEnqueueLocalUpload) {
        onEnqueueLocalUpload(folders, path);
        return;
      }
      const defaultPolicy = useAppStore.getState().sftpConflictPolicy;
      const policies: UploadConflictPolicy[] = folders.map(() =>
        defaultPolicy === 'ask' ? 'fail' : defaultPolicy,
      );
      const targetPaths = folders.map((folder) => remoteDestinationPath(path, folder));
      await runAfterPathsIdle(
        [{ connectionId: remoteConnectionKey, paths: targetPaths }],
        () => uploadLocalPaths(folders, path, undefined, policies),
      );
      await reloadAfterTransfer();
    } catch (err) {
      logger.warn('Failed to upload folders', err);
      error(getToastErrorMessage(err));
    }
  }, [isLocal, onEnqueueLocalUpload, path, reloadAfterTransfer, remoteConnectionKey, runAfterPathsIdle, uploadLocalPaths, error]);

  const uploadWithPolicies = useCallback(
    async (localPaths: string[], destinationDirectory: string, policies: UploadConflictPolicy[], operationId?: string) => {
      if (isLocal) return;
      try {
        // A queued batch passes its pending row's id so the real operation
        // replaces that row in place; undefined lets uploadLocalPaths mint one.
        const targetPaths = localPaths.map((localPath) =>
          remoteDestinationPath(destinationDirectory, localPath),
        );
        await runAfterPathsIdle(
          [{ connectionId: remoteConnectionKey, paths: targetPaths }],
          () => uploadLocalPaths(localPaths, destinationDirectory, operationId, policies),
          operationId,
        );
      } catch (err) {
        logger.warn('Upload with conflict policies failed', err);
        error(getToastErrorMessage(err));
      }
    },
    [isLocal, remoteConnectionKey, runAfterPathsIdle, uploadLocalPaths, error],
  );

  const copyWithPolicies = useCallback(
    async (sourcePaths: string[], destinationDirectory: string, policies: UploadConflictPolicy[], operationId?: string) => {
      if (!isLocal) return;
      const resolvedOperationId = operationId ?? `${connection.id}-copy-${crypto.randomUUID()}`;
      const runCopy = async () => {
        markOperationRunning(resolvedOperationId);
        try {
          await invokeCopyLocalPaths({
            sourcePaths,
            destinationDirectory,
            conflictPolicies: policies,
            operationId: resolvedOperationId,
          });
          removeOperation(resolvedOperationId);
        } catch (err) {
          markOperationFailed(
            resolvedOperationId,
            getLocalizedErrorMessage(err),
          );
          throw err;
        }
      };
      addOperation({
        operationId: resolvedOperationId,
        kind: 'upload',
        route: { source: { path: sourcePaths.join('\n') }, destination: { path: destinationDirectory } },
        ownerId: connection.id,
        currentPath: sourcePaths[0],
        totalBytes: 0,
        processedBytes: 0,
        totalSteps: sourcePaths.length,
        completedSteps: 0,
        status: 'running',
        retry: runCopy,
        cancel: undefined,
      });
      try {
        await runCopy();
      } catch (err) {
        logger.warn('Copy with conflict policies failed', err);
        error(getToastErrorMessage(err));
      }
    },
    [addOperation, connection.id, error, isLocal, markOperationFailed, markOperationRunning, removeOperation],
  );

  const onEditPermissions = useCallback(
    (entry?: FileEntry) => {
      if (isLocal) return;
      const target = entry ?? selectedEntries[0];
      if (!target) return;
      setPermissionsTarget(target as RemoteFileEntry);
    },
    [isLocal, selectedEntries],
  );

  const handlePermissions = useCallback(
    async (permissions: number) => {
      if (isLocal || !permissionsTarget) return;
      try {
        await updateRemotePermissions(permissionsTarget.path, permissions);
        clearSelection();
      } catch (err) {
        logger.warn(`Failed to update permissions: ${permissionsTarget.path}`, err);
        error(getToastErrorMessage(err));
      } finally {
        setPermissionsTarget(undefined);
      }
    },
    [clearSelection, isLocal, permissionsTarget, updateRemotePermissions, error],
  );

  const onProperties = useCallback(
    (entry?: FileEntry) => {
      const target = entry ?? selectedEntries[0];
      if (!target) return;
      if (!isLocal && 'ownerUid' in target) {
        const owners = connection.resolvedOwners?.[side];
        if (owners) {
          setPropertiesTarget({
            ...target,
            ownerName: target.ownerName ?? (target.ownerUid !== undefined ? owners.ownerNames[target.ownerUid] : undefined),
            groupName: target.groupName ?? (target.groupGid !== undefined ? owners.groupNames[target.groupGid] : undefined),
          });
          return;
        }
      }
      setPropertiesTarget(target);
    },
    [connection.resolvedOwners, isLocal, selectedEntries, side],
  );

  const onRevealInFileManager = useCallback(
    async (targetPath?: string) => {
      if (!isLocal) return;
      const resolved = targetPath ?? selectedEntries[0]?.path ?? path;
      if (!resolved) return;
      try {
        await invokeRevealPath(resolved);
      } catch (err) {
        logger.warn(`Failed to reveal local path: ${resolved}`, err);
        error(getToastErrorMessage(err));
      }
    },
    [error, isLocal, path, selectedEntries],
  );

  const onToggleBookmark = useCallback(
    (bookmarkPath?: string) => {
      const targetPath = bookmarkPath ?? path;
      if (!targetPath) return;
      if (isLocal) {
        if (localBookmarks.includes(targetPath)) {
          removeLocalBookmark(targetPath);
        } else {
          addLocalBookmark(targetPath);
        }
        return;
      }
      if (remoteBookmarks.includes(targetPath)) {
        removeRemoteBookmark(connection.id, side, targetPath);
      } else {
        addRemoteBookmark(connection.id, side, targetPath);
      }
    },
    [
      addLocalBookmark,
      addRemoteBookmark,
      connection.id,
      isLocal,
      localBookmarks,
      path,
      remoteBookmarks,
      removeLocalBookmark,
      removeRemoteBookmark,
      side,
    ],
  );

  const onRefresh = useCallback(async () => {
    try {
      await reload();
    } catch (err) {
      logger.warn('Failed to refresh directory', err);
      error(getToastErrorMessage(err));
    }
  }, [reload, error]);

  const onToggleBatchMode = useCallback(() => {
    const nextBatchMode = !pane.batchMode;
    setPaneState(connection.id, side, {
      batchMode: nextBatchMode,
      selectedPaths: nextBatchMode ? pane.selectedPaths : [],
    });
  }, [connection.id, pane.batchMode, pane.selectedPaths, setPaneState, side]);

  const previewEditActions = useMemo<SftpPreviewEditActions>(() => ({
    isRemote: !isLocal,
    maxEditBytes: isLocal ? 10 * 1024 * 1024 : 5 * 1024 * 1024,
    readForEdit: (targetPath) => (
      isLocal ? invokeReadLocalFileForEdit(targetPath) : readRemoteFileForEdit(targetPath)
    ),
    saveFile: (params) => (
      isLocal ? invokeWriteLocalFile(params) : writeRemoteFile(params)
    ),
    onSaved: (targetPath, savedContent, response) => {
      setPreviewContent((current) => {
        if (!current || current.path !== targetPath) return current;
        const updated: ReadRemoteFileResponse = {
          ...current,
          content: savedContent,
          size: response.size,
          truncated: false,
        };
        cachePreviewContent(
          { path: targetPath, name: current.name, kind: 'file', size: response.size },
          updated,
        );
        return updated;
      });
    },
  }), [cachePreviewContent, isLocal, readRemoteFileForEdit, writeRemoteFile]);

  return {
    createMode,
    renameTarget,
    permissionsTarget,
    propertiesTarget,
    previewTarget,
    previewContent,
    previewError,
    previewFileActions,
    previewEditActions,
    previewNavigation,
    onRetryPreview,
    onVisibleFilesChange,
    pendingDangerousOpen,
    confirmDangerousOpen,
    cancelDangerousOpen,
    hasLocalClipboard: localClipboard.length > 0,
    onOpen,
    onOpenWithDefaultEditor,
    onRevealInFileManager,
    onPreview,
    onDownload,
    onBatchDownload,
    uploadWithPolicies,
    copyWithPolicies,
    onCopy,
    onPaste,
    onRename,
    onDelete,
    onCopyName,
    onCopyPath,
    onCopyContainingDirectory,
    onNewFile,
    onNewFolder,
    onUploadFiles,
    onUploadFolders,
    onEditPermissions,
    onProperties,
    onToggleBookmark,
    onRefresh,
    onToggleBatchMode,
    setCreateMode,
    setRenameTarget,
    setPermissionsTarget,
    setPropertiesTarget,
    closePreview,
    handleCreate,
    handleRename,
    handlePermissions,
    // Exposed for blank menu use
    onCopyCurrentDirectoryPath,
  };
}
