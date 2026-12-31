import { describe, expect, it, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { enableRealCanvas } from '@/tests/real-canvas';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import Terminal from '../index';
import { useTerminalStore } from '@/stores/terminalStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { terminalRegistry } from '../registry/terminal-registry';
import {
  consumePendingLocalTerminalOpen,
  dispatchAppAction,
  OPEN_LOCAL_TERMINAL_EVENT,
} from '@/lib/app-actions/registry';

const mockConnect = vi.fn();
const mockOpenLocal = vi.fn();
let capturedTerminalFileDrop: ((sessionId: string, paths: string[]) => void) | undefined;

vi.mock('@/hooks/useTerminalFileDrop', () => ({
  useTerminalFileDrop: (
    _area: unknown,
    _enabled: boolean,
    onDrop: (sessionId: string, paths: string[]) => void,
  ) => {
    capturedTerminalFileDrop = onDrop;
  },
}));

vi.mock('@/lib/terminal/terminal-workspace-persistence', () => ({
  clearTerminalWorkspace: vi.fn().mockResolvedValue(undefined),
  flushTerminalWorkspace: vi.fn().mockResolvedValue(undefined),
  stageTerminalWorkspace: vi.fn(),
}));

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
    openLocal: mockOpenLocal,
  }),
}));

vi.mock('../terminal-controller-layer', () => ({
  TerminalControllerLayer: () => null,
}));

let renderPaneSearch = false;
let renderPaneInlineAi = false;

vi.mock('../terminal-pane', () => ({
  TerminalPane: ({ activeSession }: { activeSession: { sessionId: string } | null }) => (
    <div data-testid="terminal-pane" data-session-id={activeSession?.sessionId}>
      {renderPaneSearch && activeSession && (
        <div data-terminal-search>
          <input aria-label={`search-${activeSession.sessionId}`} />
        </div>
      )}
      {renderPaneInlineAi && activeSession && (
        <div data-terminal-inline-ai>
          <input aria-label={`inline-ai-${activeSession.sessionId}`} />
        </div>
      )}
    </div>
  ),
}));

vi.mock('../new-session-dialog', () => ({
  NewSessionDialog: ({
    open,
    onConnect,
  }: {
    open: boolean;
    onConnect: (profile: unknown) => Promise<void>;
  }) =>
    open ? (
      <button
        type="button"
        data-testid="new-session-dialog"
        onClick={() => void onConnect({ id: 'p1' })}
      >
        NewSessionDialog
      </button>
    ) : null,
}));

vi.mock('../terminal-context-menu', () => ({
  TerminalContextMenu: ({
    open,
    session,
    onSplit,
    onUnsplit,
  }: {
    open: boolean;
    session: { sessionId: string } | null;
    onSplit: (sessionId: string, direction: 'right' | 'bottom') => void;
    onUnsplit: () => void;
  }) => open && session ? (
    <div>
      <button type="button" onClick={() => onSplit(session.sessionId, 'right')}>split-right</button>
      <button type="button" onClick={() => onSplit(session.sessionId, 'bottom')}>split-down</button>
      <button type="button" onClick={onUnsplit}>unsplit</button>
    </div>
  ) : null,
}));

const initialState = useTerminalStore.getState();
beforeAll(enableRealCanvas);
const focusControllers: Array<{ controller: ReturnType<typeof terminalRegistry.create>; host: HTMLElement }> = [];

function attachFocusController(sessionId: string) {
  const store = useTerminalStore.getState();
  const controller = terminalRegistry.create(sessionId, store.setStatus, store.setClosed,
    (id) => useTerminalStore.getState().sessions.find((session) => session.sessionId === id)?.status ?? 'disconnected',
    () => {});
  const host = document.createElement('div');
  document.body.appendChild(host);
  controller.attach(host);
  focusControllers.push({ controller, host });
  return controller;
}

