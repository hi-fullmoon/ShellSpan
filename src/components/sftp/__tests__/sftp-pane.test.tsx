import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { SftpPane } from '../sftp-pane';
import { getSftpPaneConnectionKey, useSftpStore } from '@/stores/sftpStore';
import { useTransferStore } from '@/stores/transferStore';
import type { UseSftpPaneActionsResult } from '@/hooks/useSftpPaneActions';
import { useAppStore } from '@/stores/appStore';
import { useToastStore } from '@/stores/toastStore';
import { invokeListLocalDirectory, invokeListRemoteDirectory, parseRemoteFsError } from '@/lib/ipc/tauri';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params?.path !== undefined ? `${key}:${params.path}` : key,
    locale: 'en-US',
  }),
}));

const fileListRenderProps = vi.hoisted(() => ({
  selectedPathsHistory: [] as unknown[],
  contextMenuHistory: [] as unknown[],
}));

vi.mock('../sftp-file-list', () => ({
  SftpFileList: (props: {
    entries: Array<{ path: string; name: string; kind: string }>;
    selectedPaths?: ReadonlySet<string>;
    onDoubleClick?: (entry: { path: string; name: string; kind: string }) => void;
    onContextMenu?: unknown;
  }) => {
    fileListRenderProps.selectedPathsHistory.push(props.selectedPaths);
    fileListRenderProps.contextMenuHistory.push(props.onContextMenu);
    return (
      <div data-testid="mock-file-list">
        {props.entries.map((entry) => (
          <div
            key={entry.path}
            data-testid={`entry-${entry.name}`}
            onDoubleClick={() => props.onDoubleClick?.(entry)}
          >
            {entry.name}
          </div>
        ))}
      </div>
    );
  },
}));

vi.mock('@/lib/ipc/tauri', () => ({
  invokeCreateLocalEntry: vi.fn().mockResolvedValue('/home/new.txt'),
  invokeListLocalDirectory: vi.fn().mockResolvedValue({
    path: '/home',
    entries: [],
  }),
  invokeListRemoteDirectory: vi.fn().mockResolvedValue({
    path: '/remote',
    entries: [],
  }),
  invokeListSftpBookmarks: vi.fn().mockResolvedValue([]),
  invokeAddSftpBookmark: vi.fn().mockResolvedValue(undefined),
  invokeRemoveSftpBookmark: vi.fn().mockResolvedValue(undefined),
  invokeSupersedeRemoteDirectoryRequest: vi.fn().mockResolvedValue(undefined),
  parseRemoteFsError: vi.fn().mockReturnValue(null),
}));

const initialState = useSftpStore.getState();

function createMockActions(): UseSftpPaneActionsResult {
  return {
    createMode: null,
    renameTarget: undefined,
    permissionsTarget: undefined,
    propertiesTarget: undefined,
    previewTarget: undefined,
    previewContent: undefined,
    hasLocalClipboard: false,
    onOpen: vi.fn(),
    onOpenWithDefaultEditor: vi.fn().mockResolvedValue(undefined),
    onPreview: vi.fn().mockResolvedValue(undefined),
    onDownload: vi.fn().mockResolvedValue(undefined),
    onBatchDownload: vi.fn().mockResolvedValue(undefined),
    uploadWithPolicies: vi.fn().mockResolvedValue(undefined),
    copyWithPolicies: vi.fn().mockResolvedValue(undefined),
    onCopy: vi.fn(),
    onPaste: vi.fn().mockResolvedValue(undefined),
    onRename: vi.fn(),
    onDelete: vi.fn().mockResolvedValue(undefined),
    onCopyName: vi.fn().mockResolvedValue(undefined),
    onCopyPath: vi.fn().mockResolvedValue(undefined),
    onCopyContainingDirectory: vi.fn().mockResolvedValue(undefined),
    onNewFile: vi.fn(),
    onNewFolder: vi.fn(),
    onUploadFiles: vi.fn().mockResolvedValue(undefined),
    onUploadFolders: vi.fn().mockResolvedValue(undefined),
    onEditPermissions: vi.fn(),
    onProperties: vi.fn(),
    onToggleBookmark: vi.fn(),
    onRefresh: vi.fn().mockResolvedValue(undefined),
    onToggleBatchMode: vi.fn(),
    onCopyCurrentDirectoryPath: vi.fn().mockResolvedValue(undefined),
    setCreateMode: vi.fn(),
    setRenameTarget: vi.fn(),
    setPermissionsTarget: vi.fn(),
    setPropertiesTarget: vi.fn(),
    closePreview: vi.fn(),
    handleCreate: vi.fn().mockResolvedValue(undefined),
    handleRename: vi.fn().mockResolvedValue(undefined),
    handlePermissions: vi.fn().mockResolvedValue(undefined),
  };
}

