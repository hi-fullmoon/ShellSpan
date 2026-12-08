import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useSftpPaneActions } from '@/hooks/useSftpPaneActions';
import { useSftpStore, type SftpConnection } from '@/stores/sftpStore';
import { invokeCopyRemoteToRemote, invokePasteLocalPaths, invokePickLocalFiles, invokePickLocalFolder, invokeRenameLocalPath, invokeRevealPath, invokeTrashLocalPaths } from '@/lib/ipc/tauri';
import { useTransferStore } from '@/stores/transferStore';
import type { ReadRemoteFileResponse } from '@/types';

const connectionMocks = vi.hoisted(() => ({
  deleteRemotePaths: vi.fn().mockResolvedValue(undefined),
  renameRemotePath: vi.fn().mockResolvedValue(undefined),
  uploadLocalPaths: vi.fn().mockResolvedValue(undefined),
  downloadRemotePaths: vi.fn().mockResolvedValue(undefined),
  openRemoteFile: vi.fn().mockResolvedValue(undefined),
  previewRemoteFile: vi.fn(),
  cancelRemoteFileOpen: vi.fn(),
  cancelRemoteFilePreview: vi.fn(),
}));

const localDirectoryMocks = vi.hoisted(() => ({
  createLocalEntry: vi.fn().mockResolvedValue(undefined),
  openLocalPath: vi.fn().mockResolvedValue(undefined),
  previewLocalFile: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@/hooks/useSftpConnection', () => ({
  useSftpConnection: () => ({
    loadRemoteDirectory: vi.fn().mockResolvedValue(undefined),
    createRemoteEntry: vi.fn().mockResolvedValue(undefined),
    renameRemotePath: connectionMocks.renameRemotePath,
    copyRemotePath: vi.fn().mockResolvedValue(undefined),
    deleteRemotePaths: connectionMocks.deleteRemotePaths,
    updateRemotePermissions: vi.fn().mockResolvedValue(undefined),
    uploadLocalPaths: connectionMocks.uploadLocalPaths,
    downloadRemotePaths: connectionMocks.downloadRemotePaths,
    openRemoteFile: connectionMocks.openRemoteFile,
    previewRemoteFile: connectionMocks.previewRemoteFile,
    cancelRemoteFileOpen: connectionMocks.cancelRemoteFileOpen,
    cancelRemoteFilePreview: connectionMocks.cancelRemoteFilePreview,
  }),
}));

vi.mock('@/hooks/useLocalDirectory', () => ({
  useLocalDirectory: () => ({
    loadLocalDirectory: vi.fn().mockResolvedValue(undefined),
    createLocalEntry: localDirectoryMocks.createLocalEntry,
    openLocalPath: localDirectoryMocks.openLocalPath,
    previewLocalFile: localDirectoryMocks.previewLocalFile,
  }),
}));

vi.mock('@/hooks/useToast', () => ({
  useToast: () => toastMocks,
}));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en-US' }),
}));

vi.mock('@/hooks/useTransferListeners', () => ({
  useTransferListeners: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', () => ({
  invokeCancelRemoteCopy: vi.fn().mockResolvedValue(undefined),
  invokeCopyLocalPaths: vi.fn().mockResolvedValue(undefined),
  invokeCopyRemoteToRemote: vi.fn().mockResolvedValue({ items: [] }),
  invokeDisconnectSftp: vi.fn().mockResolvedValue(undefined),
  invokePickLocalFiles: vi.fn().mockResolvedValue([]),
  invokePickLocalFolder: vi.fn().mockResolvedValue([]),
  invokeRenameLocalPath: vi.fn().mockResolvedValue(undefined),
  invokeRevealPath: vi.fn().mockResolvedValue(undefined),
  invokeAddSftpBookmark: vi.fn().mockResolvedValue(undefined),
  invokeRemoveSftpBookmark: vi.fn().mockResolvedValue(undefined),
  invokeTrashLocalPaths: vi.fn().mockResolvedValue(undefined),
  invokePasteLocalPaths: vi.fn().mockResolvedValue([]),
}));

const initialState = useSftpStore.getState();

function addConnection(): SftpConnection {
  useSftpStore.getState().addConnection(
    {
      sessionId: 'c1',
      title: 'Test',
      host: 'h',
      port: 22,
      username: 'u',
    },
    {
      host: 'h',
      port: 22,
      username: 'u',
      authMethod: 'password' as const,
    },
  );
  const connection = useSftpStore.getState().connections[0]!;
  useSftpStore.getState().setPath(connection.id, 'remote', '/home');
  useSftpStore.getState().setPath(connection.id, 'local', '/local');
  return useSftpStore.getState().connections[0]!;
}

function responseFor(path: string): ReadRemoteFileResponse {
  return {
    path,
    name: path.split('/').pop() ?? path,
    content: path,
    size: path.length,
    isText: true,
    contentEncoding: 'utf8',
    truncated: false,
  };
}