describe('Terminal', () => {
  beforeEach(() => {
    renderPaneSearch = false;
    renderPaneInlineAi = false;
    useTerminalStore.setState(initialState, true);
    useAppStore.setState({
      terminalTabPosition: 'top',
      terminalSideTabWidth: 196,
      terminalSideTabCollapsed: false,
      terminalHideSingleTabBar: false,
    });
    mockConnect.mockReset();
    mockOpenLocal.mockReset();
    consumePendingLocalTerminalOpen();
    capturedTerminalFileDrop = undefined;
  });

  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    for (const { controller, host } of focusControllers) {
      controller.dispose();
      host.remove();
    }
    focusControllers.length = 0;
  });

  it('renders the empty state with a new-connection button when there are no sessions', () => {
    render(<Terminal />);

    expect(screen.getByText('terminal.empty')).toBeInTheDocument();
    expect(screen.getByText('terminal.openFromWorkbench')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'terminal.empty.open' }),
    ).toBeInTheDocument();
  });

  it('shows an active loading tab while a terminal connection is being created', () => {
    useTerminalStore.getState().beginConnectionAttempt({
      title: 'Pending Server', host: 'h', port: 22, username: 'u', profileId: 'p1',
    }, 'attempt-1');

    render(<Terminal />);

    const tab = screen.getByRole('tab', { name: /Pending Server/ });
    expect(tab).toHaveAttribute('aria-selected', 'true');
    expect(tab).toHaveAttribute('aria-busy', 'true');
    expect(within(tab).getByRole('status', { name: 'Loading' })).toBeInTheDocument();
    expect(screen.getByTestId('terminal-pane')).toHaveAttribute('data-session-id', 'attempt-1');
    expect(screen.queryByText('terminal.empty')).not.toBeInTheDocument();
  });

  it('adds the loading placeholder beside existing terminal tabs', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1', title: 'Session A', host: 'h', port: 22, username: 'u',
    });
    useTerminalStore.getState().beginConnectionAttempt({
      title: 'Session B', host: 'h', port: 22, username: 'u', profileId: 'p1',
    }, 'attempt-1');

    render(<Terminal />);

    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(screen.getByRole('tab', { name: /Session A/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Session B/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('opens the new session dialog when the empty-state new-connection button is clicked', () => {
    render(<Terminal />);

    expect(screen.queryByTestId('new-session-dialog')).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: 'terminal.empty.open' }),
    );

    expect(screen.getByTestId('new-session-dialog')).toBeInTheDocument();
  });

  it('passes the dialog-owning connection callback to the new session dialog', () => {
    render(<Terminal />);

    fireEvent.click(
      screen.getByRole('button', { name: 'terminal.empty.open' }),
    );
    fireEvent.click(screen.getByTestId('new-session-dialog'));

    expect(mockConnect).toHaveBeenCalledWith({ id: 'p1' });
  });

  it('toggles the new session dialog via the new-terminal-tab event', () => {
    render(<Terminal />);

    expect(screen.queryByTestId('new-session-dialog')).not.toBeInTheDocument();

    act(() => {
      document.dispatchEvent(new Event('shellspan:new-terminal-tab'));
    });
    expect(screen.getByTestId('new-session-dialog')).toBeInTheDocument();

    act(() => {
      document.dispatchEvent(new Event('shellspan:new-terminal-tab'));
    });
    expect(screen.queryByTestId('new-session-dialog')).not.toBeInTheDocument();

    act(() => {
      document.dispatchEvent(new CustomEvent('shellspan:new-terminal-tab', { detail: { mode: 'open' } }));
    });
    expect(screen.getByTestId('new-session-dialog')).toBeInTheDocument();

    act(() => {
      document.dispatchEvent(new CustomEvent('shellspan:new-terminal-tab', { detail: { mode: 'open' } }));
    });
    expect(screen.getByTestId('new-session-dialog')).toBeInTheDocument();
  });

  it('opens a local terminal directly via open-local-terminal event and queued mount request without opening the picker dialog', () => {
    const { unmount } = render(<Terminal />);

    act(() => {
      document.dispatchEvent(new CustomEvent(OPEN_LOCAL_TERMINAL_EVENT, { cancelable: true }));
    });
    expect(mockOpenLocal).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('new-session-dialog')).not.toBeInTheDocument();

    unmount();
    mockOpenLocal.mockReset();

    dispatchAppAction({ type: 'openLocalTerminal' }, { source: 'user' });
    render(<Terminal />);
    expect(mockOpenLocal).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('new-session-dialog')).not.toBeInTheDocument();
  });

  it('opens the terminal tab switcher event and activates the chosen tab', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1', title: 'Session A', host: 'one.example.com', port: 22, username: 'u',
    });
    useTerminalStore.getState().addSession({
      sessionId: 's2', title: 'Session B', host: 'two.example.com', port: 22, username: 'u',
    });
    useTerminalStore.getState().setActiveSession('s1');

    render(<Terminal />);
    act(() => {
      document.dispatchEvent(new Event('shellspan:switch-terminal-tab'));
    });

    expect(screen.getByTestId('terminal-tab-switcher')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('option', { name: /Session B/ }));
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
  });

  it('reveals the Agent Workspace terminal pane only after choosing a tab in the switcher', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1', title: 'Session A', host: 'one.example.com', port: 22, username: 'u',
    });
    useTerminalStore.getState().addSession({
      sessionId: 's2', title: 'Session B', host: 'two.example.com', port: 22, username: 'u',
    });
    useTerminalStore.getState().setActiveSession('s1');
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      terminalOpen: false,
      rightPaneTab: 'changes',
      activeCompanionTabId: 'changes',
    });

    try {
      render(<Terminal />);
      act(() => {
        document.dispatchEvent(new Event('shellspan:switch-terminal-tab'));
      });

      expect(screen.getByTestId('terminal-tab-switcher')).toBeInTheDocument();
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);
      expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('changes');

      fireEvent.click(screen.getByRole('option', { name: /Session B/ }));
      expect(useTerminalStore.getState().activeSessionId).toBe('s2');
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(true);
      expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');
    } finally {
      useAgentWorkspaceStore.setState({
        enabled: false,
        terminalOpen: true,
        rightPaneTab: 'terminal',
        activeCompanionTabId: null,
      });
    }
  });

  it('renders the terminal pane when there is an active session', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'Session A',
      host: 'h',
      port: 22,
      username: 'u',
    });

    render(<Terminal />);

    expect(screen.getByTestId('terminal-pane')).toBeInTheDocument();
    expect(screen.queryByText('terminal.empty')).not.toBeInTheDocument();
  });

  it('focuses the terminal when its active tab is clicked', async () => {
    useAppStore.getState().setActiveSection('terminal');
    useTerminalStore.getState().addSession({
      sessionId: 's1', title: 'Session A', host: 'h', port: 22, username: 'u',
    });
    const controller = attachFocusController('s1');

    render(<Terminal />);
    fireEvent.pointerDown(screen.getByRole('tab'), { button: 0 });
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    expect(document.activeElement).toBe(controller.terminal.textarea);
  });

  it.each(['left', 'top'] as const)(
    'does not blur or redundantly refocus/fit when clicking an already active and focused %s tab',
    async (position) => {
      useAppStore.setState({ activeSection: 'terminal', terminalTabPosition: position });
      useTerminalStore.getState().addSession({
        sessionId: 's1', title: 'local', host: 'local', port: 0, username: 'u',
      });
      const controller = attachFocusController('s1');
      controller.terminal.textarea!.focus();
      const focusSpy = vi.spyOn(controller, 'focus');
      const fitSpy = vi.spyOn(controller, 'fit');

      render(<Terminal />);
      const tab = screen.getByRole('tab', { name: 'local' });
      fireEvent.pointerDown(tab, { button: 0 });
      expect(fireEvent.mouseDown(tab, { button: 0 })).toBe(false);
      await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

      expect(document.activeElement).toBe(controller.terminal.textarea);
      expect(focusSpy).not.toHaveBeenCalled();
      expect(fitSpy).not.toHaveBeenCalled();
    },
  );

  it.each(['sectionChanged', 'controllerReplaced', 'unmounted'] as const)(
    'discards delayed focus when the terminal is %s before the next frame', async (transition) => {
      useAppStore.getState().setActiveSection('terminal');
      useTerminalStore.getState().addSession({
        sessionId: 's1', title: 'Session A', host: 'h', port: 22, username: 'u',
      });
      const controller = attachFocusController('s1');
      const input = document.createElement('textarea');
      document.body.appendChild(input);
      const view = render(<Terminal />);
      try {
        fireEvent.pointerDown(screen.getByRole('tab'), { button: 0 });
        if (transition === 'sectionChanged') {
          act(() => useAppStore.getState().setActiveSection('workbench'));
        } else if (transition === 'controllerReplaced') {
          controller.dispose();
          attachFocusController('s1');
        } else {
          view.unmount();
        }
        input.focus();
        await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
        expect(document.activeElement).toBe(input);
      } finally {
        input.remove();
      }
    },
  );

  it('keeps the active terminal on horizontal wheel input and switches on a tab press', () => {
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });
    useTerminalStore.getState().setActiveSession('s1');

    render(<Terminal />);
    const pane = screen.getByTestId('terminal-pane');
    expect(fireEvent.wheel(pane, { deltaX: 800 })).toBe(true);
    expect(screen.getByTestId('terminal-pane')).toHaveAttribute('data-session-id', 's1');
    expect(screen.getByRole('tab', { name: 's1' })).toHaveAttribute('aria-selected', 'true');
    expect(useTerminalStore.getState().activeSessionId).toBe('s1');
    fireEvent.pointerDown(screen.getByRole('tab', { name: 's2' }), { button: 0 });
    expect(screen.getByTestId('terminal-pane')).toHaveAttribute('data-session-id', 's2');
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
  });

  it('keeps the selected tab of each split group on horizontal wheel input', () => {
    ['s1', 's2', 's3'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    const firstGroup = container.querySelector<HTMLElement>('[data-terminal-group="first"]')!;
    const pane = within(firstGroup).getByTestId('terminal-pane');
    expect(fireEvent.wheel(pane, { deltaX: -800 })).toBe(true);
    expect(within(firstGroup).getByTestId('terminal-pane')).toHaveAttribute('data-session-id', 's3');
    expect(within(firstGroup).getByRole('tab', { name: /s3/ }))
      .toHaveAttribute('aria-selected', 'true');
    const secondGroup = container.querySelector<HTMLElement>('[data-terminal-group="second"]')!;
    expect(within(secondGroup).getByRole('tab', { name: /s1/ }))
      .toHaveAttribute('aria-selected', 'true');
  });

  it('splits an inactive tab beside the active terminal from its context menu', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1', title: 'Session A', host: 'h', port: 22, username: 'u',
    });
    useTerminalStore.getState().addSession({
      sessionId: 's2', title: 'Session B', host: 'h', port: 22, username: 'u',
    });

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    expect(screen.getAllByTestId('terminal-pane')).toHaveLength(2);
    expect(screen.getAllByTestId('terminal-pane').map((pane) => pane.dataset.sessionId)).toEqual(['s2', 's1']);
    expect(container.querySelector('[data-direction="horizontal"]')).toBeInTheDocument();
    const groups = container.querySelectorAll<HTMLElement>('[data-terminal-group]');
    expect(groups).toHaveLength(2);
    expect(within(groups[0]).getAllByRole('tab')).toHaveLength(1);
    expect(within(groups[1]).getAllByRole('tab')).toHaveLength(1);
    expect(useTerminalStore.getState().activeSessionId).toBe('s1');
  });

  it('can split the active tab when another session is available', () => {
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[1], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    expect(screen.getAllByTestId('terminal-pane').map((pane) => pane.dataset.sessionId)).toEqual(['s1', 's2']);
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
  });

  it('keeps the bottom pane when the top pane is split left-to-right', () => {
    ['s1', 's2', 's3'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-down' }));

    const topGroup = container.querySelector<HTMLElement>('[data-terminal-group="first"]')!;
    fireEvent.contextMenu(within(topGroup).getByRole('tab', { name: /s2/ }), {
      clientX: 10,
      clientY: 20,
    });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    expect(screen.getAllByTestId('terminal-pane').map((pane) => pane.dataset.sessionId)).toEqual([
      's3',
      's2',
      's1',
    ]);
    expect(container.querySelectorAll('[data-terminal-group]')).toHaveLength(3);
    expect(container.querySelector('[data-direction="vertical"]')).toBeInTheDocument();
    expect(container.querySelector('[data-direction="horizontal"]')).toBeInTheDocument();
  });

  // Lays the split panes out side by side so drag hit-testing resolves the
  // group under the pointer: tab bar first, content below it.
  const setPaneRect = (group: HTMLElement, left: number): void => {
    const setRect = (element: Element | null, rectLeft: number, top: number, width: number, height: number): void => {
      if (!element) return;
      (element as HTMLElement).getBoundingClientRect = () => ({
        left: rectLeft,
        top,
        right: rectLeft + width,
        bottom: top + height,
        x: rectLeft,
        y: top,
        width,
        height,
        toJSON: () => ({}),
      } as DOMRect);
    };
    setRect(group.querySelector('[data-terminal-tab-bar]'), left, 0, 400, 40);
    setRect(group.querySelector('[data-terminal-content]'), left, 40, 400, 460);
  };

  const dragTabTo = async (tab: HTMLElement, fromX: number, toX: number, toY: number): Promise<void> => {
    await act(async () => {
      fireEvent.pointerDown(tab, {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: fromX,
        clientY: 20,
      });
      // The first move must clear the PointerSensor's 10px activation
      // distance, or the drag never starts.
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: fromX + 15, clientY: 20 });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: toX, clientY: toY });
    });
  };

  it('does not offer its own pane as a split target for the pane\'s only tab', async () => {
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    const firstGroup = container.querySelector<HTMLElement>('[data-terminal-group="first"]')!;
    const secondGroup = container.querySelector<HTMLElement>('[data-terminal-group="second"]')!;
    setPaneRect(firstGroup, 0);
    setPaneRect(secondGroup, 500);

    // Drag the second pane's only tab onto its own pane's left edge zone.
    await dragTabTo(within(secondGroup).getByRole('tab', { name: /s1/ }), 700, 560, 200);
    expect(container.querySelector('[data-testid="terminal-split-drop-preview"]')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.pointerUp(document, { clientX: 560, clientY: 200 });
    });

    expect(container.querySelectorAll('[data-terminal-group]')).toHaveLength(2);
    expect(within(secondGroup).getByRole('tab', { name: /s1/ })).toBeInTheDocument();
  });

  it('still previews a split when the dragged tab leaves another tab behind in its pane', async () => {
    ['s1', 's2', 's3'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    const firstGroup = container.querySelector<HTMLElement>('[data-terminal-group="first"]')!;
    const secondGroup = container.querySelector<HTMLElement>('[data-terminal-group="second"]')!;
    setPaneRect(firstGroup, 0);
    setPaneRect(secondGroup, 500);

    await dragTabTo(within(firstGroup).getByRole('tab', { name: /s2/ }), 200, 60, 200);
    const preview = firstGroup.querySelector<HTMLElement>('[data-testid="terminal-split-drop-preview"]');
    expect(preview).toBeInTheDocument();
    expect(preview).toHaveAttribute('data-direction', 'left');

    await act(async () => {
      fireEvent.pointerUp(document, { clientX: 60, clientY: 200 });
    });

    expect(container.querySelectorAll('[data-terminal-group]')).toHaveLength(3);
  });

  it('still previews a split on another pane for a pane\'s only tab', async () => {
    ['s1', 's2', 's3'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    const firstGroup = container.querySelector<HTMLElement>('[data-terminal-group="first"]')!;
    const secondGroup = container.querySelector<HTMLElement>('[data-terminal-group="second"]')!;
    setPaneRect(firstGroup, 0);
    setPaneRect(secondGroup, 500);

    // The second pane holds only s1; dragging it at the first pane's edge is
    // still a valid cross-pane split.
    await dragTabTo(within(secondGroup).getByRole('tab', { name: /s1/ }), 700, 60, 200);
    const preview = firstGroup.querySelector<HTMLElement>('[data-testid="terminal-split-drop-preview"]');
    expect(preview).toBeInTheDocument();
    expect(preview).toHaveAttribute('data-direction', 'left');

    await act(async () => {
      fireEvent.pointerUp(document, { clientX: 60, clientY: 200 });
    });

    // The empty second pane is pruned and the first pane is split around the
    // dropped tab: s1 gets its own pane beside the remaining s2/s3 group.
    const groupsAfter = [...container.querySelectorAll<HTMLElement>('[data-terminal-group]')];
    expect(groupsAfter).toHaveLength(2);
    expect(within(groupsAfter[0]).getByRole('tab', { name: /s1/ })).toBeInTheDocument();
    expect(within(groupsAfter[1]).getByRole('tab', { name: /s2/ })).toBeInTheDocument();
    expect(within(groupsAfter[1]).getByRole('tab', { name: /s3/ })).toBeInTheDocument();
  });

  it('insets the drop preview bottom edge by 1px above a vertical split divider so its bottom ring stays visible', async () => {
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-down' }));

    const firstGroup = container.querySelector<HTMLElement>('[data-terminal-group="first"]')!;
    const secondGroup = container.querySelector<HTMLElement>('[data-terminal-group="second"]')!;
    const setVerticalPaneRect = (group: HTMLElement, top: number): void => {
      const setRect = (element: Element | null, rectTop: number, height: number): void => {
        if (!element) return;
        (element as HTMLElement).getBoundingClientRect = () => ({
          left: 0,
          top: rectTop,
          right: 600,
          bottom: rectTop + height,
          x: 0,
          y: rectTop,
          width: 600,
          height,
          toJSON: () => ({}),
        } as DOMRect);
      };
      setRect(group.querySelector('[data-terminal-tab-bar]'), top, 40);
      setRect(group.querySelector('[data-terminal-content]'), top + 40, 260);
    };
    setVerticalPaneRect(firstGroup, 0);
    setVerticalPaneRect(secondGroup, 300);

    // Drag the lower pane's tab over the center of the upper pane.
    await dragTabTo(within(secondGroup).getByRole('tab', { name: /s1/ }), 100, 300, 170);
    const upperPreview = firstGroup.querySelector<HTMLElement>('[data-testid="terminal-split-drop-preview"]');
    expect(upperPreview).toBeInTheDocument();
    expect(upperPreview).toHaveAttribute('data-direction', 'center');
    expect(upperPreview).toHaveClass('inset-x-0', 'top-0', 'bottom-px', 'ring-1', 'ring-inset');
    expect(upperPreview).not.toHaveClass('inset-0');

    await act(async () => {
      fireEvent.pointerCancel(document);
    });

    // Drag the upper pane's tab over the center of the lower pane (no divider below).
    await dragTabTo(within(firstGroup).getByRole('tab', { name: /s2/ }), 100, 300, 470);
    const lowerPreview = secondGroup.querySelector<HTMLElement>('[data-testid="terminal-split-drop-preview"]');
    expect(lowerPreview).toBeInTheDocument();
    expect(lowerPreview).toHaveAttribute('data-direction', 'center');
    expect(lowerPreview).toHaveClass('inset-0', 'ring-1', 'ring-inset');
    expect(lowerPreview).not.toHaveClass('bottom-px');

    await act(async () => {
      fireEvent.pointerCancel(document);
    });
  });

  it('switches the matching group tab when the active session changes externally', () => {
    ['s1', 's2', 's3'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });
    useTerminalStore.getState().setActiveSession('s2');

    render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    act(() => useTerminalStore.getState().setActiveSession('s3'));

    expect(screen.getAllByTestId('terminal-pane').map((pane) => pane.dataset.sessionId)).toEqual(['s3', 's1']);
  });

  it('keeps tab selection independent in each terminal group', () => {
    ['s1', 's2', 's3'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });
    useTerminalStore.getState().setActiveSession('s2');

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    const firstGroup = container.querySelector<HTMLElement>('[data-terminal-group="first"]')!;
    fireEvent.pointerDown(within(firstGroup).getByRole('tab', { name: /s3/ }), { button: 0 });

    expect(screen.getAllByTestId('terminal-pane').map((pane) => pane.dataset.sessionId)).toEqual(['s3', 's1']);
    expect(within(firstGroup).getAllByRole('tab')).toHaveLength(2);
  });

  it('adds a newly opened session to the focused terminal group', () => {
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));
    act(() => useTerminalStore.getState().addSession({
      sessionId: 's3', title: 's3', host: 'h', port: 22, username: 'u',
    }));

    const secondGroup = container.querySelector<HTMLElement>('[data-terminal-group="second"]')!;
    expect(within(secondGroup).getAllByRole('tab')).toHaveLength(2);
    expect(within(secondGroup).getByRole('tab', { name: /s3/ })).toBeInTheDocument();
    expect(screen.getAllByTestId('terminal-pane').map((pane) => pane.dataset.sessionId)).toEqual(['s2', 's3']);
  });

  it('moves focus between split groups via the pane navigation event', async () => {
    useAppStore.getState().setActiveSection('terminal');
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });
    const first = attachFocusController('s1');
    const second = attachFocusController('s2');

    render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));
    // s1 was moved into the right group, which now owns the focus.
    expect(useTerminalStore.getState().activeSessionId).toBe('s1');

    const navigate = (direction: string): void => {
      act(() => {
        document.dispatchEvent(new CustomEvent('shellspan:navigate-terminal-pane', {
          detail: { direction },
        }));
      });
    };

    navigate('left');
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');

    // No group further left: navigation is a no-op.
    navigate('left');
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');

    navigate('right');
    expect(useTerminalStore.getState().activeSessionId).toBe('s1');

    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(first.terminal.textarea);
    expect(document.activeElement).not.toBe(second.terminal.textarea);
  });

  it('moves a pinned tab to the front of its split group', () => {
    ['s1', 's2', 's3'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    const firstGroup = container.querySelector<HTMLElement>('[data-terminal-group="first"]')!;
    const tabOrder = (): (string | null)[] => within(firstGroup)
      .getAllByRole('tab')
      .map((tab) => tab.getAttribute('data-session-tab'));
    expect(tabOrder()).toEqual(['s2', 's3']);

    act(() => useTerminalStore.getState().togglePin('s3'));
    expect(tabOrder()).toEqual(['s3', 's2']);

    // Unpinning keeps the stable order, matching the single-tab-bar behavior.
    act(() => useTerminalStore.getState().togglePin('s3'));
    expect(tabOrder()).toEqual(['s3', 's2']);
  });

  it('splits the focused tab via the pane split event', () => {
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    expect(screen.getAllByTestId('terminal-pane')).toHaveLength(1);

    act(() => {
      document.dispatchEvent(new CustomEvent('shellspan:split-terminal-pane', {
        detail: { direction: 'right' },
      }));
    });

    expect(screen.getAllByTestId('terminal-pane')).toHaveLength(2);
    expect(container.querySelector('[data-direction="horizontal"]')).toBeInTheDocument();
    // The active session (s2, last added) moved into the new right group.
    expect(screen.getAllByTestId('terminal-pane').map((pane) => pane.dataset.sessionId)).toEqual(['s1', 's2']);
  });

  it('keeps a reconnected session in its original split group', () => {
    ['s1', 's2', 's3'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    const firstGroup = container.querySelector<HTMLElement>('[data-terminal-group="first"]')!;
    const secondGroup = container.querySelector<HTMLElement>('[data-terminal-group="second"]')!;
    fireEvent.pointerDown(within(firstGroup).getByRole('tab', { name: /s2/ }), { button: 0 });

    act(() => {
      useTerminalStore.getState().reconnectSession('s1', {
        sessionId: 's1-next',
        title: 's1-next',
        host: 'h',
        port: 22,
        username: 'u',
      });
    });

    expect(within(secondGroup).getByRole('tab', { name: /s1/ }))
      .toHaveAttribute('data-session-tab', 's1-next');
    expect(within(firstGroup).queryByRole('tab', { name: /s1/ })).toBeNull();
  });

  it('splits into the replacement session when a dragged tab finishes reconnecting mid-drag', async () => {
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    const content = container.querySelector<HTMLElement>('[data-terminal-content]')!;
    content.getBoundingClientRect = () => ({
      left: 0,
      top: 40,
      right: 800,
      bottom: 540,
      x: 0,
      y: 40,
      width: 800,
      height: 500,
      toJSON: () => ({}),
    } as DOMRect);

    // Start dragging s2 toward the bottom split edge while it is still reconnecting.
    await dragTabTo(screen.getByRole('tab', { name: /s2/ }), 200, 400, 500);
    expect(container.querySelector('[data-testid="terminal-split-drop-preview"]'))
      .toHaveAttribute('data-direction', 'bottom');

    // Reconnect finishes before pointerup, replacing s2 with s2-next.
    act(() => {
      useTerminalStore.getState().reconnectSession('s2', {
        sessionId: 's2-next',
        title: 's2-next',
        host: 'h',
        port: 22,
        username: 'u',
      });
    });

    await act(async () => {
      fireEvent.pointerUp(document, { clientX: 400, clientY: 500 });
    });

    const groups = [...container.querySelectorAll<HTMLElement>('[data-terminal-group]')];
    expect(groups).toHaveLength(2);
    expect(within(groups[0]).getAllByRole('tab').map((tab) => tab.getAttribute('data-session-tab')))
      .toEqual(['s1']);
    expect(within(groups[1]).getAllByRole('tab').map((tab) => tab.getAttribute('data-session-tab')))
      .toEqual(['s2-next']);
    expect(useTerminalStore.getState().activeSessionId).toBe('s2-next');
  });

  it('does not create an empty split pane if the dragged session closes mid-drag', async () => {
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    const content = container.querySelector<HTMLElement>('[data-terminal-content]')!;
    content.getBoundingClientRect = () => ({
      left: 0,
      top: 40,
      right: 800,
      bottom: 540,
      x: 0,
      y: 40,
      width: 800,
      height: 500,
      toJSON: () => ({}),
    } as DOMRect);

    await dragTabTo(screen.getByRole('tab', { name: /s2/ }), 200, 400, 500);

    act(() => {
      useTerminalStore.getState().removeSession('s2');
    });

    await act(async () => {
      fireEvent.pointerUp(document, { clientX: 400, clientY: 500 });
    });

    expect(container.querySelectorAll('[data-terminal-group]')).toHaveLength(0);
    expect(useTerminalStore.getState().workspaceSplit).toBeNull();
    expect(useTerminalStore.getState().activeSessionId).toBe('s1');
  });

  it('allocates a fresh group id for the next split after restoring a split layout', () => {
    useTerminalStore.getState().addRestoredSessions(
      ['s1', 's2', 's3'].map((sessionId) => ({
        sessionId,
        title: sessionId,
        host: 'h',
        port: 22,
        username: 'u',
        profileId: `profile-${sessionId}`,
      })),
      {
        kind: 'split',
        orientation: 'horizontal',
        first: {
          kind: 'group',
          id: 'group-3',
          sessionIds: ['s1', 's2'],
          activeSessionId: 's1',
        },
        second: {
          kind: 'group',
          id: 'group-4',
          sessionIds: ['s3'],
          activeSessionId: 's3',
        },
      },
    );

    const { container } = render(<Terminal />);
    const restoredIds = Array.from(
      container.querySelectorAll<HTMLElement>('[data-terminal-group]'),
      (element) => element.dataset.terminalGroup,
    );
    expect(new Set(restoredIds).size).toBe(2);

    const firstGroup = container.querySelector<HTMLElement>('[data-terminal-group="group-3"]')!;
    fireEvent.contextMenu(within(firstGroup).getByRole('tab', { name: /s2/ }), {
      clientX: 10,
      clientY: 20,
    });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    const nextIds = Array.from(
      container.querySelectorAll<HTMLElement>('[data-terminal-group]'),
      (element) => element.dataset.terminalGroup,
    );
    expect(nextIds).toHaveLength(3);
    expect(new Set(nextIds).size).toBe(3);
  });

  it('does not create a split when the target pane is too small', () => {
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    const content = container.querySelector<HTMLElement>('[data-terminal-content]')!;
    vi.spyOn(content, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 500,
      right: 200,
      bottom: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    expect(screen.getAllByTestId('terminal-pane')).toHaveLength(1);
    expect(container.querySelector('[data-terminal-group]')).toBeNull();
  });

  it('renders the split divider with the standard app resize divider color', () => {
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    const divider = container.querySelector('[data-slot="split-pane-divider"]');
    expect(divider).toBeInTheDocument();
    expect(divider).toHaveClass('bg-app-resize-divider');
    expect(divider).not.toHaveClass('bg-app-border/15');
  });

  it('renders a unified left side tab bar and groups split panes without per-pane tab strips', () => {
    ['s1', 's2', 's3'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: `Server ${sessionId}`, host: 'h', port: 22, username: 'u',
      });
    });
    useAppStore.getState().setTerminalTabPosition('left');

    const { container } = render(<Terminal />);

    const body = container.querySelector('[data-terminal-workspace-body]');
    expect(body).toHaveAttribute('data-tab-position', 'left');
    expect(body).toHaveClass('flex-row');
    expect(container.querySelector('[data-terminal-side-tab-bar="left"]')).toBeInTheDocument();
    expect(container.querySelector('[data-terminal-tab-bar]')).toBeNull();

    // Split s1 to the right via context menu from the side tab bar
    fireEvent.contextMenu(screen.getByRole('tab', { name: 'Server s1' }), { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    // Split panes render with slim h-8 pane headers aligned with the side tab header
    expect(screen.getAllByTestId('terminal-pane')).toHaveLength(2);
    expect(container.querySelector('[data-terminal-tab-bar]')).toBeNull();
    const paneHeaders = container.querySelectorAll('[data-terminal-pane-header]');
    expect(paneHeaders).toHaveLength(2);
    paneHeaders.forEach((header) => expect(header).toHaveClass('h-8'));
    expect(container.querySelector('[data-terminal-side-tab-header]')).toHaveClass('h-8');
    expect(container.querySelectorAll('[data-terminal-side-group]')).toHaveLength(2);

    // Clicking a tab in the other split group focuses that group and activates the session
    const s2Tab = screen.getByRole('tab', { name: 'Server s2' });
    fireEvent.pointerDown(s2Tab, { button: 0 });
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
  });

  it('supports pane zoom and restore in side tab bar mode', () => {
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: `Server ${sessionId}`, host: 'h', port: 22, username: 'u',
      });
    });
    useAppStore.getState().setTerminalTabPosition('left');

    const { container } = render(<Terminal />);
    fireEvent.contextMenu(screen.getByRole('tab', { name: 'Server s1' }), { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));

    expect(screen.getAllByTestId('terminal-pane')).toHaveLength(2);

    // Maximize via the slim pane header button
    const maxButtons = screen.getAllByRole('button', { name: 'terminal.tab.maximizePane' });
    fireEvent.click(maxButtons[0]);

    expect(screen.getAllByTestId('terminal-pane')).toHaveLength(1);
    const restoreButtons = screen.getAllByRole('button', { name: 'terminal.tab.restoreZoom' });
    expect(restoreButtons).toHaveLength(1);
    const zoomButton = container.querySelector('[data-slot="terminal-pane-zoom"]');
    expect(zoomButton).toBe(restoreButtons[0]);
    expect(zoomButton?.textContent).toBe('');
    expect(container.querySelector('[data-terminal-side-tab-bar] [data-slot="terminal-pane-zoom"]')).toBeNull();

    // Restore via the single pane header zoom button
    fireEvent.click(zoomButton!);
    expect(screen.getAllByTestId('terminal-pane')).toHaveLength(2);
  });

  it('keeps focus on a split pane search input after clicking it in focused and inactive panes', async () => {
    renderPaneSearch = true;
    useAppStore.getState().setActiveSection('terminal');
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });
    const first = attachFocusController('s1');
    const second = attachFocusController('s2');

    render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));
    // s1 is in the focused right pane; s2 is in the inactive left pane.
    expect(useTerminalStore.getState().activeSessionId).toBe('s1');

    // Simulate clicking back into the blurred search input of the focused pane.
    first.focus();
    const focusedSearch = screen.getByRole('textbox', { name: 'search-s1' });
    const focusedPointerDown = fireEvent.pointerDown(focusedSearch, { button: 0, clientX: 200, clientY: 200 });
    expect(focusedPointerDown).toBe(true);
    focusedSearch.focus();
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(focusedSearch);
    expect(document.activeElement).not.toBe(first.terminal.textarea);

    // Clicking the search input in the inactive pane activates that pane without
    // swallowing pointerdown or stealing focus back to the terminal.
    const inactiveSearch = screen.getByRole('textbox', { name: 'search-s2' });
    const inactivePointerDown = fireEvent.pointerDown(inactiveSearch, { button: 0, clientX: 200, clientY: 200 });
    expect(inactivePointerDown).toBe(true);
    inactiveSearch.focus();
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
    expect(document.activeElement).toBe(inactiveSearch);
    expect(document.activeElement).not.toBe(second.terminal.textarea);
  });

  it('keeps focus inside inline AI inputs when clicked in focused and inactive split panes', async () => {
    renderPaneInlineAi = true;
    useAppStore.getState().setActiveSection('terminal');
    ['s1', 's2'].forEach((sessionId) => {
      useTerminalStore.getState().addSession({
        sessionId, title: sessionId, host: 'h', port: 22, username: 'u',
      });
    });
    const first = attachFocusController('s1');
    const second = attachFocusController('s2');

    render(<Terminal />);
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'split-right' }));
    expect(useTerminalStore.getState().activeSessionId).toBe('s1');

    // Clicking the inline AI input in the focused split pane must not steal focus back to xterm.
    first.focus();
    const focusedInput = screen.getByRole('textbox', { name: 'inline-ai-s1' });
    expect(fireEvent.pointerDown(focusedInput, { button: 0, clientX: 200, clientY: 200 })).toBe(true);
    focusedInput.focus();
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(focusedInput);
    expect(document.activeElement).not.toBe(first.terminal.textarea);

    // Clicking the inline AI input in an inactive split pane activates that pane without
    // swallowing pointerdown or refocusing the terminal textarea.
    const inactiveInput = screen.getByRole('textbox', { name: 'inline-ai-s2' });
    expect(fireEvent.pointerDown(inactiveInput, { button: 0, clientX: 200, clientY: 200 })).toBe(true);
    inactiveInput.focus();
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
    expect(document.activeElement).toBe(inactiveInput);
    expect(document.activeElement).not.toBe(second.terminal.textarea);
  });

  it('ignores backdrop clicks on the remote file drop dialog while allowing Escape to dismiss', () => {
    useAppStore.getState().setActiveSection('terminal');
    useTerminalStore.getState().addSession({
      sessionId: 'remote-drop-1',
      title: 'Prod',
      host: '10.0.0.10',
      port: 22,
      username: 'ops',
    });
    useTerminalStore.getState().setStatus('remote-drop-1', {
      sessionId: 'remote-drop-1',
      status: 'connected',
    });

    render(<Terminal />);
    expect(capturedTerminalFileDrop).toBeTypeOf('function');

    act(() => {
      capturedTerminalFileDrop!('remote-drop-1', ['/tmp/deploy.tar.gz']);
    });

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('preserves remaining group tab order when closing the last tab of a split group collapses the split', () => {
    useAppStore.getState().setActiveSection('terminal');
    const store = useTerminalStore.getState();
    for (const id of ['s1', 's2', 's3']) {
      store.addSession({ sessionId: id, title: id, host: 'host', port: 22, username: 'user' });
    }
    store.setWorkspaceSplit({
      kind: 'split',
      orientation: 'vertical',
      split: 0.5,
      first: { kind: 'group', id: 'first', sessionIds: ['s2', 's1'], activeSessionId: 's2' },
      second: { kind: 'group', id: 'second', sessionIds: ['s3'], activeSessionId: 's3' },
    });
    store.setWorkspaceFocusedSlot('second');
    store.setActiveSession('s3');

    render(<Terminal />);

    act(() => {
      useTerminalStore.getState().removeSession('s3');
    });

    expect(useTerminalStore.getState().workspaceSplit).toBeNull();
    expect(useTerminalStore.getState().sessions.map((session) => session.sessionId)).toEqual(['s2', 's1']);
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
  });
});
