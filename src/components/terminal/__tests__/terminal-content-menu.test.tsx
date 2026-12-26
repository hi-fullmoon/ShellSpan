import { describe, expect, it, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { enableRealCanvas } from '@/tests/real-canvas';
import { TerminalContentMenu } from '../terminal-content-menu';
import { terminalRegistry } from '../registry/terminal-registry';
import { agentTerminalLeaseState } from '../agent-terminal-lease-state';
import { createTerminalCommandBlocks, type TerminalCommandBlocks } from '@/lib/terminal/terminal-command-blocks';
import { useAiDraftStore } from '@/stores/aiDraftStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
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
  mockCommandTracker,
} = vi.hoisted(() => ({
  mockReconnect: vi.fn(),
  mockExportTerminalBuffer: vi.fn(),
  mockRevealPath: vi.fn(),
  mockStartTerminalRecording: vi.fn(),
  mockStopTerminalRecording: vi.fn(),
  mockCommandTracker: { current: undefined as TerminalCommandBlocks | undefined },
}));

vi.mock('../terminal-command-activity', () => ({
  terminalCommandTracker: () => mockCommandTracker.current,
}));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, values?: Record<string, string | number>) => (
      values ? `${key}:${JSON.stringify(values)}` : key
    ),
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
  beforeAll(enableRealCanvas);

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
    mockCommandTracker.current?.dispose();
    mockCommandTracker.current = undefined;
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
    mockCommandTracker.current?.dispose();
    mockCommandTracker.current = undefined;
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

  it('copies full command output and sends failed command output to AI from the context menu on any row in the block', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    useAiDraftStore.setState({ terminalInsertions: {} });
    useAiPanelStore.setState({ panelOpenBySection: { terminal: false, workbench: false } });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const controller = terminalRegistry.create('s1', vi.fn(), vi.fn(), () => 'connected', vi.fn());
    controller.terminal.open(host);
    const screenEl = controller.terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;
    Object.defineProperty(screenEl, 'clientHeight', { configurable: true, value: 480 });
    vi.spyOn(screenEl, 'getBoundingClientRect').mockReturnValue({
      x: 12,
      y: 0,
      top: 0,
      left: 12,
      width: 640,
      height: 480,
      right: 652,
      bottom: 480,
      toJSON() { return {}; },
    } as DOMRect);

    const tracker = createTerminalCommandBlocks(controller.terminal);
    mockCommandTracker.current = tracker;
    await new Promise<void>((resolve) => {
      controller.terminal.write(
        '\u001b]133;A\u0007$ cat missing\r\n\u001b]133;C;ShellSpan=2\u0007No such file\r\n\u001b]133;D;2;ShellSpan=2\u0007',
        resolve,
      );
    });
    tracker.update({
      sessionId: 's1',
      terminalSessionId: 'ts1',
      terminalGeneration: 1,
      commandId: 2,
      phase: 'completed',
      startedAt: 1,
      exitCode: 2,
      durationMs: 250,
      cwd: '/srv',
    });

    const session = useTerminalStore.getState().sessions[0] ?? null;
    try {
      render(
        <TerminalContentMenu session={session} terminal={controller.terminal} onPaste={vi.fn()} onSearch={vi.fn()}>
          <div data-testid="terminal-surface">surface</div>
        </TerminalContentMenu>,
      );

      // Right-click on row 1 ("No such file" output row) — including inside the left gutter (clientX=4).
      fireEvent.contextMenu(screen.getByTestId('terminal-surface'), { clientX: 4, clientY: 25 });
      const label = screen.getByText('terminal.commandBlock.result:{"code":2,"seconds":"0.3"}').closest('[data-slot="context-menu-label"]');
      expect(label).toHaveClass('text-destructive', 'tabular-nums', 'gap-1');

      const copyItem = screen.getByRole('menuitem', { name: 'terminal.commandBlock.copy' });
      const diagnoseItem = screen.getByRole('menuitem', { name: 'terminal.commandBlock.diagnose' });
      expect(copyItem.querySelector('svg')).toBeNull();
      expect(diagnoseItem.querySelector('svg')).toBeNull();

      fireEvent.click(copyItem);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('No such file'));

      fireEvent.contextMenu(screen.getByTestId('terminal-surface'), { clientX: 80, clientY: 25 });
      fireEvent.click(screen.getByRole('menuitem', { name: 'terminal.commandBlock.diagnose' }));
      expect(useAiPanelStore.getState().panelOpenBySection.terminal).toBe(true);
      expect(useAiDraftStore.getState().terminalInsertions['terminal:s1']).toContain('No such file');
    } finally {
      host.remove();
    }
  });

  it('shows running command status without copy or diagnose actions while a command is still running', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const controller = terminalRegistry.create('s1', vi.fn(), vi.fn(), () => 'connected', vi.fn());
    controller.terminal.open(host);
    const screenEl = controller.terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;
    Object.defineProperty(screenEl, 'clientHeight', { configurable: true, value: 480 });
    vi.spyOn(screenEl, 'getBoundingClientRect').mockReturnValue({
      x: 12,
      y: 0,
      top: 0,
      left: 12,
      width: 640,
      height: 480,
      right: 652,
      bottom: 480,
      toJSON() { return {}; },
    } as DOMRect);

    const tracker = createTerminalCommandBlocks(controller.terminal);
    mockCommandTracker.current = tracker;
    await new Promise<void>((resolve) => {
      controller.terminal.write('\u001b]133;A\u0007$ sleep 5\r\n\u001b]133;C;ShellSpan=3\u0007', resolve);
    });
    tracker.update({
      sessionId: 's1',
      terminalSessionId: 'ts1',
      terminalGeneration: 1,
      commandId: 3,
      phase: 'running',
      startedAt: 1,
      cwd: '/srv',
    });

    const session = useTerminalStore.getState().sessions[0] ?? null;
    try {
      render(
        <TerminalContentMenu session={session} terminal={controller.terminal} onPaste={vi.fn()} onSearch={vi.fn()}>
          <div data-testid="terminal-surface">surface</div>
        </TerminalContentMenu>,
      );

      fireEvent.contextMenu(screen.getByTestId('terminal-surface'), { clientX: 60, clientY: 10 });
      expect(screen.getByText('terminal.commandBlock.running')).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: 'terminal.commandBlock.copy' })).not.toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: 'terminal.commandBlock.diagnose' })).not.toBeInTheDocument();
    } finally {
      host.remove();
    }
  });
});
