import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, within, act } from '@testing-library/react';
import { TerminalContextMenu } from '../terminal-context-menu';
import { useTerminalStore } from '@/stores/terminalStore';
import { useProfileStore } from '@/stores/profileStore';
import { useAppStore } from '@/stores/appStore';
import { agentTerminalLeaseState } from '../agent-terminal-lease-state';
import type { TerminalSession } from '@/stores/terminalStore';

const mockConnect = vi.fn();
const mockReconnect = vi.fn();

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

vi.mock('@/hooks/useConnectSession', () => ({
  useConnectSession: () => ({
    connect: mockConnect,
    hostKeyDialog: {
      open: false,
      host: '',
      port: 22,
      mismatch: false,
      onTrust: () => {},
    },
    closeHostKeyDialog: vi.fn(),
  }),
}));

vi.mock('@/hooks/useReconnectSession', () => ({
  useReconnectSession: () => mockReconnect,
}));

vi.mock('@/lib/ipc/tauri', () => ({
  invokeCloseSession: vi.fn().mockResolvedValue(undefined),
  invokeListAgentRuntimeSessions: vi.fn().mockResolvedValue({
    sessions: [],
    nextCursor: null,
  }),
  invokeCancelAgentRuntime: vi.fn().mockResolvedValue(undefined),
}));

const initialTerminal = useTerminalStore.getState();
const initialProfile = useProfileStore.getState();

function makeSession(
  id: string,
  title: string,
  profileId?: string,
): TerminalSession {
  return {
    sessionId: id,
    title,
    host: 'host',
    port: 22,
    username: 'username',
    status: 'connected',
    profileId,
  };
}

function addSession(id: string, title: string, profileId?: string): void {
  useTerminalStore.getState().addSession(
    {
      sessionId: id,
      title,
      host: 'host',
      port: 22,
      username: 'username',
    },
    profileId,
  );
}