describe('useSftpPaneActions', () => {
  it.each([
    ['onCopyName', 'test.txt'],
    ['onCopyPath', '/home/test.txt'],
    ['onCopyContainingDirectory', '/home'],
    ['onCopyCurrentDirectoryPath', '/home'],
  ] as const)('copies through %s without a success toast', async (action, expected) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const connection = addConnection();
    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));
    let succeeded = false;
    await act(async () => {
      succeeded = await result.current[action]({ path: '/home/test.txt', name: 'test.txt', kind: 'file' });
    });
    expect(succeeded).toBe(true);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(expected);
    expect(toastMocks.success).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invokePickLocalFiles).mockResolvedValue([]);
    vi.mocked(invokePickLocalFolder).mockResolvedValue([]);
    connectionMocks.downloadRemotePaths.mockResolvedValue(undefined);
    connectionMocks.deleteRemotePaths.mockResolvedValue(undefined);
    connectionMocks.renameRemotePath.mockResolvedValue(undefined);
    connectionMocks.uploadLocalPaths.mockResolvedValue(undefined);
    connectionMocks.openRemoteFile.mockResolvedValue(undefined);
    connectionMocks.previewRemoteFile.mockResolvedValue({
      path: '/home/test.txt',
      name: 'test.txt',
      content: 'hello',
      size: 5,
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
    });
    localDirectoryMocks.openLocalPath.mockResolvedValue(undefined);
    localDirectoryMocks.previewLocalFile.mockResolvedValue({
      path: '/local/test.txt',
      name: 'test.txt',
      content: 'local hello',
      size: 11,
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
    });
    useSftpStore.setState(initialState, true);
    useTransferStore.setState({ operations: [] });
  });

  it('returns expected action handlers and state', () => {
    const connection = addConnection();
    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));

    expect(result.current.createMode).toBeNull();
    expect(typeof result.current.onOpen).toBe('function');
    expect(typeof result.current.onNewFile).toBe('function');
    expect(typeof result.current.onToggleBatchMode).toBe('function');
  });

  it('does not rerender when transfer progress changes', () => {
    const connection = addConnection();
    useTransferStore.getState().addOperation({
      operationId: 'background-upload',
      kind: 'upload',
      currentPath: '/local/archive.zip',
      totalBytes: 100,
      processedBytes: 0,
      totalSteps: 1,
      completedSteps: 0,
      status: 'running',
    });
    let renderCount = 0;
    renderHook(() => {
      renderCount += 1;
      return useSftpPaneActions(connection, 'remote');
    });
    const initialRenderCount = renderCount;

    act(() => {
      useTransferStore.getState().updateUpload({
        operationId: 'background-upload',
        currentPath: '/local/archive.zip',
        totalBytes: 100,
        uploadedBytes: 40,
        totalSteps: 1,
        completedSteps: 0,
      });
    });

    expect(renderCount).toBe(initialRenderCount);
  });

  it('sets create mode when calling onNewFile', () => {
    const connection = addConnection();
    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));

    act(() => {
      result.current.onNewFile();
    });

    expect(result.current.createMode).toBe('file');
  });

  it('keeps the newest preview when requests finish out of order', async () => {
    const connection = addConnection();
    const firstEntry = { path: '/home/first.txt', name: 'first.txt', kind: 'file' as const, size: 5 };
    const secondEntry = { path: '/home/second.txt', name: 'second.txt', kind: 'file' as const, size: 6 };
    let resolveFirst!: (value: ReadRemoteFileResponse) => void;
    let resolveSecond!: (value: ReadRemoteFileResponse) => void;
    connectionMocks.previewRemoteFile
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));
    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));

    let firstRequest!: Promise<void>;
    let secondRequest!: Promise<void>;
    act(() => {
      firstRequest = result.current.onPreview(firstEntry);
      secondRequest = result.current.onPreview(secondEntry);
    });
    expect(result.current.previewTarget).toEqual({
      path: '/home/second.txt',
      name: 'second.txt',
      size: 6,
    });
    expect(result.current.previewContent).toBeUndefined();
    await act(async () => {
      resolveSecond(responseFor('/home/second.txt'));
      await secondRequest;
    });
    expect(result.current.previewContent?.path).toBe('/home/second.txt');

    await act(async () => {
      resolveFirst(responseFor('/home/first.txt'));
      await firstRequest;
    });
    expect(result.current.previewContent?.path).toBe('/home/second.txt');
  });

  it('does not reopen a preview after it is closed while loading', async () => {
    const connection = addConnection();
    const entry = { path: '/home/slow.txt', name: 'slow.txt', kind: 'file' as const, size: 8 };
    let resolvePreview!: (value: ReadRemoteFileResponse) => void;
    connectionMocks.previewRemoteFile.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePreview = resolve; }),
    );
    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));

    let request!: Promise<void>;
    act(() => {
      request = result.current.onPreview(entry);
    });
    expect(result.current.previewTarget?.path).toBe('/home/slow.txt');

    act(() => {
      result.current.closePreview();
    });
    expect(result.current.previewTarget).toBeUndefined();
    expect(connectionMocks.cancelRemoteFilePreview).toHaveBeenCalledOnce();

    await act(async () => {
      resolvePreview(responseFor('/home/slow.txt'));
      await request;
    });
    expect(result.current.previewTarget).toBeUndefined();
    expect(result.current.previewContent).toBeUndefined();
  });

  it('cancels and invalidates a pending remote preview when the pane switches local', async () => {
    const connection = addConnection();
    const entry = { path: '/home/slow.txt', name: 'slow.txt', kind: 'file' as const, size: 8 };
    let rejectPreview!: (reason: Error) => void;
    connectionMocks.previewRemoteFile.mockImplementationOnce(
      () => new Promise((_, reject) => { rejectPreview = reject; }),
    );
    const { result, rerender } = renderHook(
      ({ currentConnection, localMode }) =>
        useSftpPaneActions(currentConnection, 'remote', localMode),
      { initialProps: { currentConnection: connection, localMode: false } },
    );

    let request!: Promise<void>;
    act(() => {
      request = result.current.onPreview(entry);
    });
    expect(result.current.previewTarget?.path).toBe('/home/slow.txt');

    rerender({ currentConnection: connection, localMode: true });

    expect(connectionMocks.cancelRemoteFilePreview).toHaveBeenCalledOnce();
    expect(result.current.previewTarget).toBeUndefined();
    expect(result.current.previewContent).toBeUndefined();

    await act(async () => {
      rejectPreview(new Error('remote file read cancelled'));
      await request;
    });
    expect(result.current.previewTarget).toBeUndefined();
    expect(result.current.previewContent).toBeUndefined();
    expect(toastMocks.error).not.toHaveBeenCalled();

    connectionMocks.cancelRemoteFilePreview.mockClear();
    act(() => result.current.closePreview());
    expect(connectionMocks.cancelRemoteFilePreview).toHaveBeenCalledOnce();
  });

  it('cancels a pending remote open when the pane switches local', async () => {
    const connection = addConnection();
    const entry = { path: '/home/slow.txt', name: 'slow.txt', kind: 'file' as const };
    let resolveOpen!: () => void;
    connectionMocks.openRemoteFile.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveOpen = resolve; }),
    );
    const { result, rerender } = renderHook(
      ({ localMode }) => useSftpPaneActions(connection, 'remote', localMode),
      { initialProps: { localMode: false } },
    );

    let request!: Promise<void>;
    act(() => {
      request = result.current.onOpenWithDefaultEditor(entry);
    });

    rerender({ localMode: true });

    expect(connectionMocks.cancelRemoteFileOpen).toHaveBeenCalledOnce();

    await act(async () => {
      resolveOpen();
      await request;
    });
  });

  it('keeps an old remote completion out after same-endpoint credentials change', async () => {
    const connection = addConnection();
    const oldEntry = { path: '/home/old.txt', name: 'old.txt', kind: 'file' as const, size: 7 };
    const newEntry = { path: '/home/new.txt', name: 'new.txt', kind: 'file' as const, size: 7 };
    let resolveOldPreview!: (value: ReadRemoteFileResponse) => void;
    connectionMocks.previewRemoteFile
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveOldPreview = resolve; }),
      )
      .mockResolvedValueOnce(responseFor('/home/new.txt'));
    const { result, rerender } = renderHook(
      ({ currentConnection }) => useSftpPaneActions(currentConnection, 'remote', false),
      { initialProps: { currentConnection: connection } },
    );

    let oldRequest!: Promise<void>;
    act(() => {
      oldRequest = result.current.onPreview(oldEntry);
    });

    const changedCredentials: SftpConnection = {
      ...connection,
      connection: {
        ...connection.connection,
        password: 'rotated-secret',
      },
    };
    rerender({ currentConnection: changedCredentials });
    expect(connectionMocks.cancelRemoteFilePreview).toHaveBeenCalledOnce();
    expect(result.current.previewTarget).toBeUndefined();

    await act(() => result.current.onPreview(newEntry));
    expect(result.current.previewContent?.path).toBe('/home/new.txt');

    await act(async () => {
      resolveOldPreview(responseFor('/home/old.txt'));
      await oldRequest;
    });
    expect(result.current.previewTarget?.path).toBe('/home/new.txt');
    expect(result.current.previewContent?.path).toBe('/home/new.txt');
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it('opens the explicitly supplied preview path instead of the live selection', async () => {
    const connection = addConnection();
    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));

    await act(() => result.current.onOpenWithDefaultEditor({ path: '/home/previewed.txt', kind: 'file' }));

    expect(connectionMocks.openRemoteFile).toHaveBeenCalledWith('/home/previewed.txt', undefined);
  });

  it('previews a local file through the local reader', async () => {
    const connection = addConnection();
    const entry = { path: '/local/test.txt', name: 'test.txt', kind: 'file' as const, size: 11 };
    let resolveLocalPreview!: (value: ReadRemoteFileResponse) => void;
    localDirectoryMocks.previewLocalFile.mockImplementationOnce(
      () => new Promise((resolve) => { resolveLocalPreview = resolve; }),
    );
    const { result } = renderHook(() => useSftpPaneActions(connection, 'local', true));

    let request!: Promise<void>;
    act(() => {
      request = result.current.onPreview(entry);
    });

    expect(localDirectoryMocks.previewLocalFile).toHaveBeenCalledWith('/local/test.txt');
    expect(connectionMocks.previewRemoteFile).not.toHaveBeenCalled();
    expect(result.current.previewTarget?.path).toBe('/local/test.txt');
    expect(result.current.previewContent).toBeUndefined();

    await act(async () => {
      resolveLocalPreview({
        path: '/local/test.txt',
        name: 'test.txt',
        content: 'local hello',
        size: 11,
        isText: true,
        contentEncoding: 'utf8',
        truncated: false,
      });
      await request;
    });
    expect(result.current.previewContent?.content).toBe('local hello');
  });

  it('opens a local preview in the system application', async () => {
    const connection = addConnection();
    const { result } = renderHook(() => useSftpPaneActions(connection, 'local', true));

    await act(() => result.current.onOpenWithDefaultEditor({
      path: '/local/test.txt',
      kind: 'file',
    }));

    expect(localDirectoryMocks.openLocalPath).toHaveBeenCalledWith('/local/test.txt');
    expect(connectionMocks.openRemoteFile).not.toHaveBeenCalled();
  });

  it('requires confirmation before opening a potentially executable remote file', async () => {
    const connection = addConnection();
    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));

    await act(() => result.current.onOpenWithDefaultEditor({
      path: '/home/run.command',
      kind: 'file',
    }));

    expect(connectionMocks.openRemoteFile).not.toHaveBeenCalled();
    expect(result.current.pendingDangerousOpen).toEqual({
      path: '/home/run.command',
      name: 'run.command',
      applicationId: undefined,
    });

    await act(() => result.current.confirmDangerousOpen?.());

    expect(result.current.pendingDangerousOpen).toBeUndefined();
    expect(connectionMocks.openRemoteFile).toHaveBeenCalledWith('/home/run.command', undefined);
  });

  it('preserves the current selection when entering batch mode', () => {
    const connection = addConnection();
    useSftpStore.getState().setPaneState(connection.id, 'remote', { selectedPaths: ['/home/a'] });
    const updatedConnection = useSftpStore.getState().connections[0]!;

    const { result } = renderHook(() => useSftpPaneActions(updatedConnection, 'remote'));

    act(() => {
      result.current.onToggleBatchMode();
    });

    const pane = useSftpStore.getState().connections[0]?.remotePane;
    expect(pane?.batchMode).toBe(true);
    expect(pane?.selectedPaths).toEqual(['/home/a']);
  });

  it('clears the selection when exiting batch mode', () => {
    const connection = addConnection();
    useSftpStore.getState().setPaneState(connection.id, 'remote', {
      batchMode: true,
      selectedPaths: ['/home/a'],
    });
    const updatedConnection = useSftpStore.getState().connections[0]!;
    const { result } = renderHook(() =>
      useSftpPaneActions(updatedConnection, 'remote'),
    );

    act(() => {
      result.current.onToggleBatchMode();
    });

    const pane = useSftpStore.getState().connections[0]?.remotePane;
    expect(pane?.batchMode).toBe(false);
    expect(pane?.selectedPaths).toEqual([]);
  });

  it('sets remote clipboard when calling onCopy', () => {
    const connection = addConnection();
    connection.remotePane.selectedPaths = ['/home/test.txt'];
    connection.remoteEntries = [
      {
        path: '/home/test.txt',
        name: 'test.txt',
        kind: 'file',
        size: 100,
      },
    ];

    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));

    act(() => {
      result.current.onCopy();
    });

    const clipboard = useSftpStore.getState().connections[0]?.remoteClipboard;
    expect(clipboard).toEqual({
      sourcePath: '/home/test.txt',
      sourceName: 'test.txt',
      kind: 'file',
      sourceSide: 'remote',
      sourceConnection: connection.connection,
      sourceConnectionKey: JSON.stringify(['h', 22, 'u', '', 0, '']),
    });
  });

  it('uses the source connection when pasting across two remote panes', async () => {
    const connection = addConnection();
    useSftpStore.getState().attachRemoteConnection(
      connection.id,
      'local',
      {
        sessionId: 'left',
        title: 'Source',
        host: 'source.example.com',
        port: 22,
        username: 'source-user',
      },
      {
        host: 'source.example.com',
        port: 22,
        username: 'source-user',
        authMethod: 'password',
      },
    );
    useSftpStore.getState().setPath(connection.id, 'local', '/source');
    useSftpStore.getState().setPath(connection.id, 'remote', '/destination');
    useSftpStore.getState().setEntries(connection.id, 'local', [{
      path: '/source/report.txt',
      name: 'report.txt',
      kind: 'file',
      size: 10,
    }]);

    const dualRemote = useSftpStore.getState().connections[0]!;
    const { result: sourceActions } = renderHook(() =>
      useSftpPaneActions(dualRemote, 'local', false),
    );
    act(() => sourceActions.current.onCopy(dualRemote.localEntries[0]));

    const withClipboard = useSftpStore.getState().connections[0]!;
    const { result: destinationActions } = renderHook(() =>
      useSftpPaneActions(withClipboard, 'remote', false),
    );
    await act(() => destinationActions.current.onPaste());

    expect(vi.mocked(invokeCopyRemoteToRemote)).toHaveBeenCalledWith({
      sourceConnection: withClipboard.leftConnection,
      destinationConnection: withClipboard.connection,
      sourcePaths: ['/source/report.txt'],
      destinationDirectory: '/destination',
      conflictPolicies: ['fail'],
      operationId: expect.stringContaining('-remote-copy-'),
    });
    expect(useTransferStore.getState().operations[0]).toMatchObject({
      kind: 'remote-copy',
      completedSteps: 1,
      pathScopes: [
        expect.objectContaining({ paths: ['/source/report.txt'] }),
        expect.objectContaining({ paths: ['/destination/report.txt'] }),
      ],
    });
  });

  function setupCrossServerPaste() {
    const connection = addConnection();
    useSftpStore.getState().attachRemoteConnection(
      connection.id,
      'local',
      {
        sessionId: 'left',
        title: 'Source',
        host: 'source.example.com',
        port: 22,
        username: 'source-user',
      },
      {
        host: 'source.example.com',
        port: 22,
        username: 'source-user',
        authMethod: 'password',
      },
    );
    useSftpStore.getState().setPath(connection.id, 'local', '/source');
    useSftpStore.getState().setPath(connection.id, 'remote', '/destination');
    useSftpStore.getState().setEntries(connection.id, 'local', [{
      path: '/source/report.txt',
      name: 'report.txt',
      kind: 'file',
      size: 10,
    }]);

    const dualRemote = useSftpStore.getState().connections[0]!;
    const { result: sourceActions } = renderHook(() =>
      useSftpPaneActions(dualRemote, 'local', false),
    );
    act(() => sourceActions.current.onCopy(dualRemote.localEntries[0]));

    const withClipboard = useSftpStore.getState().connections[0]!;
    const { result: destinationActions } = renderHook(() =>
      useSftpPaneActions(withClipboard, 'remote', false),
    );
    return destinationActions;
  }

  it('queues paste until the source path operation finishes', async () => {
    const destinationActions = setupCrossServerPaste();
    useTransferStore.getState().addOperation({
      operationId: 'busy-source',
      kind: 'download',
      connectionId: JSON.stringify(['source.example.com', 22, 'source-user', '', 0, '']),
      paths: ['/source/report.txt'],
      totalBytes: 0,
      processedBytes: 0,
      totalSteps: 1,
      completedSteps: 0,
      status: 'running',
    });

    let pastePromise: Promise<void> | undefined;
    await act(async () => {
      pastePromise = destinationActions.current.onPaste();
      await Promise.resolve();
    });
    expect(vi.mocked(invokeCopyRemoteToRemote)).not.toHaveBeenCalled();
    expect(toastMocks.info).toHaveBeenCalledWith('sftp.transfer.queued');

    await act(async () => {
      useTransferStore.getState().markOperationCompleted('busy-source');
    });
    await act(() => pastePromise!);
    expect(vi.mocked(invokeCopyRemoteToRemote)).toHaveBeenCalled();
  });

  it('queues paste until the destination path operation finishes', async () => {
    const destinationActions = setupCrossServerPaste();
    useTransferStore.getState().addOperation({
      operationId: 'busy-destination',
      kind: 'upload',
      connectionId: JSON.stringify(['h', 22, 'u', '', 0, '']),
      paths: ['/destination/report.txt'],
      totalBytes: 0,
      processedBytes: 0,
      totalSteps: 1,
      completedSteps: 0,
      status: 'running',
    });

    let pastePromise: Promise<void> | undefined;
    await act(async () => {
      pastePromise = destinationActions.current.onPaste();
      await Promise.resolve();
    });
    expect(vi.mocked(invokeCopyRemoteToRemote)).not.toHaveBeenCalled();

    await act(async () => {
      useTransferStore.getState().markOperationCompleted('busy-destination');
    });
    await act(() => pastePromise!);
    expect(vi.mocked(invokeCopyRemoteToRemote)).toHaveBeenCalled();
  });

  it('surfaces the backend error when a queued paste runs after the source was deleted', async () => {
    const destinationActions = setupCrossServerPaste();
    useTransferStore.getState().addOperation({
      operationId: 'busy-delete',
      kind: 'delete',
      connectionId: JSON.stringify(['source.example.com', 22, 'source-user', '', 0, '']),
      paths: ['/source/report.txt'],
      totalBytes: 0,
      processedBytes: 0,
      totalSteps: 1,
      completedSteps: 0,
      status: 'running',
    });
    vi.mocked(invokeCopyRemoteToRemote).mockRejectedValueOnce(
      new Error('No such file'),
    );

    let pastePromise: Promise<void> | undefined;
    await act(async () => {
      pastePromise = destinationActions.current.onPaste();
      await Promise.resolve();
    });

    await act(async () => {
      useTransferStore.getState().markOperationCompleted('busy-delete');
    });
    await act(() => pastePromise!);
    expect(vi.mocked(invokeCopyRemoteToRemote)).toHaveBeenCalled();
    expect(toastMocks.error).toHaveBeenCalledWith('error.pathNotFound');
  });

  it('queues delete until the path operation finishes', async () => {
    const connection = addConnection();
    useSftpStore.getState().setEntries(connection.id, 'remote', [{
      path: '/home/file.txt',
      name: 'file.txt',
      kind: 'file',
      size: 10,
    }]);
    const updated = useSftpStore.getState().connections[0]!;
    const { result } = renderHook(() => useSftpPaneActions(updated, 'remote'));
    useTransferStore.getState().addOperation({
      operationId: 'busy-download',
      kind: 'download',
      connectionId: JSON.stringify(['h', 22, 'u', '', 0, '']),
      paths: ['/home/file.txt'],
      totalBytes: 0,
      processedBytes: 0,
      totalSteps: 1,
      completedSteps: 0,
      status: 'running',
    });

    let deletePromise: Promise<void> | undefined;
    await act(async () => {
      deletePromise = result.current.onDelete([updated.remoteEntries[0]!]);
      await Promise.resolve();
    });
    expect(connectionMocks.deleteRemotePaths).not.toHaveBeenCalled();
    expect(toastMocks.info).toHaveBeenCalledWith('sftp.transfer.queued');

    await act(async () => {
      useTransferStore.getState().markOperationCompleted('busy-download');
    });
    await act(() => deletePromise!);
    expect(connectionMocks.deleteRemotePaths).toHaveBeenCalledWith(['/home/file.txt']);
  });

  it('queues rename until the path operation finishes', async () => {
    const connection = addConnection();
    useSftpStore.getState().setEntries(connection.id, 'remote', [{
      path: '/home/file.txt',
      name: 'file.txt',
      kind: 'file',
      size: 10,
    }]);
    const updated = useSftpStore.getState().connections[0]!;
    const { result } = renderHook(() => useSftpPaneActions(updated, 'remote'));
    useTransferStore.getState().addOperation({
      operationId: 'busy-upload',
      kind: 'upload',
      connectionId: JSON.stringify(['h', 22, 'u', '', 0, '']),
      paths: ['/home/file.txt'],
      totalBytes: 0,
      processedBytes: 0,
      totalSteps: 1,
      completedSteps: 0,
      status: 'running',
    });

    act(() => result.current.onRename(updated.remoteEntries[0]!));
    let renamePromise: Promise<void> | undefined;
    await act(async () => {
      renamePromise = result.current.handleRename('renamed.txt');
      await Promise.resolve();
    });
    expect(connectionMocks.renameRemotePath).not.toHaveBeenCalled();

    await act(async () => {
      useTransferStore.getState().markOperationCompleted('busy-upload');
    });
    await act(() => renamePromise!);
    expect(connectionMocks.renameRemotePath).toHaveBeenCalledWith('/home/file.txt', 'renamed.txt');
  });

  it('queues a toolbar upload behind an active destination-path operation', async () => {
    const connection = addConnection();
    vi.mocked(invokePickLocalFiles).mockResolvedValue(['/local/file.txt']);
    useTransferStore.getState().addOperation({
      operationId: 'busy-destination',
      kind: 'delete',
      connectionId: JSON.stringify(['h', 22, 'u', '', 0, '']),
      paths: ['/home/file.txt'],
      totalBytes: 0,
      processedBytes: 0,
      totalSteps: 1,
      completedSteps: 0,
      status: 'running',
    });
    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));

    let uploadPromise!: Promise<void>;
    act(() => {
      uploadPromise = result.current.onUploadFiles();
    });
    await act(async () => { await Promise.resolve(); });
    expect(connectionMocks.uploadLocalPaths).not.toHaveBeenCalled();
    expect(toastMocks.info).toHaveBeenCalledWith('sftp.transfer.queued');

    act(() => {
      useTransferStore.getState().markOperationCompleted('busy-destination');
    });
    await act(() => uploadPromise);
    expect(connectionMocks.uploadLocalPaths).toHaveBeenCalledWith(
      ['/local/file.txt'],
      '/home',
      undefined,
      ['fail'],
    );
  });

  it('surfaces the backend error when a queued download runs after the file was deleted', async () => {
    const connection = addConnection();
    useSftpStore.getState().setEntries(connection.id, 'remote', [{
      path: '/home/file.txt',
      name: 'file.txt',
      kind: 'file',
      size: 10,
    }]);
    const updated = useSftpStore.getState().connections[0]!;
    const { result } = renderHook(() => useSftpPaneActions(updated, 'remote'));
    vi.mocked(invokePickLocalFolder).mockResolvedValue(['/downloads']);
    connectionMocks.downloadRemotePaths.mockRejectedValueOnce(new Error('No such file'));
    useTransferStore.getState().addOperation({
      operationId: 'busy-delete',
      kind: 'delete',
      connectionId: JSON.stringify(['h', 22, 'u', '', 0, '']),
      paths: ['/home/file.txt'],
      totalBytes: 0,
      processedBytes: 0,
      totalSteps: 1,
      completedSteps: 0,
      status: 'running',
    });

    let downloadPromise: Promise<void> | undefined;
    await act(async () => {
      downloadPromise = result.current.onDownload(updated.remoteEntries[0]!);
      await Promise.resolve();
    });
    expect(connectionMocks.downloadRemotePaths).not.toHaveBeenCalled();

    await act(async () => {
      useTransferStore.getState().markOperationCompleted('busy-delete');
    });
    await act(() => downloadPromise!);
    expect(connectionMocks.downloadRemotePaths).toHaveBeenCalledWith(['/home/file.txt'], '/downloads');
    expect(toastMocks.error).toHaveBeenCalledWith('error.pathNotFound');
  });

  it('does not start a download after its tab closes while choosing a destination', async () => {
    const connection = addConnection();
    const entry = {
      path: '/home/file.txt',
      name: 'file.txt',
      kind: 'file' as const,
      size: 10,
    };
    let resolvePicker!: (paths: string[]) => void;
    vi.mocked(invokePickLocalFolder).mockImplementationOnce(
      () => new Promise((resolve) => { resolvePicker = resolve; }),
    );
    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));

    let downloadPromise!: Promise<void>;
    act(() => {
      downloadPromise = result.current.onDownload(entry);
    });
    await act(async () => { await Promise.resolve(); });

    act(() => useSftpStore.getState().removeConnection(connection.id));
    await act(async () => {
      resolvePicker(['/downloads']);
      await downloadPromise;
    });

    expect(connectionMocks.downloadRemotePaths).not.toHaveBeenCalled();
  });

  it('copies local entries into the local clipboard', async () => {
    const connection = addConnection();
    const localEntry = { path: '/local/a.txt', name: 'a.txt', kind: 'file' as const, size: 10 };

    const { result } = renderHook(() => useSftpPaneActions(connection, 'local', true));
    expect(result.current.hasLocalClipboard).toBe(false);

    await act(async () => result.current.onCopy(localEntry));

    expect(useSftpStore.getState().localClipboard).toEqual([localEntry]);
    expect(result.current.hasLocalClipboard).toBe(true);
  });

  it('shares the local clipboard across hook instances', async () => {
    const firstConnection = addConnection();
    const localEntry = { path: '/local/a.txt', name: 'a.txt', kind: 'file' as const, size: 10 };

    const { result: firstPane } = renderHook(() =>
      useSftpPaneActions(firstConnection, 'local', true),
    );
    const { result: secondPane } = renderHook(() =>
      useSftpPaneActions(firstConnection, 'local', true),
    );
    expect(secondPane.current.hasLocalClipboard).toBe(false);

    await act(async () => firstPane.current.onCopy(localEntry));

    expect(secondPane.current.hasLocalClipboard).toBe(true);
    expect(useSftpStore.getState().localClipboard).toEqual([localEntry]);
  });

  it('pastes local clipboard entries into the current directory', async () => {
    const connection = addConnection();
    connection.localPane.selectedPaths = ['/local/a.txt'];
    connection.localEntries = [
      { path: '/local/a.txt', name: 'a.txt', kind: 'file' as const, size: 10 },
    ];

    const { result } = renderHook(() => useSftpPaneActions(connection, 'local', true));
    await act(async () => result.current.onCopy());
    await act(() => result.current.onPaste());

    expect(vi.mocked(invokePasteLocalPaths)).toHaveBeenCalledWith(
      ['/local/a.txt'],
      '/local',
      expect.any(String),
    );
  });

  it('renames a local entry via the local rename command', async () => {
    const connection = addConnection();
    connection.localPane.selectedPaths = ['/local/a.txt'];
    connection.localEntries = [
      { path: '/local/a.txt', name: 'a.txt', kind: 'file' as const, size: 10 },
    ];

    const { result } = renderHook(() => useSftpPaneActions(connection, 'local', true));
    act(() => result.current.onRename());
    await act(() => result.current.handleRename('b.txt'));

    expect(vi.mocked(invokeRenameLocalPath)).toHaveBeenCalledWith('/local/a.txt', 'b.txt');
    expect(result.current.renameTarget).toBeUndefined();
  });

  it('trashes local entries via the trash command', async () => {
    const connection = addConnection();
    connection.localPane.selectedPaths = ['/local/a.txt', '/local/b.txt'];
    connection.localEntries = [
      { path: '/local/a.txt', name: 'a.txt', kind: 'file' as const, size: 10 },
      { path: '/local/b.txt', name: 'b.txt', kind: 'file' as const, size: 10 },
    ];

    const { result } = renderHook(() => useSftpPaneActions(connection, 'local', true));
    await act(() => result.current.onDelete());

    expect(vi.mocked(invokeTrashLocalPaths)).toHaveBeenCalledWith(['/local/a.txt', '/local/b.txt']);
  });

  it('creates local files and folders, toggles local bookmarks, and reveals local paths', async () => {
    const connection = addConnection();
    const { result } = renderHook(() => useSftpPaneActions(connection, 'local', true));

    act(() => result.current.onNewFolder());
    expect(result.current.createMode).toBe('folder');
    await act(() => result.current.handleCreate('notes', 'directory'));
    expect(localDirectoryMocks.createLocalEntry).toHaveBeenCalledWith('/local', 'notes', 'directory');
    expect(result.current.createMode).toBeNull();

    act(() => result.current.onToggleBookmark());
    expect(useSftpStore.getState().localBookmarks).toEqual(['/local']);
    act(() => result.current.onToggleBookmark('/local'));
    expect(useSftpStore.getState().localBookmarks).toEqual([]);

    await act(() => result.current.onRevealInFileManager?.('/local/notes'));
    expect(vi.mocked(invokeRevealPath)).toHaveBeenCalledWith('/local/notes');
  });

  it('keeps the preview dialog open with an inline error and retry when reading a file fails', async () => {
    const connection = addConnection();
    const first = { path: '/home/a.txt', name: 'a.txt', kind: 'file' as const, size: 10 };
    const second = { path: '/home/b.txt', name: 'b.txt', kind: 'file' as const, size: 20 };
    connection.remoteEntries = [first, second];
    connectionMocks.previewRemoteFile
      .mockRejectedValueOnce(new Error('Permission denied'))
      .mockResolvedValueOnce(responseFor('/home/a.txt'));

    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));
    await act(() => result.current.onPreview(first));

    expect(result.current.previewTarget?.path).toBe('/home/a.txt');
    expect(result.current.previewContent).toBeUndefined();
    expect(result.current.previewError).toBe('error.permissionDenied');
    expect(result.current.previewNavigation?.hasNext).toBe(true);
    expect(toastMocks.error).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.onRetryPreview?.();
    });
    expect(result.current.previewError).toBeUndefined();
    expect(result.current.previewContent?.path).toBe('/home/a.txt');
  });

  it('follows visible sorted/filtered file order for preview navigation', async () => {
    const connection = addConnection();
    const fileA = { path: '/home/a.txt', name: 'a.txt', kind: 'file' as const, size: 10 };
    const fileB = { path: '/home/b.txt', name: 'b.txt', kind: 'file' as const, size: 500 };
    const fileC = { path: '/home/c.txt', name: 'c.txt', kind: 'file' as const, size: 200 };
    connection.remoteEntries = [fileA, fileB, fileC];
    connectionMocks.previewRemoteFile
      .mockResolvedValueOnce(responseFor('/home/b.txt'))
      .mockResolvedValueOnce(responseFor('/home/c.txt'));

    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));
    act(() => {
      // Simulate sorting descending by size: b (500) -> c (200) -> a (10)
      result.current.onVisibleFilesChange?.([fileB, fileC, fileA]);
    });
    await act(() => result.current.onPreview(fileB));

    expect(result.current.previewNavigation?.index).toBe(0);
    expect(result.current.previewNavigation?.total).toBe(3);

    await act(async () => {
      result.current.previewNavigation?.onNext();
    });
    expect(result.current.previewTarget?.path).toBe('/home/c.txt');
    expect(result.current.previewNavigation?.index).toBe(1);
  });

  it('reuses cached preview content when navigating back and forth in the same session', async () => {
    const connection = addConnection();
    const fileA = { path: '/home/a.ts', name: 'a.ts', kind: 'file' as const, size: 10, modifiedAt: 100 };
    const fileB = { path: '/home/b.ts', name: 'b.ts', kind: 'file' as const, size: 20, modifiedAt: 200 };
    connection.remoteEntries = [fileA, fileB];
    connectionMocks.previewRemoteFile
      .mockResolvedValueOnce(responseFor('/home/a.ts'))
      .mockResolvedValueOnce(responseFor('/home/b.ts'));

    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));
    await act(() => result.current.onPreview(fileA));
    expect(result.current.previewContent?.path).toBe('/home/a.ts');

    await act(async () => {
      result.current.previewNavigation?.onNext();
    });
    expect(result.current.previewContent?.path).toBe('/home/b.ts');
    expect(connectionMocks.previewRemoteFile).toHaveBeenCalledTimes(2);

    // Switching back to A and then forward to B should hit the session cache synchronously without reloading.
    act(() => {
      result.current.previewNavigation?.onPrevious();
    });
    expect(result.current.previewTarget?.path).toBe('/home/a.ts');
    expect(result.current.previewContent?.path).toBe('/home/a.ts');
    expect(connectionMocks.previewRemoteFile).toHaveBeenCalledTimes(2);

    act(() => {
      result.current.previewNavigation?.onNext();
    });
    expect(result.current.previewTarget?.path).toBe('/home/b.ts');
    expect(result.current.previewContent?.path).toBe('/home/b.ts');
    expect(connectionMocks.previewRemoteFile).toHaveBeenCalledTimes(2);

    // Closing the preview clears the session cache so reopening fetches fresh content.
    act(() => {
      result.current.closePreview();
    });
    connectionMocks.previewRemoteFile.mockResolvedValueOnce({
      ...responseFor('/home/a.ts'),
      content: 'updated a',
    });
    await act(() => result.current.onPreview(fileA));
    expect(connectionMocks.previewRemoteFile).toHaveBeenCalledTimes(3);
    expect(result.current.previewContent?.content).toBe('updated a');
  });

  it('cancels an in-flight preview when navigating back to a cached file and bypasses cache on retry or metadata change', async () => {
    const connection = addConnection();
    const fileA = { path: '/home/a.ts', name: 'a.ts', kind: 'file' as const, size: 10, modifiedAt: 100 };
    const fileB = { path: '/home/b.ts', name: 'b.ts', kind: 'file' as const, size: 20, modifiedAt: 200 };
    connection.remoteEntries = [fileA, fileB];
    let resolveB!: (value: ReadRemoteFileResponse) => void;
    connectionMocks.previewRemoteFile
      .mockResolvedValueOnce(responseFor('/home/a.ts'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveB = resolve; }));

    const { result } = renderHook(() => useSftpPaneActions(connection, 'remote'));
    await act(() => result.current.onPreview(fileA));

    let pendingB!: Promise<void>;
    act(() => {
      pendingB = result.current.onPreview(fileB);
    });
    expect(result.current.previewTarget?.path).toBe('/home/b.ts');
    expect(result.current.previewContent).toBeUndefined();

    // Returning to cached A cancels in-flight B and restores A immediately.
    act(() => {
      result.current.previewNavigation?.onPrevious();
    });
    expect(connectionMocks.cancelRemoteFilePreview).toHaveBeenCalledTimes(1);
    expect(result.current.previewContent?.path).toBe('/home/a.ts');

    // Late completion from B must neither repaint nor pollute the dialog.
    await act(async () => {
      resolveB(responseFor('/home/b.ts'));
      await pendingB;
    });
    expect(result.current.previewContent?.path).toBe('/home/a.ts');

    // Retry bypasses the cache and reads fresh content.
    connectionMocks.previewRemoteFile.mockResolvedValueOnce({
      ...responseFor('/home/a.ts'),
      content: 'retried a',
    });
    await act(async () => {
      await result.current.onRetryPreview?.();
    });
    expect(result.current.previewContent?.content).toBe('retried a');

    // Updated file metadata invalidates the cached entry.
    const modifiedA = { ...fileA, modifiedAt: 999 };
    connectionMocks.previewRemoteFile.mockResolvedValueOnce({
      ...responseFor('/home/a.ts'),
      content: 'modified a',
    });
    await act(() => result.current.onPreview(modifiedA));
    expect(result.current.previewContent?.content).toBe('modified a');
  });
});
