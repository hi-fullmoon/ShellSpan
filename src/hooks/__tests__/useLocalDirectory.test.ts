import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useLocalDirectory, type DirectoryLoadResult } from '@/hooks/useLocalDirectory';
import { useSftpStore, type SftpConnection } from '@/stores/sftpStore';

const tauri = vi.hoisted(() => ({
  invokeListLocalDirectory: vi.fn().mockResolvedValue({
    path: '/local',
    entries: [],
  }),
  invokeOpenPath: vi.fn().mockResolvedValue(undefined),
  invokePreviewLocalFile: vi.fn().mockResolvedValue({
    path: '/local/draft.txt',
    name: 'draft.txt',
    content: 'hello',
    size: 5,
    isText: true,
    contentEncoding: 'utf8',
    truncated: false,
  }),
  invokeSupersedeRemoteDirectoryRequest: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/ipc/tauri', () => tauri);

vi.mock('@/lib/error', () => ({
  getLocalizedErrorMessage: vi.fn().mockImplementation((error: unknown) => {
    if (error instanceof Error) return error.message;
    return String(error);
  }),
}));

const file = {
  path: '/local/draft.txt',
  name: 'draft.txt',
  kind: 'file' as const,
  size: 12,
};

function createConnection(): SftpConnection {
  return {
    id: 'connection-1',
    title: 'Test',
    connection: {
      host: 'example.com',
      port: 22,
      username: 'tester',
      authMethod: 'password',
    },
    localPath: '',
    remotePath: '/remote',
    localEntries: [],
    remoteEntries: [],
    localLoading: false,
    remoteLoading: false,
    localPane: {
      pathInput: '',
      filterQuery: '',
      selectedPaths: [],
      batchMode: false,
    },
    remotePane: {
      pathInput: '',
      filterQuery: '',
      selectedPaths: [],
      batchMode: false,
    },
    remoteBookmarks: { local: [], remote: [] },
    splitRatio: 0.5,
  };
}

describe('useLocalDirectory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const connection = createConnection();
    useSftpStore.setState({
      connections: [connection],
      activeConnectionId: connection.id,
    });
  });

  it('ignores a stale listing that resolves after a newer one', async () => {
    let resolveStale!: (listing: { path: string; entries: unknown[] }) => void;
    tauri.invokeListLocalDirectory
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveStale = resolve; }),
      )
      .mockResolvedValueOnce({ path: '/new', entries: [file] });

    const connection = useSftpStore.getState().connections[0]!;
    const { result } = renderHook(() => useLocalDirectory(connection));

    let staleLoad!: Promise<DirectoryLoadResult>;
    act(() => {
      staleLoad = result.current.loadLocalDirectory('/old');
    });
    await vi.waitFor(() => {
      expect(tauri.invokeListLocalDirectory).toHaveBeenCalledTimes(1);
    });
    await act(() => result.current.loadLocalDirectory('/new'));
    await act(async () => {
      resolveStale({ path: '/old', entries: [] });
      await staleLoad;
    });

    const state = useSftpStore.getState().connections[0]!;
    expect(state.localPath).toBe('/new');
    expect(state.localEntries).toEqual([file]);
    expect(state.localLoading).toBe(false);
    expect(tauri.invokeSupersedeRemoteDirectoryRequest).toHaveBeenCalledTimes(2);
    const [firstKey, firstId] = tauri.invokeSupersedeRemoteDirectoryRequest.mock.calls[0]!;
    const [secondKey, secondId] = tauri.invokeSupersedeRemoteDirectoryRequest.mock.calls[1]!;
    expect(firstKey).toContain(`:${connection.id}:local`);
    expect(secondKey).toBe(firstKey);
    expect(secondId).toBe(firstId + 1);
  });

  it('surfaces listing failures through the pane error state', async () => {
    tauri.invokeListLocalDirectory.mockRejectedValueOnce(
      new Error('permission denied'),
    );

    const connection = useSftpStore.getState().connections[0]!;
    const { result } = renderHook(() => useLocalDirectory(connection));

    const outcome = await act(() => result.current.loadLocalDirectory('/root'));

    const state = useSftpStore.getState().connections[0]!;
    expect(outcome.status).toBe('error');
    expect(state.localError).toBe('permission denied');
    expect(state.localLoading).toBe(false);
  });

  it('preserves the existing directory listing when preserveCurrentOnError is enabled', async () => {
    const connection = createConnection();
    connection.localPath = '/Users/zhengbiwen';
    connection.localEntries = [file];
    useSftpStore.setState({
      connections: [connection],
      activeConnectionId: connection.id,
    });
    tauri.invokeListLocalDirectory.mockRejectedValueOnce(
      new Error('failed to resolve path: No such file or directory (os error 2)'),
    );

    const { result } = renderHook(() => useLocalDirectory(connection));
    const outcome = await act(() =>
      result.current.loadLocalDirectory('/Users/zhengbiwen1', undefined, {
        preserveCurrentOnError: true,
      }),
    );

    const state = useSftpStore.getState().connections[0]!;
    expect(outcome.status).toBe('preserved-error');
    expect(state.localPath).toBe('/Users/zhengbiwen');
    expect(state.localEntries).toEqual([file]);
    expect(state.localError).toBeUndefined();
    expect(state.localLoading).toBe(false);
  });

  it('ignores local directory results after the pane switches to a remote source', async () => {
    let resolveLocal!: (listing: { path: string; entries: unknown[] }) => void;
    tauri.invokeListLocalDirectory.mockImplementationOnce(
      () => new Promise((resolve) => { resolveLocal = resolve; }),
    );

    const connection = createConnection();
    connection.leftSource = 'local';
    connection.localPath = '/Users/a';
    useSftpStore.setState({
      connections: [connection],
      activeConnectionId: connection.id,
    });

    const { result } = renderHook(() => useLocalDirectory(connection, 'local'));
    let pendingLoad!: Promise<DirectoryLoadResult>;
    act(() => {
      pendingLoad = result.current.loadLocalDirectory('/Users/a');
    });
    await vi.waitFor(() => {
      expect(tauri.invokeListLocalDirectory).toHaveBeenCalledTimes(1);
    });

    // Pane finishes switching to a remote server while local listing is in flight.
    useSftpStore.setState((state) => ({
      connections: state.connections.map((item) =>
        item.id === connection.id
          ? {
              ...item,
              leftSource: 'remote' as const,
              localPath: '/srv/remote',
              localEntries: [],
              connectionAttemptIds: undefined,
            }
          : item,
      ),
    }));

    let outcome!: DirectoryLoadResult;
    await act(async () => {
      resolveLocal({ path: '/Users/a', entries: [file] });
      outcome = await pendingLoad;
    });

    expect(outcome.status).toBe('ignored');
    expect(useSftpStore.getState().connections[0]?.localPath).toBe('/srv/remote');
    expect(useSftpStore.getState().connections[0]?.localEntries).toEqual([]);
  });

  it('ignores a late local listing if the connection is removed while loading', async () => {
    let resolveListing!: (listing: { path: string; entries: unknown[] }) => void;
    tauri.invokeListLocalDirectory.mockImplementationOnce(
      () => new Promise((resolve) => { resolveListing = resolve; }),
    );

    const connection = useSftpStore.getState().connections[0]!;
    const { result } = renderHook(() => useLocalDirectory(connection));

    let loadPromise!: Promise<DirectoryLoadResult>;
    act(() => {
      loadPromise = result.current.loadLocalDirectory('/slow');
    });
    await vi.waitFor(() => {
      expect(tauri.invokeListLocalDirectory).toHaveBeenCalledTimes(1);
    });

    act(() => {
      useSftpStore.setState({ connections: [], activeConnectionId: undefined });
    });

    const outcome = await act(async () => {
      resolveListing({ path: '/slow', entries: [file] });
      return loadPromise;
    });
    expect(outcome.status).toBe('ignored');
  });

  it('still loads locally if the best-effort remote supersede notification fails', async () => {
    tauri.invokeSupersedeRemoteDirectoryRequest.mockRejectedValueOnce(
      new Error('registry unavailable'),
    );
    tauri.invokeListLocalDirectory.mockResolvedValueOnce({ path: '/local/new', entries: [file] });

    const connection = useSftpStore.getState().connections[0]!;
    const { result } = renderHook(() => useLocalDirectory(connection));

    await act(() => result.current.loadLocalDirectory('/local/new'));

    const state = useSftpStore.getState().connections[0]!;
    expect(state.localPath).toBe('/local/new');
    expect(state.localEntries).toEqual([file]);
    expect(state.localError).toBeUndefined();
  });

  it('loads local preview content through the Tauri command', async () => {
    const connection = useSftpStore.getState().connections[0]!;
    const { result } = renderHook(() => useLocalDirectory(connection));

    const preview = await result.current.previewLocalFile('/local/draft.txt');

    expect(tauri.invokePreviewLocalFile).toHaveBeenCalledWith('/local/draft.txt');
    expect(preview.content).toBe('hello');
  });

  it('clears localLoading in finally even when canApply turns false mid-flight', async () => {
    let resolveListing!: (listing: { path: string; entries: unknown[] }) => void;
    tauri.invokeListLocalDirectory.mockImplementationOnce(
      () => new Promise((resolve) => { resolveListing = resolve; }),
    );

    const connection = useSftpStore.getState().connections[0]!;
    const { result } = renderHook(() => useLocalDirectory(connection));
    let mounted = true;

    let loadPromise!: Promise<DirectoryLoadResult>;
    act(() => {
      loadPromise = result.current.loadLocalDirectory('/slow', () => mounted);
    });
    expect(useSftpStore.getState().connections[0]!.localLoading).toBe(true);
    await vi.waitFor(() => {
      expect(tauri.invokeListLocalDirectory).toHaveBeenCalledTimes(1);
    });

    mounted = false;
    const outcome = await act(async () => {
      resolveListing({ path: '/slow', entries: [file] });
      return loadPromise;
    });

    const state = useSftpStore.getState().connections[0]!;
    expect(outcome.status).toBe('ignored');
    expect(state.localPath).toBe('');
    expect(state.localLoading).toBe(false);
  });
});