describe('TerminalContextMenu', () => {
  beforeEach(() => {
    useTerminalStore.setState(initialTerminal, true);
    useProfileStore.setState(initialProfile, true);
    agentTerminalLeaseState.clearAll();
    mockConnect.mockReset();
    mockReconnect.mockReset();
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    });
  });

  afterEach(() => {
    cleanup();
    useTerminalStore.setState(initialTerminal, true);
    useProfileStore.setState(initialProfile, true);
    agentTerminalLeaseState.clearAll();
  });

  it('renders all menu items when open with a profiled session', () => {
    const session = makeSession('s1', 'A', 'p1');
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('terminal.tab.pin')).toBeInTheDocument();
    expect(screen.getByText('common.rename')).toBeInTheDocument();
    expect(screen.getByText('terminal.menu.reconnect')).toBeInTheDocument();
    expect(screen.getByText('common.duplicate')).toBeInTheDocument();
    expect(screen.getByText('terminal.tab.copyInfo')).toBeInTheDocument();
    expect(screen.getByText('terminal.tab.openSftp')).toBeInTheDocument();
    expect(screen.getByText('common.close')).toBeInTheDocument();
    expect(
      screen.getByText('terminal.tab.closeOthers'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('terminal.tab.closeToRight'),
    ).toBeInTheDocument();
    expect(screen.getByText('terminal.tab.color')).toBeInTheDocument();
  });

  it('offers split directions and reports the selected direction', () => {
    const session = makeSession('s1', 'A');
    const onSplit = vi.fn();
    const onClose = vi.fn();
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
        canSplit
        onSplit={onSplit}
      />,
    );

    fireEvent.click(screen.getByText('terminal.tab.splitRight'));

    expect(onSplit).toHaveBeenCalledWith('s1', 'right');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('disables split actions when no second session is available', () => {
    const session = makeSession('s1', 'A');
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('terminal.tab.splitRight').closest('button')).toBeDisabled();
    expect(screen.getByText('terminal.tab.splitDown').closest('button')).toBeDisabled();
  });

  it('renders nothing when open is false', () => {
    const session = makeSession('s1', 'A', 'p1');
    const { container } = render(
      <TerminalContextMenu
        open={false}
        x={10}
        y={10}
        session={session}
        onClose={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when session is null', () => {
    const { container } = render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={null}
        onClose={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('close dispatches a close-terminal-tab event and calls onClose', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    addSession('s3', 'C');
    const session = makeSession('s2', 'B');

    const onClose = vi.fn();
    const eventListener = vi.fn();
    document.addEventListener('shellspan:close-terminal-tab', eventListener);

    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByText('common.close'));

    expect(eventListener).toHaveBeenCalledTimes(1);
    expect((eventListener.mock.calls[0][0] as CustomEvent).detail).toEqual({
      sessionId: 's2',
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    document.removeEventListener('shellspan:close-terminal-tab', eventListener);
  });

  it('close others leaves only the target session', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    addSession('s3', 'C');
    const session = makeSession('s2', 'B');

    const onClose = vi.fn();
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByText('terminal.tab.closeOthers'));

    // Confirm via AlertDialog
    const dialog = screen.getByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByText('common.close')); });

    expect(
      useTerminalStore.getState().sessions.map((s) => s.sessionId),
    ).toEqual(['s2']);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows the close-others confirmation after the parent closes the context menu', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    const session = makeSession('s1', 'A');
    const onClose = vi.fn();
    const { rerender } = render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByText('terminal.tab.closeOthers'));
    rerender(
      <TerminalContextMenu
        open={false}
        x={0}
        y={0}
        session={null}
        onClose={onClose}
      />,
    );

    expect(
      screen.getByText('terminal.tab.closeOthersConfirmTitle'),
    ).toBeInTheDocument();
    expect(useTerminalStore.getState().sessions).toHaveLength(2);
  });

  it('opens the profiled host in SFTP through the shared host-context event', () => {
    const listener = vi.fn();
    document.addEventListener('shellspan:connect-profile', listener);
    const onClose = vi.fn();
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={makeSession('s1', 'A', 'p1')}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByText('terminal.tab.openSftp'));

    expect(listener).toHaveBeenCalledTimes(1);
    expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual({
      profileId: 'p1',
      target: 'sftp',
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    document.removeEventListener('shellspan:connect-profile', listener);
  });

  it('keeps the source split scope after the parent closes the context menu', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    addSession('s3', 'C');
    addSession('s4', 'D');
    const session = makeSession('s1', 'A');
    const onClose = vi.fn();
    const { rerender } = render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        orderedSessionIds={['s1', 's3']}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByText('terminal.tab.closeOthers'));
    rerender(
      <TerminalContextMenu
        open={false}
        x={0}
        y={0}
        session={null}
        onClose={onClose}
      />,
    );
    await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByText('common.close')); });

    expect(useTerminalStore.getState().sessions.map((item) => item.sessionId))
      .toEqual(['s1', 's2', 's4']);
  });

  it('close others skips pinned sessions', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    addSession('s3', 'C');
    useTerminalStore.getState().togglePin('s1');
    const session = makeSession('s2', 'B');

    const onClose = vi.fn();
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByText('terminal.tab.closeOthers'));

    // Confirm via AlertDialog
    const dialog = screen.getByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByText('common.close')); });

    expect(
      useTerminalStore.getState().sessions.map((s) => s.sessionId),
    ).toEqual(['s1', 's2']);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('close to the right removes sessions after the target', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    addSession('s3', 'C');
    const session = makeSession('s1', 'A');

    const onClose = vi.fn();
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByText('terminal.tab.closeToRight'));

    // Confirm via AlertDialog
    const dialog = screen.getByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByText('common.close')); });

    expect(
      useTerminalStore.getState().sessions.map((s) => s.sessionId),
    ).toEqual(['s1']);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('close to the right skips pinned sessions', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    addSession('s3', 'C');
    useTerminalStore.getState().togglePin('s3');
    const session = makeSession('s1', 'A');

    const onClose = vi.fn();
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByText('terminal.tab.closeToRight'));

    // Confirm via AlertDialog
    const dialog = screen.getByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByText('common.close')); });

    expect(
      useTerminalStore.getState().sessions.map((s) => s.sessionId),
    ).toEqual(['s3', 's1']);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('close to the right only affects tabs within the provided tab order', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    addSession('s3', 'C');
    addSession('s4', 'D');
    addSession('s5', 'E');
    const session = makeSession('s1', 'A');

    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        orderedSessionIds={['s1', 's3', 's5']}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByText('terminal.tab.closeToRight'));

    const dialog = screen.getByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByText('common.close')); });

    // s2 and s4 belong to other split groups and survive.
    expect(
      useTerminalStore.getState().sessions.map((s) => s.sessionId),
    ).toEqual(['s1', 's2', 's4']);
  });

  it('close others only affects tabs within the provided tab order', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    addSession('s3', 'C');
    addSession('s4', 'D');
    addSession('s5', 'E');
    const session = makeSession('s2', 'B');

    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        orderedSessionIds={['s2', 's4']}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByText('terminal.tab.closeOthers'));

    const dialog = screen.getByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByText('common.close')); });

    expect(
      useTerminalStore.getState().sessions.map((s) => s.sessionId),
    ).toEqual(['s1', 's2', 's3', 's5']);
  });

  it('toggle pin pins and unpins the target session', () => {
    addSession('s1', 'A');
    const session = makeSession('s1', 'A');

    const onClose = vi.fn();
    const { rerender } = render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByText('terminal.tab.pin'));
    expect(
      useTerminalStore.getState().sessions.find((s) => s.sessionId === 's1')
        ?.pinned,
    ).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={{
          ...session,
          pinned: true,
        }}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByText('terminal.tab.unpin'));
    expect(
      useTerminalStore.getState().sessions.find((s) => s.sessionId === 's1')
        ?.pinned,
    ).toBe(false);
  });

  it('sets and clears tab color from the color picker', () => {
    addSession('s1', 'A');
    const session = makeSession('s1', 'A');
    const onClose = vi.fn();

    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    const colorButton = screen.getByRole('menuitemradio', { name: '#ef4444' });
    fireEvent.click(colorButton);

    expect(
      useTerminalStore.getState().sessions.find((s) => s.sessionId === 's1')
        ?.color,
    ).toBe('#ef4444');
    expect(onClose).toHaveBeenCalledTimes(1);

    const clearButton = screen.getByRole('menuitemradio', { name: 'terminal.tab.clearColor' });
    fireEvent.click(clearButton);

    expect(
      useTerminalStore.getState().sessions.find((s) => s.sessionId === 's1')
        ?.color,
    ).toBeUndefined();
  });

  it('duplicate is disabled when session has no profileId', () => {
    const session = makeSession('s1', 'A');
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={vi.fn()}
      />,
    );

    const duplicateButton = screen.getByText('common.duplicate').closest(
      'button',
    ) as HTMLButtonElement;
    expect(duplicateButton).toBeDisabled();
  });

  it('duplicate calls connect with the profile and source tab options', () => {
    useProfileStore.setState({
      profiles: [
        {
          id: 'p1',
          name: 'Alpha',
          host: 'h',
          port: 22,
          username: 'u',
          authMethod: 'password',
          createdAt: 0,
          updatedAt: 0,
        },
      ],
    });
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' },
      'p1',
    );
    useTerminalStore.getState().togglePin('s1');
    useTerminalStore.getState().setTabColor('s1', '#ef4444');
    const session = useTerminalStore.getState().sessions[0]!;

    const onClose = vi.fn();
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByText('common.duplicate'));

    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockConnect.mock.calls[0][0].id).toBe('p1');
    expect(mockConnect.mock.calls[0][1]).toEqual({
      insertAfterId: 's1',
      pinned: true,
      color: '#ef4444',
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('copies connection info from a text-only menu item and closes immediately', () => {
    const session = makeSession('s1', 'A', 'p1');

    const onClose = vi.fn();
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    const copy = screen.getByRole('menuitem', { name: 'terminal.tab.copyInfo' });
    expect(copy.querySelector('svg')).not.toBeInTheDocument();
    fireEvent.click(copy);

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      'username@host:22',
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('rename opens the prompt dialog with the session title as default', () => {
    const session = makeSession('s1', 'My Tab', 'p1');

    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByText('common.rename'));

    expect(screen.getByDisplayValue('My Tab')).toBeInTheDocument();
  });

  it('clears the rename dialog state before the context menu is reopened', () => {
    const session = makeSession('s1', 'My Tab', 'p1');
    const onClose = vi.fn();
    const { rerender } = render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByText('common.rename'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByDisplayValue('My Tab')).toBeInTheDocument();

    rerender(
      <TerminalContextMenu
        open={false}
        x={0}
        y={0}
        session={null}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByText('common.cancel'));

    rerender(
      <TerminalContextMenu
        open
        x={20}
        y={20}
        session={session}
        onClose={onClose}
      />,
    );

    expect(screen.queryByDisplayValue('My Tab')).not.toBeInTheDocument();
    expect(screen.getByText('common.rename')).toBeInTheDocument();
  });

  it('closes on Escape key when open', () => {
    const session = makeSession('s1', 'A', 'p1');
    const onClose = vi.fn();
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('focuses the first action and supports menu arrow-key navigation', async () => {
    const session = makeSession('s1', 'A', 'p1');
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={vi.fn()}
      />,
    );

    const pin = screen.getByRole('menuitem', { name: 'terminal.tab.pin' });
    const rename = screen.getByRole('menuitem', { name: 'common.rename' });
    await vi.waitFor(() => expect(pin).toHaveFocus());

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
    expect(rename).toHaveFocus();

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'End' });
    expect(screen.getByRole('menuitemradio', { name: '#f43f5e' })).toHaveFocus();
  });

  it('closes when the backdrop is clicked', () => {
    const session = makeSession('s1', 'A', 'p1');
    const onClose = vi.fn();
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    const backdrop = document.body.querySelector(
      '.fixed.inset-0',
    ) as HTMLElement;
    expect(backdrop).not.toBeNull();
    fireEvent.click(backdrop);

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('positions using measured menu height instead of clamping to a hardcoded maxHeight', () => {
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 760 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 240,
      height: 520,
      top: 0,
      left: 0,
      right: 240,
      bottom: 520,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    try {
      const session: TerminalSession = {
        ...makeSession('s1', 'zsh'),
        host: 'local',
        port: 0,
      };
      render(
        <TerminalContextMenu
          open
          x={40}
          y={640}
          session={session}
          isSplit
          onClose={vi.fn()}
        />,
      );

      const menu = screen.getByRole('menu');
      expect(menu.style.left).toBe('40px');
      expect(menu.style.top).toBe('232px');
      expect(menu.style.maxHeight).toBe('');
      expect(menu.className).toContain('max-h-[calc(100vh-1rem)]');
      expect(menu.className).toContain('max-w-[calc(100vw-1rem)]');
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
    }
  });

  it('opens terminal settings targeting the tab title template section', () => {
    const onClose = vi.fn();
    const prev = useAppStore.getState();
    try {
      useAppStore.setState({
        settingsDialogOpen: false,
        activeSettingsSection: 'general',
        pendingSettingsTarget: null,
      });
      render(
        <TerminalContextMenu
          open
          x={10}
          y={10}
          session={makeSession('s1', 'A', 'p1')}
          onClose={onClose}
        />,
      );

      fireEvent.click(screen.getByText('terminal.title.template'));

      expect(onClose).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState()).toMatchObject({
        settingsDialogOpen: true,
        activeSettingsSection: 'terminal',
        pendingSettingsTarget: 'terminal-title-template',
      });
    } finally {
      useAppStore.setState({
        settingsDialogOpen: prev.settingsDialogOpen,
        activeSettingsSection: prev.activeSettingsSection,
        pendingSettingsTarget: prev.pendingSettingsTarget,
      });
    }
  });

  it('reconnects a connected SSH tab immediately with resetBuffer when no Agent task is active', () => {
    const onClose = vi.fn();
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
    const session = makeSession('s1', 'Prod', 'p1');
    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'terminal.menu.reconnect' }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockReconnect).toHaveBeenCalledWith('s1', false, { resetBuffer: true });
  });

  it('allows reconnecting a local tab without profileId and disables reconnect while connecting', () => {
    const localSession: TerminalSession = {
      sessionId: 'local-1',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'user',
      status: 'connected',
    };
    const { rerender } = render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={localSession}
        onClose={vi.fn()}
      />,
    );

    const item = screen.getByRole('menuitem', { name: 'terminal.menu.reconnect' });
    expect(item).not.toBeDisabled();
    fireEvent.click(item);
    expect(mockReconnect).toHaveBeenCalledWith('local-1', false, { resetBuffer: true });

    rerender(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={{ ...localSession, status: 'connecting' }}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole('menuitem', { name: 'terminal.menu.reconnect' })).toBeDisabled();
  });

  it('asks for confirmation before reconnecting when an Agent task owns the terminal', () => {
    const onClose = vi.fn();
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
    addSession('s1', 'Prod', 'p1');
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    const session = makeSession('s1', 'Prod', 'p1');
    const { rerender } = render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'terminal.menu.reconnect' }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockReconnect).not.toHaveBeenCalled();

    // Simulate parent closing menu after onClose() while confirmation dialog stays open
    rerender(
      <TerminalContextMenu
        open={false}
        x={10}
        y={10}
        session={null}
        onClose={onClose}
      />,
    );

    expect(screen.getByText('terminal.menu.reconnectConfirmTitle')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'terminal.menu.reconnect' }));
    expect(mockReconnect).toHaveBeenCalledWith('s1', false, { resetBuffer: true });
  });

  it('dismisses the reconnect confirmation dialog if the target session closes', () => {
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
    addSession('s1', 'Prod', 'p1');
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    const session = makeSession('s1', 'Prod', 'p1');
    const { rerender } = render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'terminal.menu.reconnect' }));
    rerender(
      <TerminalContextMenu
        open={false}
        x={10}
        y={10}
        session={null}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('terminal.menu.reconnectConfirmTitle')).toBeInTheDocument();

    act(() => {
      useTerminalStore.getState().removeSession('s1');
    });

    expect(screen.queryByText('terminal.menu.reconnectConfirmTitle')).not.toBeInTheDocument();
  });

  it('uses vertical close-below copy when opened from a side tab bar', () => {
    addSession('s1', 'Top');
    addSession('s2', 'Bottom');
    const session = useTerminalStore.getState().sessions[0]!;

    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={session}
        onClose={vi.fn()}
        vertical
      />,
    );

    const closeBelow = screen.getByRole('menuitem', { name: 'terminal.tab.closeBelow' });
    expect(closeBelow).not.toBeDisabled();
    fireEvent.click(closeBelow);

    expect(screen.getByText('terminal.tab.closeBelowConfirmTitle')).toBeInTheDocument();
  });

  it('scopes close-others and close-to-right to the same regular/sandbox bucket', async () => {
    addSession('r1', 'Regular 1');
    addSession('r2', 'Regular 2');
    useTerminalStore.getState().addSession({
      sessionId: 'sb1',
      title: 'Sandbox 1',
      host: 'local',
      port: 0,
      username: 'demo',
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-1',
          kind: 'macNono',
          workspaceRoot: '/tmp/ws-1',
          policyDigest: 'd1',
          networkMode: 'blocked',
        },
      },
    });
    const regularTarget = useTerminalStore.getState().sessions.find((s) => s.sessionId === 'r1')!;

    render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={regularTarget}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByText('terminal.tab.closeOthers'));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Regular 2')).toBeInTheDocument();
    expect(within(dialog).queryByText('Sandbox 1')).toBeNull();

    await act(async () => {
      fireEvent.click(within(dialog).getByText('common.close'));
    });

    expect(useTerminalStore.getState().sessions.map((s) => s.sessionId)).toEqual(['r1', 'sb1']);
  });

  it('resolves a reconnected session id so close-others excludes itself and rename updates the live session', async () => {
    addSession('s1', 'Primary');
    addSession('s2', 'Peer');
    const staleSnapshot = useTerminalStore.getState().sessions.find((s) => s.sessionId === 's1')!;

    const { rerender } = render(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={staleSnapshot}
        onClose={vi.fn()}
      />,
    );

    // Session s1 automatically reconnects to s1-new while the menu is open with the old snapshot.
    act(() => {
      useTerminalStore.getState().reconnectSession('s1', {
        sessionId: 's1-new',
        title: 'Primary',
        host: 'host',
        port: 22,
        username: 'username',
      });
    });

    fireEvent.click(screen.getByText('terminal.tab.closeOthers'));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Peer')).toBeInTheDocument();
    expect(within(dialog).queryByText('Primary')).toBeNull();

    await act(async () => {
      fireEvent.click(within(dialog).getByText('common.close'));
    });
    expect(useTerminalStore.getState().sessions.map((s) => s.sessionId)).toEqual(['s1-new']);

    // Reopen menu with the same stale snapshot, start rename, reconnect again, and confirm rename.
    rerender(
      <TerminalContextMenu
        open
        x={10}
        y={10}
        session={staleSnapshot}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText('common.rename'));
    act(() => {
      useTerminalStore.getState().reconnectSession('s1-new', {
        sessionId: 's1-newest',
        title: 'Primary',
        host: 'host',
        port: 22,
        username: 'username',
      });
    });
    const input = screen.getByLabelText('common.name');
    fireEvent.change(input, { target: { value: 'Renamed Primary' } });
    fireEvent.click(screen.getByText('common.save'));

    expect(useTerminalStore.getState().sessions.find((s) => s.sessionId === 's1-newest')?.title).toBe('Renamed Primary');
  });
});
