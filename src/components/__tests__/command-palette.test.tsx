import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CommandPalette,
  buildCommandPaletteItems,
  findEnabledItemIndex,
  loadCommandPaletteBookmarks,
  type CommandPaletteItem,
} from '@/components/command-palette';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { usePortForwardStore } from '@/stores/portForwardStore';
import { useProfileStore } from '@/stores/profileStore';
import { useSftpStore, type SftpConnection } from '@/stores/sftpStore';
import { useTerminalStore } from '@/stores/terminalStore';
import type { ConnectionProfile, SftpBookmarkRow } from '@/types';

const { invokeListSftpBookmarks } = vi.hoisted(() => ({
  invokeListSftpBookmarks: vi.fn().mockResolvedValue([]),
}));

vi.mock('@/lib/ipc/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ipc/tauri')>()),
  invokeListSftpBookmarks,
}));

const profile: ConnectionProfile = {
  id: 'profile-1',
  name: 'Production API',
  host: 'api.example.test',
  port: 22,
  username: 'deploy',
  authMethod: 'password',
  portForwards: [{
    id: 'forward-1',
    name: 'Database',
    kind: 'local',
    localPort: 15432,
    remoteHost: '127.0.0.1',
    remotePort: 5432,
    autoStart: false,
  }],
  createdAt: 1,
  updatedAt: 1,
};

const terminalSession = {
  sessionId: 'session-1',
  title: 'API shell',
  manualTitle: 'API shell',
  host: 'api.example.test',
  port: 22,
  username: 'deploy',
  status: 'connected' as const,
  profileId: profile.id,
};

function buildOptions(
  overrides: Partial<Parameters<typeof buildCommandPaletteItems>[0]> = {},
): Parameters<typeof buildCommandPaletteItems>[0] {
  return {
    profiles: [profile],
    terminalSessions: [terminalSession],
    activeTerminalSessionId: terminalSession.sessionId,
    sftpConnections: [],
    bookmarks: [],
    portForwardRuntimes: [],
    label: (key) => key,
    navigate: vi.fn(),
    openSettings: vi.fn(),
    connect: vi.fn(),
    openHostTool: vi.fn(),
    switchTerminal: vi.fn(),
    switchSftp: vi.fn(),
    openBookmark: vi.fn(),
    splitTerminal: vi.fn(),
    startForward: vi.fn(),
    ...overrides,
  };
}