describe('SftpPane', () => {
  beforeEach(() => {
    useSftpStore.setState(initialState, true);
    useAppStore.setState({ sftpShowHiddenFiles: true });
    useTransferStore.setState({ operations: [] });
    useToastStore.setState({ toasts: [] });
    fileListRenderProps.selectedPathsHistory.length = 0;
    fileListRenderProps.contextMenuHistory.length = 0;
  });

  const createConnection = (): ReturnType<typeof useSftpStore.getState>['connections'][number] => {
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
        authMethod: 'password',
      },
    );
    return useSftpStore.getState().connections[0]!;
  };

  it('renders local pane title', () => {
    const connection = createConnection();
    render(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );
    expect(screen.getByText('sftp.local')).toBeInTheDocument();
  });

  it('uses a distinct background for the path bar', () => {
    const connection = createConnection();
    const { container } = render(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );
    const pathBar = container.querySelector('[data-slot="sftp-path-bar"]');

    expect(pathBar).toHaveClass('bg-app-bg');
    expect(pathBar).not.toHaveClass('bg-app-surface-muted');
  });

  it('aligns title bar horizontal padding with the path bar', () => {
    const connection = createConnection();
    const { container } = render(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );
    const titleBar = screen.getByRole('button', { name: 'common.more' }).parentElement?.parentElement;
    const pathBar = container.querySelector('[data-slot="sftp-path-bar"]');

    expect(titleBar).toHaveClass('px-1');
    expect(titleBar).not.toHaveClass('pr-2');
    expect(pathBar).toHaveClass('px-1');
  });

  it('renders remote pane title', () => {
    const connection = createConnection();
    render(
      <SftpPane
        connection={connection}
        side="remote"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );
    expect(screen.getByText('Test')).toBeInTheDocument();
  });

  it('shows connection progress without listing the remote directory early', () => {
    const connection = createConnection();
    connection.connectionAttemptIds = { remote: 'attempt-1' };
    connection.remoteLoading = true;
    connection.remoteEntries = [{
      path: '/old-entry.txt',
      name: 'old-entry.txt',
      kind: 'file',
      size: 1,
    }];
    vi.mocked(invokeListRemoteDirectory).mockClear();

    const { container } = render(
      <SftpPane
        connection={connection}
        side="remote"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    expect(container.firstChild).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('sftp.status.connecting')).toBeInTheDocument();
    expect(invokeListRemoteDirectory).not.toHaveBeenCalled();
  });

  it('navigates only the addressed pane when a host-bound path event arrives', async () => {
    const connection = createConnection();
    vi.mocked(invokeListRemoteDirectory).mockResolvedValue({
      path: '/var/log/api',
      entries: [],
    });
    render(
      <SftpPane
        connection={connection}
        side="remote"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );
    vi.mocked(invokeListRemoteDirectory).mockClear();

    act(() => {
      document.dispatchEvent(new CustomEvent('shellspan:open-sftp-path', {
        detail: {
          connectionId: connection.id,
          side: 'remote',
          path: '/var/log/api',
        },
      }));
    });

    await waitFor(() => {
      expect(invokeListRemoteDirectory).toHaveBeenCalledWith(expect.objectContaining({
        host: 'h',
        path: '/var/log/api',
      }));
    });
  });

  it('offers terminal jump inside the more menu when onOpenTerminal is provided for both remote and local panes', async () => {
    const connection = createConnection();
    const onOpenTerminal = vi.fn();
    const { rerender } = render(
      <SftpPane
        connection={connection}
        side="remote"
        onOpenTerminal={onOpenTerminal}
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: 'sftp.openTerminalHere' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'common.more' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'sftp.openTerminalHere' }));
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);

    rerender(
      <SftpPane
        connection={connection}
        side="remote"
        localMode
        onOpenTerminal={onOpenTerminal}
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'common.more' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'sftp.openTerminalHere' }));
    expect(onOpenTerminal).toHaveBeenCalledTimes(2);

    rerender(
      <SftpPane
        connection={connection}
        side="remote"
        localMode
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'common.more' }));
    await screen.findByRole('menuitem', { name: 'sftp.hideHiddenFiles' });
    expect(screen.queryByRole('menuitem', { name: 'sftp.openTerminalHere' })).not.toBeInTheDocument();
  });

  it('exposes local creation, reveal, terminal, and local bookmarks in local pane menus', async () => {
    const connection = createConnection();
    connection.localPath = '/Users/dev/project';
    useSftpStore.setState({ localBookmarks: ['/Users/dev/docs'], localBookmarksHydrated: true });
    const actions = {
      ...createMockActions(),
      onRevealInFileManager: vi.fn().mockResolvedValue(undefined),
    };
    const onOpenTerminal = vi.fn();

    render(
      <SftpPane
        connection={connection}
        side="local"
        onOpenTerminal={onOpenTerminal}
        actions={actions}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'sftp.actions' }));
    expect(await screen.findByRole('menuitem', { name: 'sftp.contextMenu.newFile' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'common.newFolder' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'sftp.contextMenu.uploadFile' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'common.newFolder' }));
    expect(actions.onNewFolder).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'common.more' }));
    const revealItem = await screen.findByRole('menuitem', { name: /ai\.path\.reveal/ });
    fireEvent.click(revealItem);
    expect(actions.onRevealInFileManager).toHaveBeenCalledWith('/Users/dev/project');

    fireEvent.click(screen.getByRole('button', { name: 'common.more' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'sftp.bookmarks' }));
    const localBookmarkItem = await screen.findByRole('menuitem', { name: '/Users/dev/docs' });
    vi.mocked(invokeListLocalDirectory).mockClear();
    fireEvent.click(localBookmarkItem);
    await waitFor(() => {
      expect(invokeListLocalDirectory).toHaveBeenCalledWith('/Users/dev/docs');
    });
  });

  it('uses matching button and icon sizes for remote pane toolbar actions', () => {
    const connection = createConnection();
    render(
      <SftpPane
        connection={connection}
        side="remote"
        onOpenTerminal={vi.fn()}
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    const searchButton = screen.getByRole('button', { name: 'sftp.showFilter' });
    const actionsButton = screen.getByRole('button', { name: 'sftp.actions' });
    const moreButton = screen.getByRole('button', { name: 'common.more' });

    for (const button of [searchButton, actionsButton, moreButton]) {
      expect(button).toHaveClass('size-7');
      expect(button.className).toContain('[&_svg]:size-4');
    }
    expect(searchButton.compareDocumentPosition(actionsButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(actionsButton.compareDocumentPosition(moreButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(searchButton);
    expect(screen.getByRole('textbox', { name: 'sftp.filter' })).toHaveFocus();
    const filterFrame = searchButton.closest('[data-slot="sftp-filter"]');
    expect(filterFrame).toHaveClass(
      'h-7',
      'w-40',
      'rounded-lg',
      'bg-app-surface-muted/85',
      'focus-within:bg-app-surface',
      'after:pointer-events-none',
      'after:inset-ring-1',
      'after:inset-ring-app-border/75',
      'focus-within:after:inset-ring-ring',
      'dark:focus-within:after:inset-ring-ring',
    );
    expect(filterFrame).not.toHaveClass('max-w-[45%]');
    expect(screen.getByRole('button', { name: 'sftp.hideFilter' })
      .compareDocumentPosition(moreButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders the right pane as local with a source switch action', () => {
    const connection = createConnection();
    const onTitleClick = vi.fn();
    render(
      <SftpPane
        connection={connection}
        side="remote"
        localMode
        onTitleClick={onTitleClick}
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    expect(screen.getByText('sftp.local')).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'sftp.source.switch' }),
    );
    expect(onTitleClick).toHaveBeenCalledTimes(1);
  });

  it('renders file list', () => {
    const connection = createConnection();
    render(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );
    expect(screen.getByTestId('mock-file-list')).toBeInTheDocument();
  });

  it('hides dotfiles when hidden files are disabled', () => {
    const connection = createConnection();
    connection.localEntries = [
      { path: '/home/visible.txt', name: 'visible.txt', kind: 'file' },
      { path: '/home/.env', name: '.env', kind: 'file' },
    ];
    useAppStore.setState({ sftpShowHiddenFiles: false });

    render(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId('entry-visible.txt')).toBeInTheDocument();
    expect(screen.queryByTestId('entry-.env')).not.toBeInTheDocument();
  });

  it('shows a host-key verification entry for an unknown remote host', () => {
    const connection = createConnection();
    connection.remoteError = '首次连接到 175.178.66.45:22，请确认指纹：';
    connection.remotePane = { ...connection.remotePane, hostKeyError: true };
    const onVerifyHostKey = vi.fn();

    render(
      <SftpPane
        connection={connection}
        side="remote"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
        onVerifyHostKey={onVerifyHostKey}
      />,
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'sftp.hostKey.verify' }),
    );
    expect(onVerifyHostKey).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('common.retry')).not.toBeInTheDocument();
  });

  it('renders a log-style toolbar in remote batch selection mode', () => {
    const connection = createConnection();
    const entry = {
      path: '/remote/test.txt',
      name: 'test.txt',
      kind: 'file' as const,
      size: 100,
    };
    connection.remoteEntries = [entry];
    connection.remotePane.batchMode = true;
    connection.remotePane.selectedPaths = [entry.path];
    const actions = createMockActions();
    const onSelectedPathsChange = vi.fn();

    render(
      <SftpPane
        connection={connection}
        side="remote"
        actions={actions}
        selectedPaths={new Set([entry.path])}
        onSelectedPathsChange={onSelectedPathsChange}
      />,
    );

    expect(screen.getByText('sftp.selection.selectedCount')).toBeInTheDocument();
    expect(screen.getByText('common.cancel').closest('button')).toHaveClass('h-6');

    fireEvent.click(screen.getByText('sftp.selection.selectAll'));
    expect(onSelectedPathsChange).toHaveBeenCalledWith(new Set([entry.path]));

    fireEvent.click(screen.getByText('common.download'));
    expect(actions.onBatchDownload).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('common.delete'));
    expect(actions.onDelete).not.toHaveBeenCalled();
    expect(screen.getByText('sftp.deleteConfirm.title')).toBeInTheDocument();

    const confirmButtons = screen.getAllByRole('button', { name: 'common.delete' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    expect(actions.onDelete).toHaveBeenCalledWith([entry]);

    fireEvent.click(screen.getByText('common.cancel'));
    expect(actions.onToggleBatchMode).toHaveBeenCalledTimes(1);
  });

  it('does not rerender for progress-only updates while selection stays busy', () => {
    const connection = createConnection();
    const entry = {
      path: '/remote/archive.zip',
      name: 'archive.zip',
      kind: 'file' as const,
      size: 100,
    };
    connection.remoteEntries = [entry];
    connection.remotePane.batchMode = true;
    useTransferStore.getState().addOperation({
      operationId: 'download-1',
      kind: 'download',
      connectionId: getSftpPaneConnectionKey(connection, 'remote'),
      paths: [entry.path],
      currentPath: entry.path,
      totalBytes: 100,
      processedBytes: 0,
      totalSteps: 1,
      completedSteps: 0,
      status: 'running',
    });

    render(
      <SftpPane
        connection={connection}
        side="remote"
        actions={createMockActions()}
        selectedPaths={new Set([entry.path])}
        onSelectedPathsChange={vi.fn()}
      />,
    );
    expect(screen.getByText('common.delete').closest('button')).toBeDisabled();
    const renderCount = fileListRenderProps.selectedPathsHistory.length;

    act(() => {
      useTransferStore.getState().updateDownload({
        operationId: 'download-1',
        currentPath: entry.path,
        totalBytes: 100,
        downloadedBytes: 50,
        totalSteps: 1,
        completedSteps: 0,
      });
    });

    expect(fileListRenderProps.selectedPathsHistory).toHaveLength(renderCount);
  });

  it('exits batch selection mode with Escape', () => {
    const connection = createConnection();
    connection.localPane.batchMode = true;
    const actions = createMockActions();

    render(
      <SftpPane
        connection={connection}
        side="local"
        actions={actions}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(actions.onToggleBatchMode).toHaveBeenCalledTimes(1);
  });

  it('opens and focuses the file filter with Cmd/Ctrl+F', () => {
    const connection = createConnection();
    render(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    // Fire on an element inside the pane so the keydown bubbles to the root.
    fireEvent.keyDown(screen.getByText('sftp.local'), { key: 'f', metaKey: true });

    const input = screen.getByPlaceholderText('sftp.filter');
    expect(input.tabIndex).toBe(0);
    expect(input).toHaveFocus();
  });

  it('dismisses the file filter with Escape, clearing the query', () => {
    const connection = createConnection();
    render(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'sftp.showFilter' }));
    const input = screen.getByPlaceholderText('sftp.filter');
    expect(screen.queryByRole('button', { name: 'sftp.clearFilter' })).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'report' } });
    expect(input).toHaveValue('report');

    fireEvent.keyDown(input, { key: 'Escape' });

    expect(input).toHaveValue('');
    expect(input.tabIndex).toBe(-1);
  });

  it('clears and collapses the filter when the path changes', () => {
    const connection = createConnection();
    const { rerender } = render(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'sftp.showFilter' }));
    const input = screen.getByPlaceholderText('sftp.filter');
    fireEvent.change(input, { target: { value: 'report' } });
    expect(input).toHaveValue('report');

    rerender(
      <SftpPane
        connection={{ ...connection, localPath: '/elsewhere' }}
        side="local"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    expect(input).toHaveValue('');
    expect(input.tabIndex).toBe(-1);
    expect(screen.getByRole('button', { name: 'sftp.showFilter' })).toBeInTheDocument();
  });

  it('clears the query when the filter is toggled closed via the icon', () => {
    const connection = createConnection();
    render(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'sftp.showFilter' }));
    const input = screen.getByPlaceholderText('sftp.filter');
    fireEvent.change(input, { target: { value: 'report' } });

    fireEvent.click(screen.getByRole('button', { name: 'sftp.hideFilter' }));

    expect(input).toHaveValue('');
    expect(input.tabIndex).toBe(-1);
  });

  it('shows a clear button only while a query is present and keeps focus when cleared', () => {
    const connection = createConnection();
    render(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'sftp.showFilter' }));
    const input = screen.getByPlaceholderText('sftp.filter');
    expect(screen.queryByRole('button', { name: 'sftp.clearFilter' })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'report' } });
    const clearButton = screen.getByRole('button', { name: 'sftp.clearFilter' });
    fireEvent.click(clearButton);

    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'sftp.clearFilter' })).not.toBeInTheDocument();
  });

  it('passes the selectedPaths Set through to the file list without conversion', () => {
    const connection = createConnection();
    const selected = new Set(['/home/a.txt']);
    const { rerender } = render(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={selected}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    rerender(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={selected}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    const history = fileListRenderProps.selectedPathsHistory;
    expect(history.length).toBeGreaterThan(1);
    history.forEach((entry) => expect(entry).toBe(history[0]));
    expect(history[0]).toBe(selected);
  });

  it('keeps the row context-menu handler stable across selection changes', () => {
    const connection = createConnection();
    const actions = createMockActions();
    const onSelectedPathsChange = vi.fn();
    const { rerender } = render(
      <SftpPane
        connection={connection}
        side="local"
        actions={actions}
        selectedPaths={new Set(['/home/a.txt'])}
        onSelectedPathsChange={onSelectedPathsChange}
      />,
    );
    const firstHandler = fileListRenderProps.contextMenuHistory[
      fileListRenderProps.contextMenuHistory.length - 1
    ];

    rerender(
      <SftpPane
        connection={connection}
        side="local"
        actions={actions}
        selectedPaths={new Set(['/home/b.txt'])}
        onSelectedPathsChange={onSelectedPathsChange}
      />,
    );

    expect(
      fileListRenderProps.contextMenuHistory[
        fileListRenderProps.contextMenuHistory.length - 1
      ],
    ).toBe(firstHandler);
  });

  it('syncs the initial history entry and navigates back and forward exactly once', async () => {
    vi.mocked(invokeListLocalDirectory).mockImplementation((path?: string) =>
      Promise.resolve({
        path: path || '/home',
        entries:
          !path || path === '/home'
            ? [{ path: '/home/docs', name: 'docs', kind: 'directory' as const }]
            : [],
      }),
    );

    const connection = createConnection();
    const renderPane = (conn: typeof connection) => (
      <StrictMode>
        <SftpPane
          connection={conn}
          side="local"
          actions={createMockActions()}
          selectedPaths={new Set()}
          onSelectedPathsChange={vi.fn()}
        />
      </StrictMode>
    );
    const { container, rerender } = render(renderPane(connection));

    // The first load resolves the real path; once it lands on the connection
    // it must replace the empty mount-time history entry.
    await waitFor(() =>
      expect(useSftpStore.getState().connections[0]?.localPath).toBe('/home'),
    );
    rerender(renderPane(useSftpStore.getState().connections[0]!));

    fireEvent.doubleClick(screen.getByTestId('entry-docs'));
    await waitFor(() =>
      expect(vi.mocked(invokeListLocalDirectory)).toHaveBeenCalledWith('/home/docs'),
    );

    const backButton = container.querySelector('.lucide-chevron-left')!.closest('button')!;
    const forwardButton = container.querySelector('.lucide-chevron-right')!.closest('button')!;

    vi.mocked(invokeListLocalDirectory).mockClear();
    fireEvent.click(backButton);
    // Back lands on the real first path — not '' — and StrictMode does not
    // fire the navigation twice.
    await waitFor(() => {
      expect(invokeListLocalDirectory).toHaveBeenCalledTimes(1);
      expect(invokeListLocalDirectory).toHaveBeenCalledWith('/home');
    });

    fireEvent.click(forwardButton);
    await waitFor(() => {
      expect(invokeListLocalDirectory).toHaveBeenCalledTimes(2);
      expect(invokeListLocalDirectory).toHaveBeenLastCalledWith('/home/docs');
    });
  });

  it('separates remote pane title and account with a vertical separator inside the switch button', () => {
    const connection = createConnection();
    render(
      <SftpPane
        connection={connection}
        side="remote"
        onTitleClick={vi.fn()}
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    const switchButton = screen.getByRole('button', { name: 'sftp.source.switch' });
    const title = screen.getByText('Test');
    const separator = switchButton.querySelector('[data-slot="separator"][data-orientation="vertical"]');
    const account = switchButton.querySelector('bdi');

    expect(separator).toBeInTheDocument();
    expect(separator?.tagName).toBe('SPAN');
    expect(separator).toHaveAttribute('aria-hidden', 'true');
    expect(separator).toHaveClass('mx-0.5', 'h-3.5', 'data-vertical:self-center');
    expect(account).toHaveTextContent('u');
    expect(title.compareDocumentPosition(separator!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(separator!.compareDocumentPosition(account!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('separates remote pane title and account with a vertical separator when title is static', () => {
    const connection = createConnection();
    render(
      <SftpPane
        connection={connection}
        side="remote"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    const title = screen.getByText('Test');
    const titleContainer = title.parentElement;
    const separator = titleContainer?.querySelector('[data-slot="separator"][data-orientation="vertical"]');
    const account = titleContainer?.querySelector('bdi');

    expect(titleContainer).toHaveClass('gap-1');
    expect(separator).toBeInTheDocument();
    expect(separator?.tagName).toBe('SPAN');
    expect(separator).toHaveAttribute('aria-hidden', 'true');
    expect(separator).toHaveClass('mx-0.5', 'h-3.5', 'data-vertical:self-center');
    expect(account).toHaveTextContent('u');
    expect(title.compareDocumentPosition(separator!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(separator!.compareDocumentPosition(account!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('does not render an account separator for local panes or remote panes without a username', () => {
    const connection = createConnection();
    const { container, rerender } = render(
      <SftpPane
        connection={connection}
        side="local"
        onTitleClick={vi.fn()}
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    expect(container.querySelector('[data-slot="separator"]')).not.toBeInTheDocument();
    expect(container.querySelector('bdi')).not.toBeInTheDocument();

    rerender(
      <SftpPane
        connection={connection}
        side="local"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    expect(container.querySelector('[data-slot="separator"]')).not.toBeInTheDocument();
    expect(container.querySelector('bdi')).not.toBeInTheDocument();

    rerender(
      <SftpPane
        connection={{
          ...connection,
          connection: { ...connection.connection, username: '' },
        }}
        side="remote"
        onTitleClick={vi.fn()}
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    expect(container.querySelector('[data-slot="separator"]')).not.toBeInTheDocument();
    expect(container.querySelector('bdi')).not.toBeInTheDocument();
  });

  it('does not exit batch mode when Escape is pressed inside an open dialog', () => {
    const connection = createConnection();
    connection.localPane.batchMode = true;
    const actions = createMockActions();

    render(
      <>
        <SftpPane
          connection={connection}
          side="local"
          actions={actions}
          selectedPaths={new Set()}
          onSelectedPathsChange={vi.fn()}
        />
        <div role="dialog">
          <button type="button">inside-dialog</button>
        </div>
      </>,
    );

    fireEvent.keyDown(screen.getByText('inside-dialog'), { key: 'Escape' });
    expect(actions.onToggleBatchMode).not.toHaveBeenCalled();
  });

  it('reloads without clearing selection when shellspan:open-sftp-path sets preserveSelection', async () => {
    const connection = createConnection();
    const onSelectedPathsChange = vi.fn();
    vi.mocked(invokeListRemoteDirectory).mockResolvedValue({
      path: '/remote',
      entries: [],
    });
    render(
      <SftpPane
        connection={connection}
        side="remote"
        actions={createMockActions()}
        selectedPaths={new Set(['/remote/file.txt'])}
        onSelectedPathsChange={onSelectedPathsChange}
      />,
    );
    vi.mocked(invokeListRemoteDirectory).mockClear();

    act(() => {
      document.dispatchEvent(new CustomEvent('shellspan:open-sftp-path', {
        detail: {
          connectionId: connection.id,
          side: 'remote',
          path: '/remote',
          preserveSelection: true,
        },
      }));
    });

    await waitFor(() => {
      expect(invokeListRemoteDirectory).toHaveBeenCalledWith(expect.objectContaining({
        host: 'h',
        path: '/remote',
      }));
    });
    expect(onSelectedPathsChange).not.toHaveBeenCalled();
  });

  it('previews a regular file when double-clicked', () => {
    const connection = createConnection();
    const fileEntry = {
      path: '/remote/notes.md',
      name: 'notes.md',
      kind: 'file' as const,
      size: 64,
    };
    connection.remoteEntries = [fileEntry];
    const actions = createMockActions();

    render(
      <SftpPane
        connection={connection}
        side="remote"
        actions={actions}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    fireEvent.doubleClick(screen.getByTestId('entry-notes.md'));
    expect(actions.onPreview).toHaveBeenCalledWith(fileEntry);
  });

  it('shows copy and delete actions in local batch selection mode', () => {
    const connection = createConnection();
    const entry = {
      path: '/local/notes.txt',
      name: 'notes.txt',
      kind: 'file' as const,
      size: 42,
    };
    connection.localEntries = [entry];
    connection.localPane.batchMode = true;
    const actions = createMockActions();

    render(
      <SftpPane
        connection={connection}
        side="local"
        actions={actions}
        selectedPaths={new Set([entry.path])}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'sftp.contextMenu.copy' }));
    expect(actions.onCopy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }));
    expect(screen.getByText('sftp.trashConfirm.title')).toBeInTheDocument();
    const confirmButtons = screen.getAllByRole('button', { name: 'common.delete' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    expect(actions.onDelete).toHaveBeenCalledWith([entry]);
  });

  it('shows accessible labels for navigation, bookmarks submenu, compact menus, and filter match count', async () => {
    const connection = createConnection();
    connection.remotePath = '/remote';
    connection.remoteEntries = [
      { path: '/remote/alpha.log', name: 'alpha.log', kind: 'file', size: 10 },
      { path: '/remote/beta.txt', name: 'beta.txt', kind: 'file', size: 20 },
    ];
    connection.remoteBookmarks.remote = ['/remote/logs'];

    const { container } = render(
      <SftpPane
        connection={connection}
        side="remote"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    const pathBar = container.querySelector('[data-slot="sftp-path-bar"]');
    expect(screen.getByRole('button', { name: 'sftp.nav.back' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'sftp.nav.forward' })).toBeDisabled();
    for (const name of ['sftp.nav.back', 'sftp.nav.forward', 'common.refresh']) {
      const button = screen.getByRole('button', { name });
      expect(button).toHaveClass('size-6');
      expect(pathBar).toContainElement(button);
    }
    expect(screen.queryByRole('button', { name: 'sftp.bookmarks' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'common.more' }));
    const moreContent = (await screen.findByRole('menuitem', { name: 'sftp.bookmarks' }))
      .closest('[data-slot="dropdown-menu-content"]');
    expect(moreContent).toHaveClass('w-auto', 'min-w-32');

    const bookmarksTrigger = screen.getByRole('menuitem', { name: 'sftp.bookmarks' });
    fireEvent.click(bookmarksTrigger);
    const bookmarkItem = await screen.findByRole('menuitem', { name: '/remote/logs' });
    const bookmarksSubContent = bookmarkItem.closest('[data-slot="dropdown-menu-sub-content"]');
    expect(bookmarksSubContent).toHaveClass('w-auto', 'min-w-36', 'max-w-52');
    expect(bookmarksSubContent?.parentElement).toHaveAttribute('data-side', 'left');
    expect(bookmarksSubContent?.parentElement?.style.transform).toContain('-8px');

    vi.mocked(invokeListRemoteDirectory).mockClear();
    fireEvent.click(bookmarkItem);
    await waitFor(() => {
      expect(invokeListRemoteDirectory).toHaveBeenCalledWith(expect.objectContaining({
        path: '/remote/logs',
      }));
    });

    fireEvent.click(screen.getByRole('button', { name: 'sftp.showFilter' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'sftp.filter' }), { target: { value: 'alpha' } });
    expect(screen.getByText('1/2')).toBeInTheDocument();
  });

  it('renders a compact centered non-selectable empty state in the bookmarks submenu when empty', async () => {
    const connection = createConnection();
    connection.remotePath = '/remote';
    connection.remoteBookmarks.remote = [];

    render(
      <SftpPane
        connection={connection}
        side="remote"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'common.more' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'sftp.bookmarks' }));

    const empty = await screen.findByText('sftp.bookmark.empty');
    expect(empty).toHaveAttribute('data-slot', 'sftp-bookmark-empty');
    expect(empty).toHaveClass('cursor-default', 'select-none', 'text-center', 'text-[11px]', 'leading-4', 'text-muted-foreground/75');
    const separator = empty.closest('[data-slot="dropdown-menu-sub-content"]')
      ?.querySelector('[data-slot="dropdown-menu-separator"]');
    expect(separator).toHaveAttribute('data-inset', 'true');
  });

  it('shows the target path and action label on system drop overlay', () => {
    const connection = createConnection();
    connection.remotePath = '/var/www/app';

    render(
      <SftpPane
        connection={connection}
        side="remote"
        actions={createMockActions()}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
        systemDropActive
        systemDropHovered
      />,
    );

    expect(screen.getByText('sftp.drop.uploadHere')).toBeInTheDocument();
    expect(screen.getByText('/var/www/app')).toBeInTheDocument();
  });

  it('exposes active indicator, toolbar refresh/more menu hidden-files and bookmarks entries, and error back action', async () => {
    const connection = createConnection();
    connection.remotePath = '/var/restricted';
    connection.remoteError = 'Permission denied';
    connection.remoteLoading = true;
    const actions = createMockActions();
    const onActivate = vi.fn();

    const { container } = render(
      <SftpPane
        connection={connection}
        side="remote"
        active
        onActivate={onActivate}
        actions={actions}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    const paneEl = container.querySelector('[data-sftp-pane="remote"]');
    expect(paneEl).toHaveAttribute('data-active', 'true');
    expect(screen.queryByRole('button', { name: 'sftp.bookmarks' })).not.toBeInTheDocument();

    const refreshButton = screen.getByRole('button', { name: 'common.refresh' });
    expect(refreshButton.querySelector('svg')).not.toHaveClass('animate-spin');
    fireEvent.click(refreshButton);
    expect(actions.onRefresh).toHaveBeenCalledTimes(1);

    const moreButton = screen.getByRole('button', { name: 'common.more' });
    fireEvent.pointerDown(moreButton);
    fireEvent.click(moreButton);
    expect(onActivate).toHaveBeenCalled();

    expect(await screen.findByRole('menuitem', { name: 'sftp.bookmarks' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'sftp.hideHiddenFiles' }));
    const updated = useSftpStore.getState().connections[0]!;
    expect(updated.remotePane.showHiddenFiles).toBe(false);
    expect(updated.localPane.showHiddenFiles).toBeUndefined();
    expect(useAppStore.getState().sftpShowHiddenFiles).toBe(true);

    expect(screen.getByRole('button', { name: 'sftp.parentDirectory' })).toBeInTheDocument();
  });

  it('toggles hidden files independently per pane without affecting the other pane', async () => {
    const connection = createConnection();
    vi.mocked(invokeListLocalDirectory).mockResolvedValueOnce({
      path: '/local',
      entries: [
        { path: '/local/visible.txt', name: 'visible.txt', kind: 'file' },
        { path: '/local/.env', name: '.env', kind: 'file' },
      ],
    });
    vi.mocked(invokeListRemoteDirectory).mockResolvedValueOnce({
      path: '/remote',
      entries: [
        { path: '/remote/visible.txt', name: 'visible.txt', kind: 'file', size: 1 },
        { path: '/remote/.bashrc', name: '.bashrc', kind: 'file', size: 1 },
      ],
    });

    function DualPane() {
      const current = useSftpStore((state) => state.connections[0]!);
      return (
        <>
          <SftpPane
            connection={current}
            side="local"
            actions={createMockActions()}
            selectedPaths={new Set()}
            onSelectedPathsChange={vi.fn()}
          />
          <SftpPane
            connection={current}
            side="remote"
            actions={createMockActions()}
            selectedPaths={new Set()}
            onSelectedPathsChange={vi.fn()}
          />
        </>
      );
    }

    render(<DualPane />);
    expect(await screen.findByTestId('entry-.env')).toBeInTheDocument();
    expect(await screen.findByTestId('entry-.bashrc')).toBeInTheDocument();

    const moreButtons = screen.getAllByRole('button', { name: 'common.more' });
    fireEvent.click(moreButtons[0]);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'sftp.hideHiddenFiles' }));

    expect(screen.queryByTestId('entry-.env')).not.toBeInTheDocument();
    expect(screen.getByTestId('entry-.bashrc')).toBeInTheDocument();
    expect(useSftpStore.getState().connections[0]!.localPane.showHiddenFiles).toBe(false);
    expect(useSftpStore.getState().connections[0]!.remotePane.showHiddenFiles).toBeUndefined();
    expect(useAppStore.getState().sftpShowHiddenFiles).toBe(true);
  });

  it('preserves the current local directory, skips history, and toasts when navigating to a missing or non-directory path', async () => {
    vi.mocked(invokeListLocalDirectory).mockImplementation((target?: string) => {
      if (!target || target === '/Users/zhengbiwen') {
        return Promise.resolve({
          path: '/Users/zhengbiwen',
          entries: [{ path: '/Users/zhengbiwen/Documents', name: 'Documents', kind: 'directory' as const }],
        });
      }
      if (target === '/Users/zhengbiwen1') {
        return Promise.reject(new Error('failed to resolve path: No such file or directory (os error 2)'));
      }
      if (target === '/Users/zhengbiwen/.zshrc') {
        return Promise.reject(new Error('path is not a directory: /Users/zhengbiwen/.zshrc'));
      }
      return Promise.resolve({ path: target, entries: [] });
    });

    createConnection();
    const onSelectedPathsChange = vi.fn();

    function ConnectedLocalPane() {
      const current = useSftpStore((state) => state.connections[0]!);
      return (
        <SftpPane
          connection={current}
          side="local"
          actions={createMockActions()}
          selectedPaths={new Set(['/Users/zhengbiwen/Documents'])}
          onSelectedPathsChange={onSelectedPathsChange}
        />
      );
    }

    const { container } = render(<ConnectedLocalPane />);
    expect(await screen.findByTestId('entry-Documents')).toBeInTheDocument();
    onSelectedPathsChange.mockClear();

    const pathBar = container.querySelector('[data-slot="sftp-path-bar"]')!;
    const breadcrumbContainer = pathBar.querySelector('[data-slot="path-breadcrumb"]')!;
    fireEvent.doubleClick(breadcrumbContainer);
    const input = pathBar.querySelector('input')!;
    fireEvent.change(input, { target: { value: '/Users/zhengbiwen1' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(useToastStore.getState().toasts).toHaveLength(1);
    });
    expect(useToastStore.getState().toasts[0]?.variant).toBe('error');
    expect(useToastStore.getState().toasts[0]?.message).toBe('sftp.nav.error.notFound:/Users/zhengbiwen1');
    expect(screen.getByTestId('entry-Documents')).toBeInTheDocument();
    expect(useSftpStore.getState().connections[0]!.localPath).toBe('/Users/zhengbiwen');
    expect(useSftpStore.getState().connections[0]!.localError).toBeUndefined();
    expect(screen.getByRole('button', { name: 'sftp.nav.back' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'sftp.nav.forward' })).toBeDisabled();
    expect(onSelectedPathsChange).not.toHaveBeenCalled();

    fireEvent.doubleClick(pathBar.querySelector('[data-slot="path-breadcrumb"]')!);
    const secondInput = pathBar.querySelector('input')!;
    fireEvent.change(secondInput, { target: { value: '/Users/zhengbiwen/.zshrc' } });
    fireEvent.keyDown(secondInput, { key: 'Enter' });

    await waitFor(() => {
      expect(useToastStore.getState().toasts).toHaveLength(2);
    });
    expect(useToastStore.getState().toasts[1]?.message).toBe('sftp.nav.error.notDirectory:/Users/zhengbiwen/.zshrc');
    expect(screen.getByTestId('entry-Documents')).toBeInTheDocument();
  });

  it('preserves remote listing on path-not-found, retries the failed target on network errors, and scopes error text color off the Back button', async () => {
    let failNetworkOnce = true;
    vi.mocked(invokeListRemoteDirectory).mockImplementation((request) => {
      const target = request.path;
      if (!target || target === '/home/tester') {
        return Promise.resolve({
          path: '/home/tester',
          entries: [{ path: '/home/tester/app', name: 'app', kind: 'directory' as const, size: 0 }],
        });
      }
      if (target === '/home/tester1') {
        return Promise.reject(new Error('failed to resolve remote path /home/tester1: no such file'));
      }
      if (target === '/var/log') {
        if (failNetworkOnce) {
          failNetworkOnce = false;
          return Promise.reject(new Error('connection reset by peer'));
        }
        return Promise.resolve({
          path: '/var/log',
          entries: [{ path: '/var/log/syslog', name: 'syslog', kind: 'file' as const, size: 12 }],
        });
      }
      return Promise.resolve({ path: target, entries: [] });
    });

    createConnection();

    function ConnectedRemotePane() {
      const current = useSftpStore((state) => state.connections[0]!);
      return (
        <SftpPane
          connection={current}
          side="remote"
          actions={createMockActions()}
          selectedPaths={new Set()}
          onSelectedPathsChange={vi.fn()}
        />
      );
    }

    const { container } = render(<ConnectedRemotePane />);
    expect(await screen.findByTestId('entry-app')).toBeInTheDocument();

    const pathBar = container.querySelector('[data-slot="sftp-path-bar"]')!;
    fireEvent.doubleClick(pathBar.querySelector('[data-slot="path-breadcrumb"]')!);
    const firstRemoteInput = pathBar.querySelector('input')!;
    fireEvent.change(firstRemoteInput, { target: { value: '/home/tester1' } });
    fireEvent.keyDown(firstRemoteInput, { key: 'Enter' });

    await waitFor(() => {
      expect(useToastStore.getState().toasts).toHaveLength(1);
    });
    expect(useToastStore.getState().toasts[0]?.message).toBe('sftp.nav.error.notFound:/home/tester1');
    expect(screen.getByTestId('entry-app')).toBeInTheDocument();
    expect(useSftpStore.getState().connections[0]!.remoteError).toBeUndefined();

    // Connection-level failure still shows the full-pane error overlay and Retry targets /var/log, not /home/tester.
    fireEvent.doubleClick(pathBar.querySelector('[data-slot="path-breadcrumb"]')!);
    const secondRemoteInput = pathBar.querySelector('input')!;
    fireEvent.change(secondRemoteInput, { target: { value: '/var/log' } });
    fireEvent.keyDown(secondRemoteInput, { key: 'Enter' });

    const errorText = await screen.findByText('connection reset by peer');
    expect(errorText).toHaveClass('text-app-error');
    const parentButton = screen.getByRole('button', { name: 'sftp.parentDirectory' });
    expect(parentButton.closest('.text-app-error')).toBeNull();

    vi.mocked(invokeListRemoteDirectory).mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }));

    expect(await screen.findByTestId('entry-syslog')).toBeInTheDocument();
    expect(vi.mocked(invokeListRemoteDirectory)).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/var/log' }),
    );
    expect(useSftpStore.getState().connections[0]!.remotePath).toBe('/var/log');
  });

  it('surfaces HostKeyUnknown as full-pane verification instead of preserving the old listing', async () => {
    const hostKeyError = {
      type: 'HostKeyUnknown' as const,
      payload: { host: 'h', port: 22, fingerprint: 'SHA256:abc', keyType: 'ssh-ed25519' },
    };
    vi.mocked(parseRemoteFsError).mockImplementation((err) =>
      err === hostKeyError ? hostKeyError : null,
    );
    vi.mocked(invokeListRemoteDirectory).mockImplementation((request) => {
      if (!request.path || request.path === '/home/tester') {
        return Promise.resolve({
          path: '/home/tester',
          entries: [{ path: '/home/tester/app', name: 'app', kind: 'directory' as const, size: 0 }],
        });
      }
      return Promise.reject(hostKeyError);
    });

    createConnection();

    function ConnectedRemotePane() {
      const current = useSftpStore((state) => state.connections[0]!);
      return (
        <SftpPane
          connection={current}
          side="remote"
          actions={createMockActions()}
          selectedPaths={new Set()}
          onSelectedPathsChange={vi.fn()}
        />
      );
    }

    const { container } = render(<ConnectedRemotePane />);
    expect(await screen.findByTestId('entry-app')).toBeInTheDocument();

    const pathBar = container.querySelector('[data-slot="sftp-path-bar"]')!;
    fireEvent.doubleClick(pathBar.querySelector('[data-slot="path-breadcrumb"]')!);
    const input = pathBar.querySelector('input')!;
    fireEvent.change(input, { target: { value: '/var/secure' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(await screen.findByRole('button', { name: 'sftp.hostKey.verify' })).toBeInTheDocument();
    expect(useToastStore.getState().toasts).toHaveLength(0);
    vi.mocked(parseRemoteFsError).mockReturnValue(null);
  });

  it('clears failedTargetPathRef when an external reload clears the error so Retry targets the current directory', async () => {
    vi.mocked(invokeListRemoteDirectory).mockImplementation((request) => {
      if (!request.path || request.path === '/home/tester') {
        return Promise.resolve({
          path: '/home/tester',
          entries: [{ path: '/home/tester/app', name: 'app', kind: 'directory' as const, size: 0 }],
        });
      }
      if (request.path === '/var/log') {
        return Promise.reject(new Error('connection reset by peer'));
      }
      return Promise.resolve({ path: request.path, entries: [] });
    });

    createConnection();

    function ConnectedRemotePane() {
      const current = useSftpStore((state) => state.connections[0]!);
      return (
        <SftpPane
          connection={current}
          side="remote"
          actions={createMockActions()}
          selectedPaths={new Set()}
          onSelectedPathsChange={vi.fn()}
        />
      );
    }

    const { container } = render(<ConnectedRemotePane />);
    expect(await screen.findByTestId('entry-app')).toBeInTheDocument();

    // Fail navigating to /var/log so failedTargetPathRef is set to /var/log.
    const pathBar = container.querySelector('[data-slot="sftp-path-bar"]')!;
    fireEvent.doubleClick(pathBar.querySelector('[data-slot="path-breadcrumb"]')!);
    const input = pathBar.querySelector('input')!;
    fireEvent.change(input, { target: { value: '/var/log' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('connection reset by peer')).toBeInTheDocument();

    // External recovery clears the error on /home/tester, then /home/tester itself errors later.
    const connectionId = useSftpStore.getState().connections[0]!.id;
    act(() => {
      useSftpStore.getState().setError(connectionId, 'remote', undefined);
    });
    act(() => {
      useSftpStore.getState().setError(connectionId, 'remote', 'connection reset on current');
    });

    expect(await screen.findByText('connection reset on current')).toBeInTheDocument();
    vi.mocked(invokeListRemoteDirectory).mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }));

    await waitFor(() => {
      expect(vi.mocked(invokeListRemoteDirectory)).toHaveBeenCalledWith(
        expect.objectContaining({ path: '/home/tester' }),
      );
    });
  });

  it('steps back two entries when Back is clicked twice rapidly while the first load is in flight', async () => {
    let resolveBackToB!: (listing: { path: string; entries: Array<{ path: string; name: string; kind: 'directory' }> }) => void;
    let delayB = false;

    vi.mocked(invokeListLocalDirectory).mockImplementation((target?: string) => {
      if (!target || target === '/a') {
        return Promise.resolve({
          path: '/a',
          entries: [{ path: '/a/b', name: 'b', kind: 'directory' as const }],
        });
      }
      if (target === '/a/b') {
        if (delayB) {
          return new Promise((resolve) => {
            resolveBackToB = resolve;
          });
        }
        return Promise.resolve({
          path: '/a/b',
          entries: [{ path: '/a/b/c', name: 'c', kind: 'directory' as const }],
        });
      }
      return Promise.resolve({ path: target, entries: [] });
    });

    createConnection();

    function ConnectedLocalPane() {
      const current = useSftpStore((state) => state.connections[0]!);
      return (
        <SftpPane
          connection={current}
          side="local"
          actions={createMockActions()}
          selectedPaths={new Set()}
          onSelectedPathsChange={vi.fn()}
        />
      );
    }

    render(<ConnectedLocalPane />);
    expect(await screen.findByTestId('entry-b')).toBeInTheDocument();

    fireEvent.doubleClick(screen.getByTestId('entry-b'));
    expect(await screen.findByTestId('entry-c')).toBeInTheDocument();

    fireEvent.doubleClick(screen.getByTestId('entry-c'));
    await waitFor(() => {
      expect(useSftpStore.getState().connections[0]!.localPath).toBe('/a/b/c');
    });

    delayB = true;
    vi.mocked(invokeListLocalDirectory).mockClear();
    const backButton = screen.getByRole('button', { name: 'sftp.nav.back' });
    fireEvent.click(backButton);
    await waitFor(() => {
      expect(vi.mocked(invokeListLocalDirectory)).toHaveBeenCalledWith('/a/b');
    });
    fireEvent.click(backButton);

    expect(await screen.findByTestId('entry-b')).toBeInTheDocument();
    expect(useSftpStore.getState().connections[0]!.localPath).toBe('/a');
    expect(vi.mocked(invokeListLocalDirectory)).toHaveBeenCalledWith('/a');

    // Late resolution of the superseded /a/b load must not clobber /a.
    act(() => {
      resolveBackToB?.({ path: '/a/b', entries: [{ path: '/a/b/c', name: 'c', kind: 'directory' as const }] });
    });
    await waitFor(() => {
      expect(useSftpStore.getState().connections[0]!.localPath).toBe('/a');
    });
  });

  it('spins the refresh icon only during manual refresh and stops on completion or navigation', async () => {
    const connection = createConnection();
    connection.remotePath = '/srv/app';
    connection.remoteEntries = [
      { path: '/srv/app/logs', name: 'logs', kind: 'directory' },
    ];
    connection.remoteLoading = true;
    useSftpStore.setState({ connections: [connection], activeConnectionId: connection.id });

    let resolveFirstRefresh!: () => void;
    let resolveShortcutRefresh!: () => void;
    const actions = createMockActions();
    actions.onRefresh = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        resolveFirstRefresh = resolve;
      }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        resolveShortcutRefresh = resolve;
      }));

    vi.mocked(invokeListRemoteDirectory).mockResolvedValue({
      path: '/srv/app/logs',
      entries: [],
    });

    render(
      <SftpPane
        connection={connection}
        side="remote"
        active
        actions={actions}
        selectedPaths={new Set()}
        onSelectedPathsChange={vi.fn()}
      />,
    );

    const refreshButton = screen.getByRole('button', { name: 'common.refresh' });
    expect(refreshButton.querySelector('svg')).not.toHaveClass('animate-spin');

    fireEvent.click(refreshButton);
    expect(refreshButton.querySelector('svg')).toHaveClass('animate-spin');

    await act(async () => {
      resolveFirstRefresh();
      await Promise.resolve();
    });
    expect(refreshButton.querySelector('svg')).not.toHaveClass('animate-spin');

    act(() => {
      document.dispatchEvent(new Event('shellspan:sftp-refresh'));
    });
    expect(refreshButton.querySelector('svg')).toHaveClass('animate-spin');

    fireEvent.doubleClick(screen.getByTestId('entry-logs'));
    expect(refreshButton.querySelector('svg')).not.toHaveClass('animate-spin');

    await act(async () => {
      resolveShortcutRefresh();
      await Promise.resolve();
    });
    expect(refreshButton.querySelector('svg')).not.toHaveClass('animate-spin');
  });

  it('limits batch Select All and bulk actions to entries matching the active search filter', () => {
    const connection = createConnection();
    connection.localPath = '/Users/dev';
    connection.localEntries = [
      { path: '/Users/dev/important.db', name: 'important.db', kind: 'file', size: 100 },
      { path: '/Users/dev/tmp-1.log', name: 'tmp-1.log', kind: 'file', size: 10 },
      { path: '/Users/dev/tmp-2.log', name: 'tmp-2.log', kind: 'file', size: 20 },
    ];
    connection.localPane.batchMode = true;
    const onSelectedPathsChange = vi.fn();

    render(
      <SftpPane
        connection={connection}
        side="local"
        active
        actions={createMockActions()}
        selectedPaths={new Set(['/Users/dev/important.db', '/Users/dev/tmp-1.log'])}
        onSelectedPathsChange={onSelectedPathsChange}
      />,
    );

    // Open search and filter down to `tmp`.
    act(() => {
      document.dispatchEvent(new Event('shellspan:find-sftp'));
    });
    const searchInput = screen.getByPlaceholderText('sftp.filter');
    fireEvent.change(searchInput, { target: { value: 'tmp' } });

    // Only the 1 visible selected entry (`tmp-1.log`) should count, not hidden `important.db`.
    expect(screen.getByText('sftp.selection.selectedCount')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'sftp.selection.selectAll' }));
    expect(onSelectedPathsChange).toHaveBeenCalledWith(
      new Set(['/Users/dev/tmp-1.log', '/Users/dev/tmp-2.log']),
    );
  });
});
