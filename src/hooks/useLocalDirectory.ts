import { useCallback } from 'react';
import {
  invokeCreateLocalEntry,
  invokeListLocalDirectory,
  invokeOpenPath,
  invokePreviewLocalFile,
  invokeSupersedeRemoteDirectoryRequest,
} from '@/lib/ipc/tauri';
import { getLocalizedErrorMessage } from '@/lib/error';
import { useSftpStore, type SftpConnection, type SftpSide } from '@/stores/sftpStore';
import {
  getBackendDirectoryListRequestKey,
  isLatestDirectoryListRequest,
  nextDirectoryListRequestId,
} from '@/hooks/utils';
import type { ReadRemoteFileResponse } from '@/types';

export function useLocalDirectory(connection: SftpConnection, side: SftpSide = 'local'): {
  loadLocalDirectory: (path?: string, canApply?: () => boolean) => Promise<void>;
  createLocalEntry: (directory: string, name: string, kind: 'file' | 'directory') => Promise<void>;
  openLocalPath: (path: string) => Promise<void>;
  previewLocalFile: (path: string) => Promise<ReadRemoteFileResponse>;
} {
  const setPath = useSftpStore((state) => state.setPath);
  const setEntries = useSftpStore((state) => state.setEntries);
  const setLoading = useSftpStore((state) => state.setLoading);
  const setError = useSftpStore((state) => state.setError);

  const loadLocalDirectory = useCallback(
    async (path?: string, canApply: () => boolean = () => true) => {
      if (!canApply()) return;
      const requestKey = `${connection.id}:${side}`;
      const requestId = nextDirectoryListRequestId(requestKey);
      const isLatest = () => isLatestDirectoryListRequest(requestKey, requestId) && canApply();
      setLoading(connection.id, side, true);
      setError(connection.id, side);
      try {
        // Local and remote loads share a generation. Advance the Rust-side
        // watermark first so switching this pane to local cancels an older
        // remote readdir/health-check/owner lookup before local I/O begins.
        await invokeSupersedeRemoteDirectoryRequest(
          getBackendDirectoryListRequestKey(requestKey),
          requestId,
        ).catch(() => undefined);
        if (!isLatest()) return;
        const listing = await invokeListLocalDirectory(path ?? '');
        if (!isLatest()) return;
        setPath(connection.id, side, listing.path);
        setEntries(connection.id, side, listing.entries);
      } catch (error) {
        if (!isLatest()) return;
        setError(
          connection.id,
          side,
          getLocalizedErrorMessage(error),
        );
      } finally {
        if (isLatest()) {
          setLoading(connection.id, side, false);
        }
      }
    },
    [connection.id, setPath, setEntries, setLoading, setError, side],
  );

  const createLocalEntry = useCallback(
    async (directory: string, name: string, kind: 'file' | 'directory') => {
      await invokeCreateLocalEntry(directory, name, kind);
      await loadLocalDirectory(directory);
    },
    [loadLocalDirectory],
  );

  const openLocalPath = useCallback(async (path: string) => {
    await invokeOpenPath(path);
  }, []);

  const previewLocalFile = useCallback(async (path: string) => {
    return invokePreviewLocalFile(path);
  }, []);

  return { loadLocalDirectory, createLocalEntry, openLocalPath, previewLocalFile };
}
