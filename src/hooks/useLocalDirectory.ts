import { useCallback } from 'react';
import {
  invokeCreateLocalEntry,
  invokeListLocalDirectory,
  invokeOpenPath,
  invokePreviewLocalFile,
  invokeSupersedeRemoteDirectoryRequest,
} from '@/lib/ipc/tauri';
import { getLocalizedErrorMessage } from '@/lib/error';
import { createLogger } from '@/lib/logger';
import {
  getSftpPaneSource,
  useSftpStore,
  type SftpConnection,
  type SftpSide,
} from '@/stores/sftpStore';
import { isTransferTargetCurrent } from '@/lib/sftp/transfer-target';
import {
  getBackendDirectoryListRequestKey,
  isLatestDirectoryListRequest,
  nextDirectoryListRequestId,
} from '@/hooks/utils';
import type { ReadRemoteFileResponse } from '@/types';

const logger = createLogger('sftp');

export interface DirectoryLoadOptions {
  preserveCurrentOnError?: boolean;
  /** Skip background revalidation when a cached listing is fresher than this window. */
  skipRevalidateWithinMs?: number;
}

export type DirectoryLoadResult =
  | { status: 'loaded'; path: string }
  | { status: 'preserved-error'; error: unknown }
  | { status: 'error'; error: unknown }
  | { status: 'ignored' };

export function useLocalDirectory(connection: SftpConnection, side: SftpSide = 'local'): {
  loadLocalDirectory: (
    path?: string,
    canApply?: () => boolean,
    options?: DirectoryLoadOptions,
  ) => Promise<DirectoryLoadResult>;
  createLocalEntry: (directory: string, name: string, kind: 'file' | 'directory') => Promise<void>;
  openLocalPath: (path: string) => Promise<void>;
  previewLocalFile: (path: string) => Promise<ReadRemoteFileResponse>;
} {
  const setPath = useSftpStore((state) => state.setPath);
  const setEntries = useSftpStore((state) => state.setEntries);
  const setLoading = useSftpStore((state) => state.setLoading);
  const setError = useSftpStore((state) => state.setError);

  const loadLocalDirectory = useCallback(
    async (
      path?: string,
      canApply: () => boolean = () => true,
      options?: DirectoryLoadOptions,
    ): Promise<DirectoryLoadResult> => {
      const isCurrentLocalPane = (): boolean => {
        const current = useSftpStore.getState().connections.find(({ id }) => id === connection.id);
        return (
          current !== undefined
          && getSftpPaneSource(current, side) === 'local'
          && current.connectionAttemptIds?.[side] === undefined
        );
      };
      if (!canApply() || !isCurrentLocalPane()) return { status: 'ignored' };
      const preserveCurrentOnError = options?.preserveCurrentOnError === true;
      const requestKey = `${connection.id}:${side}`;
      const requestId = nextDirectoryListRequestId(requestKey);
      const isLatest = () => isLatestDirectoryListRequest(requestKey, requestId)
        && isCurrentLocalPane()
        && canApply();
      setLoading(connection.id, side, true);
      if (!preserveCurrentOnError) {
        setError(connection.id, side);
      }
      try {
        // Local and remote loads share a generation. Advance the Rust-side
        // watermark first so switching this pane to local cancels an older
        // remote readdir/health-check/owner lookup before local I/O begins.
        await invokeSupersedeRemoteDirectoryRequest(
          getBackendDirectoryListRequestKey(requestKey),
          requestId,
        ).catch(() => undefined);
        if (!isLatest()) return { status: 'ignored' };
        const listing = await invokeListLocalDirectory(path ?? '');
        if (!isLatest()) return { status: 'ignored' };
        setError(connection.id, side);
        setPath(connection.id, side, listing.path);
        setEntries(connection.id, side, listing.entries);
        return { status: 'loaded', path: listing.path };
      } catch (error) {
        if (!isLatest()) return { status: 'ignored' };
        if (preserveCurrentOnError) {
          logger.warn(`Failed to list local directory${path ? `: ${path}` : ''}`, error);
          return { status: 'preserved-error', error };
        }
        setError(
          connection.id,
          side,
          getLocalizedErrorMessage(error),
        );
        return { status: 'error', error };
      } finally {
        if (isLatestDirectoryListRequest(requestKey, requestId) && isCurrentLocalPane()) {
          setLoading(connection.id, side, false);
        }
      }
    },
    [connection.id, setPath, setEntries, setLoading, setError, side],
  );

  const createLocalEntry = useCallback(
    async (directory: string, name: string, kind: 'file' | 'directory') => {
      await invokeCreateLocalEntry(directory, name, kind);
      await loadLocalDirectory(directory, () => isTransferTargetCurrent(
        connection,
        useSftpStore.getState().connections.find((item) => item.id === connection.id),
        side,
        directory,
      ));
    },
    [connection, loadLocalDirectory, side],
  );

  const openLocalPath = useCallback(async (path: string) => {
    await invokeOpenPath(path);
  }, []);

  const previewLocalFile = useCallback(async (path: string) => {
    return invokePreviewLocalFile(path);
  }, []);

  return { loadLocalDirectory, createLocalEntry, openLocalPath, previewLocalFile };
}
