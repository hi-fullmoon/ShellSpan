import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { TerminalContentMenu } from '../terminal-content-menu';
import { terminalRegistry } from '../registry/terminal-registry';
import { agentTerminalLeaseState } from '../agent-terminal-lease-state';
import { useAiDraftStore } from '@/stores/aiDraftStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useProfileStore } from '@/stores/profileStore';
import { useToastStore } from '@/stores/toastStore';

const {
  mockReconnect,
  mockExportTerminalBuffer,
  mockRevealPath,
  mockStartTerminalRecording,
  mockStopTerminalRecording,
} = vi.hoisted(() => ({
  mockReconnect: vi.fn(),
  mockExportTerminalBuffer: vi.fn(),
  mockRevealPath: vi.fn(),
  mockStartTerminalRecording: vi.fn(),
  mockStopTerminalRecording: vi.fn(),
}));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

vi.mock('@/hooks/useReconnectSession', () => ({
  useReconnectSession: () => mockReconnect,
}));

vi.mock('@/lib/ipc/tauri', async (importActual) => ({
  ...await importActual<typeof import('@/lib/ipc/tauri')>(),
  isTauriRuntime: () => false,
  invokeExportTerminalBuffer: mockExportTerminalBuffer,
  invokeRevealPath: mockRevealPath,
  invokeStartTerminalRecording: mockStartTerminalRecording,
  invokeStopTerminalRecording: mockStopTerminalRecording,
  invokeGetSessionStatus: vi.fn().mockResolvedValue({ sessionId: 's1', status: 'connected' }),
  invokeMarkSessionReady: vi.fn().mockResolvedValue(undefined),
  invokeResizeSession: vi.fn().mockResolvedValue(undefined),
  listenToSshData: vi.fn().mockResolvedValue(() => {}),
  listenToSshStatus: vi.fn().mockResolvedValue(() => {}),
  listenToSshClosed: vi.fn().mockResolvedValue(() => {}),
}));

const initialTerminal = useTerminalStore.getState();
const initialProfile = useProfileStore.getState();