describe('CommandPalette', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    invokeListSftpBookmarks.mockResolvedValue([]);
    await initI18n('en-US');
    useAppStore.setState({
      locale: 'en-US',
      activeSection: 'workbench',
      activeWorkbenchTab: 'connections',
      activeSettingsSection: 'general',
    });
    useProfileStore.setState({ profiles: [profile], initialized: true });
    useTerminalStore.setState({
      sessions: [terminalSession],
      activeSessionId: null,
    });
    useSftpStore.setState({ connections: [], activeConnectionId: null });
    usePortForwardStore.setState({ runtimes: [], initialized: true });
  });

  it('builds every roadmap action family without losing its host target', () => {
    const connect = vi.fn();
    const openBookmark = vi.fn();
    const startForward = vi.fn();
    const bookmark: SftpBookmarkRow = {
      id: 'bookmark-1',
      host: profile.host,
      port: profile.port,
      username: profile.username,
      path: '/var/log/api',
      side: 'remote',
      createdAt: 1,
    };
    const sftpConnection = {
      id: 'sftp-1',
      title: 'Omega browser',
      connection: {
        host: profile.host,
        port: profile.port,
        username: profile.username,
        authMethod: profile.authMethod,
      },
    } as SftpConnection;
    const items = buildCommandPaletteItems(buildOptions({
      terminalSessions: [terminalSession, { ...terminalSession, sessionId: 'session-2' }],
      sftpConnections: [sftpConnection],
      bookmarks: [{ profileId: profile.id, bookmark }],
      connect,
      openBookmark,
      startForward,
    }));

    items.find((item) => item.id === 'profile-sftp-profile-1')?.run();
    items.find((item) => item.id === 'bookmark-profile-1-bookmark-1')?.run();
    items.find((item) => item.id === 'forward-profile-1-forward-1')?.run();

    expect(connect).toHaveBeenCalledWith('profile-1', 'sftp');
    expect(openBookmark).toHaveBeenCalledWith(profile, bookmark);
    expect(startForward).toHaveBeenCalledWith(profile, 'forward-1');
    expect(items.map((item) => item.group)).toEqual(expect.arrayContaining([
      'navigation',
      'connection',
      'session',
      'bookmark',
      'forward',
      'settings',
    ]));
    expect(items.some((item) => item.id === 'navigation-runbooks')).toBe(false);
    expect(items.some((item) => item.id === 'navigation-deployments')).toBe(false);
  });

  it('does not expose removed host quick action entries', () => {
    const items = buildCommandPaletteItems(buildOptions());

    expect(items.some((item) => item.id === 'navigation-quickActions')).toBe(false);
    expect(items.some((item) => item.id.startsWith('profile-quick-actions-'))).toBe(false);
    expect(items.some((item) => item.id.startsWith('quick-action-'))).toBe(false);
  });

  it('hides global and host-specific deployment entries', () => {
    const navigate = vi.fn();
    const openHostTool = vi.fn();
    const items = buildCommandPaletteItems(buildOptions({ navigate, openHostTool }));

    expect(items.find((item) => item.id === 'navigation-deployments')).toBeUndefined();
    expect(items.find((item) => item.id === 'profile-deployments-profile-1')).toBeUndefined();
  });


  it('deduplicates bookmark loads by endpoint and retains a usable profile target', async () => {
    invokeListSftpBookmarks.mockResolvedValueOnce([{
      id: 'bookmark-1',
      host: profile.host,
      port: profile.port,
      username: profile.username,
      path: '/srv/api',
      side: 'remote',
      createdAt: 1,
    }]);

    const loaded = await loadCommandPaletteBookmarks([
      profile,
      { ...profile, id: 'profile-2', name: 'Same endpoint' },
    ]);

    expect(invokeListSftpBookmarks).toHaveBeenCalledOnce();
    expect(loaded).toEqual([
      expect.objectContaining({ profileId: 'profile-1' }),
      expect.objectContaining({ profileId: 'profile-2' }),
    ]);
  });

  it('skips disabled rows by keyboard', () => {
    const keyboardItems = [
      { id: 'enabled-1', disabled: false },
      { id: 'disabled', disabled: true },
      { id: 'enabled-2', disabled: false },
    ] as CommandPaletteItem[];
    expect(findEnabledItemIndex(keyboardItems, 0, 1)).toBe(2);
    expect(findEnabledItemIndex(keyboardItems, 2, -1)).toBe(0);
  });

  it('opens from the global event, filters by host, and dispatches the selected action', async () => {
    const connectListener = vi.fn();
    document.addEventListener('shellspan:connect-profile', connectListener);
    render(<CommandPalette />);

    act(() => document.dispatchEvent(new Event('shellspan:open-command-palette')));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'api.example sftp' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(connectListener).toHaveBeenCalledOnce());
    const event = connectListener.mock.calls[0][0] as CustomEvent;
    expect(event.detail).toEqual({ profileId: 'profile-1', target: 'sftp' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    document.removeEventListener('shellspan:connect-profile', connectListener);
  });

  it('matches the shared quick-picker dialog structure without a footer separator', () => {
    render(<CommandPalette />);

    act(() => document.dispatchEvent(new Event('shellspan:open-command-palette')));

    const dialog = screen.getByRole('dialog');
    const header = dialog.querySelector('[data-slot="dialog-header"]');
    const footer = dialog.querySelector('[data-slot="dialog-footer"]');
    const scrollArea = dialog.querySelector('[data-slot="scroll-area"]');
    const input = screen.getByRole('textbox');

    expect(dialog).toHaveClass('h-[76vh]', 'max-h-[76vh]', 'flex-col', 'overflow-hidden');
    expect(header).toHaveClass('shrink-0');
    expect(header).not.toHaveClass('sr-only');
    expect(input.parentElement).toHaveClass('h-10');
    expect(scrollArea).toHaveClass('min-h-0', 'flex-1');
    expect(footer).toHaveClass('shrink-0');
    const separators = dialog.querySelectorAll('[data-slot="separator"]');
    expect(separators).toHaveLength(1);
    expect(separators[0]).toHaveClass('data-horizontal:border-border/65');
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('loads and searches saved bookmarks across profiles when opened', async () => {
    invokeListSftpBookmarks.mockResolvedValueOnce([{
      id: 'bookmark-1',
      host: profile.host,
      port: profile.port,
      username: profile.username,
      path: '/var/log/api',
      label: 'API logs',
      side: 'remote',
      createdAt: 1,
    }]);
    render(<CommandPalette />);

    act(() => document.dispatchEvent(new Event('shellspan:open-command-palette')));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'API logs' } });

    await waitFor(() => {
      expect(screen.getByText(/API logs/)).toBeInTheDocument();
    });
  });

  it('switches to existing terminal and SFTP sessions', async () => {
    const sftpConnection = {
      id: 'sftp-1',
      title: 'Omega browser',
      connection: {
        host: profile.host,
        port: profile.port,
        username: profile.username,
        authMethod: profile.authMethod,
      },
    } as SftpConnection;
    useSftpStore.setState({ connections: [sftpConnection], activeConnectionId: null });
    render(<CommandPalette />);

    act(() => document.dispatchEvent(new Event('shellspan:open-command-palette')));
    let input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'API shell' } });
    expect(screen.getByRole('button', { name: /API shell/ })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(useTerminalStore.getState().activeSessionId).toBe('session-1'));
    expect(useAppStore.getState().activeSection).toBe('terminal');

    act(() => document.dispatchEvent(new Event('shellspan:open-command-palette')));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Omega browser' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(useSftpStore.getState().activeConnectionId).toBe('sftp-1'));
    expect(useAppStore.getState().activeSection).toBe('sftp');
  });

  it('opens the exact settings section selected from search', async () => {
    useAppStore.setState({ activeSection: 'terminal' });
    render(<CommandPalette />);
    act(() => document.dispatchEvent(new Event('shellspan:open-command-palette')));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Keyboard shortcuts' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(useAppStore.getState()).toMatchObject({
        activeSection: 'terminal',
        activeSettingsSection: 'shortcuts',
        settingsDialogOpen: true,
      });
    });
  });

  it('exposes ANSI export and asciinema recording commands for the active terminal', () => {
    const exportTerminal = vi.fn();
    const changeTerminalRecording = vi.fn();
    const items = buildCommandPaletteItems(buildOptions({
      exportTerminal,
      changeTerminalRecording,
    }));

    const ansiItem = items.find((item) => item.id === 'terminal-export-ansi');
    const castItem = items.find((item) => item.id === 'terminal-recording-cast');
    expect(ansiItem?.disabled).toBeFalsy();
    expect(castItem?.disabled).toBeFalsy();

    ansiItem?.run();
    castItem?.run();
    expect(exportTerminal).toHaveBeenCalledWith(terminalSession.sessionId, 'ansi');
    expect(changeTerminalRecording).toHaveBeenCalledWith(terminalSession.sessionId, 'asciinema-v2');

    const disconnectedItems = buildCommandPaletteItems(buildOptions({
      terminalSessions: [{ ...terminalSession, status: 'disconnected' }],
    }));
    const disconnectedCast = disconnectedItems.find((item) => item.id === 'terminal-recording-cast');
    expect(disconnectedCast?.disabled).toBe(true);
    expect(disconnectedCast?.disabledReason).toBe('terminal.recording.requiresConnection');

    const recordingItems = buildCommandPaletteItems(buildOptions({
      terminalSessions: [{
        ...terminalSession,
        recording: { path: '/tmp/demo.cast', active: false, droppedFrames: 0 },
      }],
      changeTerminalRecording,
    }));
    expect(recordingItems.find((item) => item.id === 'terminal-recording-cast')).toBeUndefined();
    const stopItem = recordingItems.find((item) => item.id === 'terminal-recording-stop');
    stopItem?.run();
    expect(changeTerminalRecording).toHaveBeenCalledWith(terminalSession.sessionId);
  });

  it('top-aligns leading icons with the first line of command rows', () => {
    useTerminalStore.setState({
      sessions: [terminalSession],
      activeSessionId: terminalSession.sessionId,
    });
    render(<CommandPalette />);

    act(() => document.dispatchEvent(new Event('shellspan:open-command-palette')));
    const detailRow = screen.getByRole('button', { name: /ANSI/ });
    const icon = detailRow.querySelector('[data-icon="inline-start"]');

    expect(detailRow).toHaveClass('items-start', 'gap-1');
    expect(icon).toHaveClass('mt-0.5');
  });

  it('moves selection with Ctrl+J/K and Ctrl+N/P and scrolls the active item into view', () => {
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      render(<CommandPalette />);

      act(() => document.dispatchEvent(new Event('shellspan:open-command-palette')));
      const dialog = screen.getByRole('dialog');
      const input = screen.getByRole('textbox');
      const rows = Array.from(dialog.querySelectorAll<HTMLElement>('[data-command-index]'));

      expect(rows[0]).toHaveClass('bg-accent');
      expect(rows[0].textContent).toContain('↵');
      expect(rows[1]).not.toHaveClass('bg-accent');

      fireEvent.keyDown(input, { key: 'j', ctrlKey: true });
      expect(rows[0]).not.toHaveClass('bg-accent');
      expect(rows[1]).toHaveClass('bg-accent');
      expect(rows[1].textContent).toContain('↵');
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' });

      fireEvent.keyDown(input, { key: 'n', ctrlKey: true });
      expect(rows[2]).toHaveClass('bg-accent');

      fireEvent.keyDown(input, { key: 'j', ctrlKey: true, shiftKey: true });
      expect(rows[2]).toHaveClass('bg-accent');

      fireEvent.keyDown(input, { key: 'p', ctrlKey: true });
      expect(rows[1]).toHaveClass('bg-accent');

      fireEvent.keyDown(input, { key: 'k', ctrlKey: true });
      expect(rows[0]).toHaveClass('bg-accent');
      expect(rows[1]).not.toHaveClass('bg-accent');
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('keeps a single highlight and ignores stationary-pointer mousemove when navigating with Ctrl+N', () => {
    render(<CommandPalette />);

    act(() => document.dispatchEvent(new Event('shellspan:open-command-palette')));
    const dialog = screen.getByRole('dialog');
    const input = screen.getByRole('textbox');
    const rows = Array.from(dialog.querySelectorAll<HTMLElement>('[data-command-index]'));

    expect(rows[0]).not.toHaveClass('hover:bg-accent');
    expect(rows[1]).not.toHaveClass('hover:bg-accent');

    fireEvent.mouseMove(rows[1], { clientX: 240, clientY: 320 });
    expect(rows[1]).toHaveClass('bg-accent');
    expect(rows[1].textContent).toContain('↵');
    expect(rows[0]).not.toHaveClass('bg-accent');

    fireEvent.keyDown(input, { key: 'n', ctrlKey: true });
    expect(rows[1]).not.toHaveClass('bg-accent');
    expect(rows[2]).toHaveClass('bg-accent');
    expect(rows[2].textContent).toContain('↵');

    // Scroll-induced synthetic mousemove at the same stationary coordinates must not steal selection back
    fireEvent.mouseMove(rows[1], { clientX: 240, clientY: 320 });
    expect(rows[2]).toHaveClass('bg-accent');
    expect(rows[1]).not.toHaveClass('bg-accent');

    // Genuine pointer movement transfers selection to the hovered row
    fireEvent.mouseMove(rows[0], { clientX: 245, clientY: 280 });
    expect(rows[0]).toHaveClass('bg-accent');
    expect(rows[0].textContent).toContain('↵');
    expect(rows[2]).not.toHaveClass('bg-accent');
  });

  it('ignores the first synthetic mousemove after opening directly into keyboard navigation', () => {
    render(<CommandPalette />);

    act(() => document.dispatchEvent(new Event('shellspan:open-command-palette')));
    const dialog = screen.getByRole('dialog');
    const input = screen.getByRole('textbox');
    const rows = Array.from(dialog.querySelectorAll<HTMLElement>('[data-command-index]'));

    fireEvent.keyDown(input, { key: 'n', ctrlKey: true });
    expect(rows[1]).toHaveClass('bg-accent');

    fireEvent.mouseMove(rows[3], { clientX: 200, clientY: 360 });
    expect(rows[1]).toHaveClass('bg-accent');
    expect(rows[3]).not.toHaveClass('bg-accent');

    fireEvent.mouseMove(rows[3], { clientX: 200, clientY: 360 });
    expect(rows[1]).toHaveClass('bg-accent');

    fireEvent.mouseMove(rows[3], { clientX: 204, clientY: 360 });
    expect(rows[3]).toHaveClass('bg-accent');
    expect(rows[1]).not.toHaveClass('bg-accent');
  });

  it('registers AI quick actions and executes toggle panel, new session, and focus mode', () => {
    const toggleAiPanel = vi.fn();
    const newAiSession = vi.fn();
    const toggleAgentWorkspace = vi.fn();
    const items = buildCommandPaletteItems(buildOptions({
      agentWorkspaceEnabled: false,
      toggleAiPanel,
      newAiSession,
      toggleAgentWorkspace,
    }));

    const toggleItem = items.find((item) => item.id === 'ai-toggle-panel');
    const newItem = items.find((item) => item.id === 'ai-new-session');
    const focusItem = items.find((item) => item.id === 'ai-toggle-agent-workspace');

    expect(toggleItem?.label).toBe('commandPalette.action.toggleAiPanel');
    expect(newItem?.label).toBe('commandPalette.action.newAiSession');
    expect(focusItem?.label).toBe('commandPalette.action.enterAgentWorkspace');

    toggleItem?.run();
    newItem?.run();
    focusItem?.run();

    expect(toggleAiPanel).toHaveBeenCalledTimes(1);
    expect(newAiSession).toHaveBeenCalledTimes(1);
    expect(toggleAgentWorkspace).toHaveBeenCalledTimes(1);

    const exitFocusItems = buildCommandPaletteItems(buildOptions({ agentWorkspaceEnabled: true }));
    expect(exitFocusItems.find((item) => item.id === 'ai-toggle-agent-workspace')?.label)
      .toBe('commandPalette.action.exitAgentWorkspace');
    expect(items.find((item) => item.id === 'ai-toggle-agent-workspace-sidebar')).toBeUndefined();

    const toggleAgentWorkspaceSidebar = vi.fn();
    const sidebarFocusItems = buildCommandPaletteItems(buildOptions({
      agentWorkspaceEnabled: true,
      toggleAgentWorkspaceSidebar,
    }));
    const sidebarItem = sidebarFocusItems.find((item) => item.id === 'ai-toggle-agent-workspace-sidebar');
    expect(sidebarItem?.label).toBe('commandPalette.action.toggleAgentWorkspaceSidebar');
    sidebarItem?.run();
    expect(toggleAgentWorkspaceSidebar).toHaveBeenCalledTimes(1);

    const hiddenFocusItems = buildCommandPaletteItems(buildOptions({
      agentWorkspaceEnabled: false,
      showAgentWorkspace: false,
    }));
    expect(hiddenFocusItems.find((item) => item.id === 'ai-toggle-agent-workspace')).toBeUndefined();

    const escapeFocusItems = buildCommandPaletteItems(buildOptions({
      agentWorkspaceEnabled: true,
      showAgentWorkspace: false,
    }));
    expect(escapeFocusItems.find((item) => item.id === 'ai-toggle-agent-workspace')?.label)
      .toBe('commandPalette.action.exitAgentWorkspace');
  });

  it('opens the AI panel and queues a scoped new session request from the rendered CommandPalette', async () => {
    useAiPanelStore.setState({
      panelOpenBySection: { workbench: false, terminal: false },
      pendingNewSessionScope: null,
    });
    useAgentWorkspaceStore.setState({ enabled: false });

    render(<CommandPalette defaultOpen />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'New AI conversation' } });
    fireEvent.click(screen.getByText('New AI conversation'));

    await waitFor(() => {
      expect(useAiPanelStore.getState().panelOpenBySection.workbench).toBe(true);
      expect(useAiPanelStore.getState().pendingNewSessionScope).toBe('workbench');
    });
  });

  it('stays in Focus mode and toggles the companion right pane when toggling AI panel in Focus mode', async () => {
    useAiPanelStore.setState({
      panelOpenBySection: { workbench: false, terminal: false },
      pendingNewSessionScope: null,
    });
    useAgentWorkspaceStore.setState({
      enabled: true,
      activeLane: 'project',
      terminalOpen: true,
      terminalOpenByLane: { project: true, terminal: true },
      rightPaneTab: 'changes',
      rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
      companionTabs: [{ id: 'changes', kind: 'changes' }],
      activeCompanionTabId: 'changes',
    });

    render(<CommandPalette defaultOpen />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Toggle AI assistant panel' } });
    fireEvent.click(screen.getByText('Toggle AI assistant panel'));

    await waitFor(() => {
      expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);
    });

    useAgentWorkspaceStore.getState().setRightPaneOpen(true);
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('changes');
  });
});