describe('TerminalContentMenu reconnect', () => {
  beforeEach(() => {
    useTerminalStore.setState(initialTerminal, true);
    useProfileStore.setState(initialProfile, true);
    useToastStore.setState({ toasts: [] });
    agentTerminalLeaseState.clearAll();
    terminalRegistry.disposeAll();
    mockReconnect.mockReset();
    mockExportTerminalBuffer.mockReset();
    mockRevealPath.mockReset().mockResolvedValue(undefined);
    mockStartTerminalRecording.mockReset();
    mockStopTerminalRecording.mockReset();
    useProfileStore.setState({
      profiles: [{
        id: 'p1',
        name: 'Prod',
        host: '8.216.9.10',
        port: 22,
        username: 'root',
        authMethod: 'password',
        createdAt: 0,
        updatedAt: 0,
      }],
    });
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'Prod', host: '8.216.9.10', port: 22, username: 'root' },
      'p1',
    );
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
  });

  afterEach(() => {
    cleanup();
    terminalRegistry.disposeAll();
    agentTerminalLeaseState.clearAll();
    useTerminalStore.setState(initialTerminal, true);
    useProfileStore.setState(initialProfile, true);
  });

  it('shows reconnect while connected and triggers fresh reconnect immediately when no Agent task is active', () => {
    const controller = terminalRegistry.create('s1', vi.fn(), vi.fn(), () => 'connected', vi.fn());
    const session = useTerminalStore.getState().sessions[0] ?? null;

    render(
      <TerminalContentMenu session={session} terminal={controller.terminal} onPaste={vi.fn()} onSearch={vi.fn()}>
        <div data-testid="terminal-surface">surface</div>
      </TerminalContentMenu>,
    );

    fireEvent.contextMenu(screen.getByTestId('terminal-surface'));
    const item = screen.getByRole('menuitem', { name: 'terminal.menu.reconnect' });
    expect(item).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(item);

    expect(mockReconnect).toHaveBeenCalledWith('s1', false, { resetBuffer: true });
  });

  it('requires confirmation before reconnecting when an Agent task owns the terminal', () => {
    const controller = terminalRegistry.create('s1', vi.fn(), vi.fn(), () => 'connected', vi.fn());
    const session = useTerminalStore.getState().sessions[0] ?? null;
    agentTerminalLeaseState.set({
      sessionId: 's1',
      agentSessionId: 'agent-1',
      taskId: 'task-1',
      operationId: 'op-1',
      acquiredAtUnixMs: 1,
      state: 'acquired',
      terminalOwned: true,
      inputBlocked: true,
      takeoverRequested: false,
      takeoverFailed: false,
      requestTakeover: vi.fn(),
    });

    render(
      <TerminalContentMenu session={session} terminal={controller.terminal} onPaste={vi.fn()} onSearch={vi.fn()}>
        <div data-testid="terminal-surface">surface</div>
      </TerminalContentMenu>,
    );

    fireEvent.contextMenu(screen.getByTestId('terminal-surface'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'terminal.menu.reconnect' }));

    expect(mockReconnect).not.toHaveBeenCalled();
    expect(screen.getByText('terminal.menu.reconnectConfirmTitle')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'terminal.menu.reconnect' }));
    expect(mockReconnect).toHaveBeenCalledWith('s1', false, { resetBuffer: true });
  });

  it('exposes direct export and session log items without submenu and offers reveal action after export', async () => {
    const controller = terminalRegistry.create('s1', vi.fn(), vi.fn(), () => 'connected', vi.fn());
    const session = useTerminalStore.getState().sessions[0] ?? null;
    mockExportTerminalBuffer.mockResolvedValue('/tmp/shellspan-terminal.txt');

    render(
      <TerminalContentMenu session={session} terminal={controller.terminal} onPaste={vi.fn()} onSearch={vi.fn()}>
        <div data-testid="terminal-surface">surface</div>
      </TerminalContentMenu>,
    );

    fireEvent.contextMenu(screen.getByTestId('terminal-surface'));
    const exportItem = screen.getByRole('menuitem', { name: 'terminal.recording.exportText' });
    expect(screen.getByRole('menuitem', { name: 'terminal.recording.startLog' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'terminal.recording.exportAnsi' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'terminal.recording.startCast' })).not.toBeInTheDocument();

    fireEvent.click(exportItem);

    await waitFor(() => {
      expect(mockExportTerminalBuffer).toHaveBeenCalledWith('text', expect.any(String));
    });
    await waitFor(() => {
      expect(useToastStore.getState().toasts).toHaveLength(1);
    });
    const toast = useToastStore.getState().toasts[0];
    expect(toast?.message).toBe('terminal.recording.exported');
    expect(toast?.action?.label).toBe('terminal.recording.reveal');
    toast?.action?.onClick();
    expect(mockRevealPath).toHaveBeenCalledWith('/tmp/shellspan-terminal.txt');
  });

  it('shows stop recording in the context menu while a recording is active', async () => {
    const controller = terminalRegistry.create('s1', vi.fn(), vi.fn(), () => 'connected', vi.fn());
    useTerminalStore.getState().setRecording('s1', {
      path: '/tmp/shellspan-recording.cast',
      active: true,
      droppedFrames: 0,
    });
    const session = useTerminalStore.getState().sessions[0] ?? null;
    mockStopTerminalRecording.mockResolvedValue({
      path: '/tmp/shellspan-recording.cast',
      active: false,
      droppedFrames: 0,
    });

    render(
      <TerminalContentMenu session={session} terminal={controller.terminal} onPaste={vi.fn()} onSearch={vi.fn()}>
        <div data-testid="terminal-surface">surface</div>
      </TerminalContentMenu>,
    );

    fireEvent.contextMenu(screen.getByTestId('terminal-surface'));
    expect(screen.queryByRole('menuitem', { name: 'terminal.recording.startLog' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'terminal.recording.stop' }));

    await waitFor(() => {
      expect(mockStopTerminalRecording).toHaveBeenCalledWith('s1');
    });
    expect(useTerminalStore.getState().sessions[0]?.recording).toBeUndefined();
  });

  it('routes Send-to-AI from context menu to focus-project and restores maximized right pane in Focus project lane', () => {
    const controller = terminalRegistry.create('s1', vi.fn(), vi.fn(), () => 'connected', vi.fn());
    vi.spyOn(controller.terminal, 'hasSelection').mockReturnValue(true);
    vi.spyOn(controller.terminal, 'getSelection').mockReturnValue('fatal: merge conflict');
    const session = useTerminalStore.getState().sessions[0] ?? null;

    useAiDraftStore.setState({ terminalInsertions: {} });
    useAgentWorkspaceStore.setState({
      enabled: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneMaximized: true,
      targetSessionId: 's1',
    });

    render(
      <TerminalContentMenu session={session} terminal={controller.terminal} onPaste={vi.fn()} onSearch={vi.fn()}>
        <div data-testid="terminal-surface">surface</div>
      </TerminalContentMenu>,
    );

    fireEvent.contextMenu(screen.getByTestId('terminal-surface'));
    fireEvent.click(screen.getByRole('menuitem', { name: /terminal\.menu\.sendAi/ }));

    expect(useAiDraftStore.getState().terminalInsertions['agent-workspace-project']).toContain('fatal: merge conflict');
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(false);
    useAgentWorkspaceStore.setState({ enabled: false, rightPaneMaximized: false });
  });
});
