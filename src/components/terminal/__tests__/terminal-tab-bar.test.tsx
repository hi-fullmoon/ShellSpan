import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TerminalTabBar } from '../terminal-tab-bar';
import { useTerminalBroadcastStore } from '@/stores/terminalBroadcastStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useAppStore } from '@/stores/appStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useFocusStore } from '@/stores/focusStore';
import { agentTerminalLeaseState } from '../agent-terminal-lease-state';
import { resolveTerminalTheme } from '../registry/terminal-registry';
import { beginSshConnection } from '@/lib/terminal/ssh-connection-attempt';

vi.mock('@/lib/ipc/tauri', () => ({
  invokeCloseSession: vi.fn().mockResolvedValue(undefined),
  invokeListAgentRuntimeSessions: vi.fn().mockResolvedValue({
    sessions: [],
    nextCursor: null,
  }),
  invokeCancelAgentRuntime: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

const initialState = useTerminalStore.getState();

function addSession(id: string, title: string): void {
  useTerminalStore.getState().addSession({
    sessionId: id,
    title,
    host: 'h',
    port: 22,
    username: 'u',
  });
}

describe('TerminalTabBar', () => {
  beforeEach(() => {
    useTerminalStore.setState(initialState, true);
  });

  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });

  it('cancels a pending SSH tab and removes its placeholder', () => {
    const store = useTerminalStore.getState();
    const id = store.beginConnectionAttempt({
      title: 'Connecting host', host: 'localhost', port: 22, username: 'operator', profileId: 'profile',
    });
    const attempt = beginSshConnection(id);
    try {
      render(<TerminalTabBar />);
      const tab = screen.getByRole('tab', { name: 'Connecting host' });
      expect(tab).toHaveAttribute('aria-busy', 'true');
      const cancelButton = screen.getByRole('button', { name: 'terminal.tab.cancelConnection' });
      expect(cancelButton).not.toHaveAttribute('title');
      fireEvent.click(cancelButton);
      expect(attempt.signal.aborted).toBe(true);
      expect(screen.queryByRole('tab', { name: 'Connecting host' })).not.toBeInTheDocument();
    } finally {
      attempt.finish();
    }
  });

  it('cancels the replacement connection while keeping the source tab', () => {
    const store = useTerminalStore.getState();
    const id = 'original-ssh';
    store.addSession({ sessionId: id, title: 'SSH terminal', host: 'localhost', port: 22, username: 'operator' }, 'profile');
    store.setStatus(id, { sessionId: id, status: 'connected' });
    store.setReconnecting(id, true);
    const attempt = beginSshConnection(id);
    try {
      render(<TerminalTabBar />);
      const tab = screen.getByRole('tab', { name: 'SSH terminal' });
      expect(tab).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'terminal.tab.cancelConnection' }));
      expect(attempt.signal.aborted).toBe(true);
      expect(screen.getByRole('tab', { name: 'SSH terminal' })).toBeInTheDocument();
      expect(useTerminalStore.getState().sessions[0]?.status).toBe('connected');
    } finally {
      attempt.finish();
    }
  });

  it('renders tabs and switches active session on click', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    render(<TerminalTabBar />);

    expect(screen.getByText('A')).toBeInTheDocument();
    expect(screen.getByText('B')).toBeInTheDocument();

    const tabs = screen.getAllByRole('tab');
    // Tabs activate on pointerdown (browser-tab behavior), not click.
    fireEvent.pointerDown(tabs[1], { button: 0 });
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
  });

  it('renders a connection placeholder as a busy tab without tab actions', () => {
    useTerminalStore.getState().beginConnectionAttempt({
      title: 'Pending Server', host: 'h', port: 22, username: 'u',
    }, 'attempt-1');
    const onTabContextMenu = vi.fn();

    render(<TerminalTabBar onTabContextMenu={onTabContextMenu} />);

    const tab = screen.getByRole('tab', { name: /Pending Server/ });
    expect(tab).toHaveAttribute('aria-busy', 'true');
    expect(within(tab).getByRole('status', { name: 'Loading' })).toBeInTheDocument();
    expect(within(tab).queryByRole('button')).not.toBeInTheDocument();

    fireEvent.contextMenu(tab, { clientX: 10, clientY: 20 });
    expect(onTabContextMenu).not.toHaveBeenCalled();
  });

  it('activates a tab via pointerup fallback when its pointerdown was missed', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    render(<TerminalTabBar />);

    const tabs = screen.getAllByRole('tab');
    // First tap lands on s1 and records the last pointerdown target.
    fireEvent.pointerDown(tabs[0], { button: 0 });
    expect(useTerminalStore.getState().activeSessionId).toBe('s1');

    // macOS tap-to-click can swallow the second tap's pointerdown entirely;
    // only its release reaches the tab. The fallback must still switch.
    fireEvent.pointerUp(tabs[1], { button: 0 });
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
  });

  it('does not activate a tab when a missed pointerdown releases on its close button', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    render(<TerminalTabBar />);

    const tabs = screen.getAllByRole('tab');
    fireEvent.pointerDown(tabs[1], { button: 0 });
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');

    // If WKWebView drops the pointerdown for this tap, only the release reaches
    // the close button. The fallback activation handler must leave the active
    // session alone so the button action does not also switch tabs.
    fireEvent.pointerUp(screen.getAllByLabelText('sessionTab.close')[0], { button: 0 });
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
  });

  it('does not activate on pointerup when the pointerdown landed on the same tab', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    render(<TerminalTabBar />);

    const tabs = screen.getAllByRole('tab');
    fireEvent.pointerDown(tabs[0], { button: 0 });
    fireEvent.pointerUp(tabs[0], { button: 0 });

    // s1 activated on pointerdown; the matching pointerup is a no-op.
    expect(useTerminalStore.getState().activeSessionId).toBe('s1');
  });

  it('does not activate a tab when a reorder drag ends on it', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    render(<TerminalTabBar />);

    document.body.classList.add('tab-dragging');
    try {
      const tabs = screen.getAllByRole('tab');
      fireEvent.pointerDown(tabs[0], { button: 0 });
      // A release that lands on another tab during a drag is a drop, not a
      // click: the active session must not switch.
      fireEvent.pointerUp(tabs[1], { button: 0 });
      expect(useTerminalStore.getState().activeSessionId).toBe('s1');
    } finally {
      document.body.classList.remove('tab-dragging');
    }
  });

  it('activates a tab on pointerup when the preceding pointerdown was outside any tab', () => {
    addSession('s1', 'A');
    render(<TerminalTabBar />);

    const outside = document.createElement('div');
    document.body.appendChild(outside);
    try {
      fireEvent.pointerDown(outside, { button: 0 });
      const tab = screen.getAllByRole('tab')[0];
      fireEvent.pointerUp(tab, { button: 0 });
      expect(useTerminalStore.getState().activeSessionId).toBe('s1');
    } finally {
      document.body.removeChild(outside);
    }
  });

  it('lays out adjacent tabs without gaps', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    addSession('s3', 'C');
    useTerminalStore.getState().setActiveSession('s2');

    render(<TerminalTabBar />);

    expect(screen.getByRole('tablist')).toHaveClass('gap-0');
    for (const tab of screen.getAllByRole('tab')) {
      expect(tab.querySelector('[data-tab-separator]')).not.toBeInTheDocument();
    }
  });

  it('renders insert indicators inside tab edges so they remain visible', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');

    const { rerender } = render(<TerminalTabBar externalInsertIndex={1} />);

    let tabs = screen.getAllByRole('tab');
    const gapIndicator = tabs[1].querySelector('[data-drop-indicator="left"]');
    expect(gapIndicator).toHaveClass('left-0');

    rerender(<TerminalTabBar externalInsertIndex={0} />);
    tabs = screen.getAllByRole('tab');
    const leadingIndicator = tabs[0].querySelector('[data-drop-indicator="left"]');
    expect(leadingIndicator).toHaveClass('left-0');

    rerender(<TerminalTabBar externalInsertIndex={2} />);
    tabs = screen.getAllByRole('tab');
    const trailingIndicator = tabs[1].querySelector('[data-drop-indicator="right"]');
    expect(trailingIndicator).toHaveClass('right-0');

    rerender(<TerminalTabBar externalInsertIndex={null} />);
    expect(document.querySelector('[data-drop-indicator]')).not.toBeInTheDocument();
  });

  it('shows grouped text-only tab actions and keeps them keyboard accessible', async () => {
    const user = userEvent.setup();
    const onSplitTab = vi.fn();
    addSession('s1', 'A');
    addSession('s2', 'B');
    useTerminalStore.getState().setActiveSession('s2');
    render(
      <TerminalTabBar
        onNewTabClick={vi.fn()}
        onSwitchTab={vi.fn()}
        onSplitTab={onSplitTab}
        canSplitTab={(direction) => direction === 'right'}
        onUnsplit={vi.fn()}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'terminal.tab.moreActions' });
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    const menu = within(await screen.findByRole('menu'));
    const labels = [
      'terminal.newSession.title', 'terminal.tabSwitcher.title', 'terminal.tab.splitRight',
      'terminal.tab.splitDown', 'terminal.tab.unsplit', 'terminal.tab.closeCurrent',
    ];
    for (const name of labels) {
      const item = menu.getByRole('menuitem', { name });
      expect(item.querySelector('svg')).toBeNull();
      expect(item).toHaveAttribute('data-size', 'sm');
      expect(item).toHaveClass('text-xs', 'leading-4');
      expect(item).toHaveAttribute('data-variant', 'default');
    }
    expect(menu.getAllByRole('group').map((group) => within(group).getAllByRole('menuitem').length))
      .toEqual([2, 3, 1, 1]);
    expect(menu.getAllByRole('separator')).toHaveLength(3);
    expect(menu.getByRole('menuitem', { name: 'terminal.tab.position' })).toBeInTheDocument();
    for (const divider of menu.getAllByRole('separator')) {
      expect(divider).toHaveAttribute('data-inset', 'true');
    }
    expect(menu.getByRole('menuitem', { name: 'terminal.tab.splitDown' })).toHaveAttribute('aria-disabled', 'true');

    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(menu.getByRole('menuitem', { name: 'terminal.tab.splitRight' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onSplitTab).toHaveBeenCalledWith('s2', 'right');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('close button asks for confirmation before removing a session', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    useTerminalStore.getState().setActiveSession('s2');

    render(
      <TerminalTabBar
        onNewTabClick={vi.fn()}
        onTabContextMenu={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'terminal.tab.moreActions' })).not.toHaveAttribute('title');
    const closeButtons = screen.getAllByLabelText('sessionTab.close');
    expect(closeButtons[0]).toHaveAttribute('aria-label', 'sessionTab.close');

    fireEvent.click(closeButtons[0]);
    // Session is kept until the dialog is confirmed
    expect(useTerminalStore.getState().sessions.some((s) => s.sessionId === 's1')).toBe(true);

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'common.close' })); });
    const state = useTerminalStore.getState();
    expect(state.sessions.some((s) => s.sessionId === 's1')).toBe(false);
    expect(state.activeSessionId).toBe('s2');
  });

  it('keeps the session when the close confirmation is cancelled', () => {
    addSession('s1', 'A');
    render(<TerminalTabBar />);

    fireEvent.click(screen.getByLabelText('sessionTab.close'));
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));

    expect(useTerminalStore.getState().sessions.some((s) => s.sessionId === 's1')).toBe(true);
  });

  it('opens the context menu on right-click with session and coords', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    const onTabContextMenu = vi.fn();

    render(<TerminalTabBar onTabContextMenu={onTabContextMenu} />);

    const tabs = screen.getAllByRole('tab');
    fireEvent.contextMenu(tabs[0], { clientX: 10, clientY: 20 });

    expect(onTabContextMenu).toHaveBeenCalledTimes(1);
    const [session, x, y] = onTabContextMenu.mock.calls[0];
    expect(session.sessionId).toBe('s1');
    expect(x).toBe(10);
    expect(y).toBe(20);
  });

  it('fires onNewTabClick when empty tab bar space is double-clicked', () => {
    addSession('s1', 'A');
    const onNewTabClick = vi.fn();
    const { container } = render(<TerminalTabBar onNewTabClick={onNewTabClick} />);

    fireEvent.doubleClick(container.querySelector('[data-terminal-tab-bar]')!);
    expect(onNewTabClick).toHaveBeenCalledTimes(1);
  });

  it('uses continuous full-height tabs with no outer inset or active shadow', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    useTerminalStore.getState().setActiveSession('s1');
    const { container } = render(<TerminalTabBar />);

    const tabBar = container.querySelector('[data-terminal-tab-bar]');
    expect(tabBar).toHaveClass('h-8', 'my-0', 'py-0', 'bg-app-surface-muted');
    const scrollArea = tabBar?.querySelector('[data-slot="scroll-area"]');
    expect(scrollArea).toHaveClass('h-8');
    expect(scrollArea).not.toHaveClass('isolate', 'z-10');
    expect(screen.getByRole('tablist')).toHaveClass('h-8', 'min-w-full', 'p-0', 'gap-0');
    for (const tab of screen.getAllByRole('tab')) {
      expect(tab.parentElement).toHaveClass('h-8');
      expect(tab.parentElement).not.toHaveClass('py-1');
      expect(tab).toHaveClass('h-8', 'min-w-28', 'max-w-60', 'px-1.5', 'gap-1', 'border-x');
      expect(tab).not.toHaveClass('w-42', 'border', 'shadow-xs');
    }
    expect(screen.getAllByRole('tab')[0]).toHaveClass('rounded-t-md', 'border-(--terminal-tab-border)', 'bg-app-surface', 'text-app-text');
    expect(screen.getAllByRole('tab')[1]).toHaveClass('border-transparent', 'bg-transparent', 'hover:bg-accent');

    expect(screen.queryByRole('button', { name: 'terminal.tab.moreActions' })).not.toBeInTheDocument();
  });

  it('wraps tab bar actions in a full-height [data-terminal-tab-actions] region', () => {
    addSession('s1', 'A');
    const { container } = render(<TerminalTabBar onNewTabClick={vi.fn()} />);

    const actions = container.querySelector('[data-terminal-tab-actions]');
    expect(actions).toBeInTheDocument();
    expect(actions).toHaveClass('relative', 'h-8', 'px-1', 'grow', 'shrink-0');
    expect(within(actions as HTMLElement).getByRole('button', { name: 'terminal.newSession.title' })).toBeInTheDocument();
    expect(within(actions as HTMLElement).getByRole('button', { name: 'terminal.tab.moreActions' })).toBeInTheDocument();
  });

  it('renders a visible new-tab button immediately after the tabs when onNewTabClick is provided', async () => {
    addSession('s1', 'A');
    const onNewTabClick = vi.fn();
    const { container, rerender } = render(<TerminalTabBar onNewTabClick={onNewTabClick} />);

    const scrollArea = container.querySelector<HTMLElement>('[data-slot="scroll-area"]')!;
    const actions = container.querySelector<HTMLElement>('[data-terminal-tab-actions]')!;
    const newTabButton = screen.getByRole('button', { name: 'terminal.newSession.title' });
    const moreActionsButton = screen.getByRole('button', { name: 'terminal.tab.moreActions' });

    expect(scrollArea).toHaveClass('flex-initial', 'min-w-0');
    expect(scrollArea).not.toHaveClass('flex-1');
    expect(actions).toHaveClass('grow', 'shrink-0');
    expect(scrollArea.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(newTabButton).toHaveClass('mr-auto', 'shrink-0', 'text-app-text-soft', 'hover:text-app-text-soft');
    expect(newTabButton).not.toHaveClass(
      'opacity-45',
      'transition-[color,background-color,opacity]',
      'hover:text-app-text',
      'group-hover/tabbar:opacity-100',
      'focus-visible:opacity-100',
    );
    expect(newTabButton).not.toHaveAttribute('title');
    expect(newTabButton).toHaveAttribute('data-shortcut-action', 'newTerminalTab');
    expect(newTabButton.compareDocumentPosition(moreActionsButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(newTabButton);
    expect(onNewTabClick).toHaveBeenCalledTimes(1);

    // Double-clicking the empty trailing region inside actions opens a new tab.
    fireEvent.doubleClick(actions);
    expect(onNewTabClick).toHaveBeenCalledTimes(2);

    // Double-clicking the button itself does not trigger the bar's empty-space handler.
    fireEvent.doubleClick(newTabButton);
    expect(onNewTabClick).toHaveBeenCalledTimes(2);

    // Inactive split groups omit the global shortcut hint badge.
    rerender(<TerminalTabBar activeGroup={false} onNewTabClick={onNewTabClick} />);
    expect(screen.getByRole('button', { name: 'terminal.newSession.title' })).not.toHaveAttribute('data-shortcut-action');

    // Without onNewTabClick, the tab list keeps flexing to fill the bar.
    rerender(<TerminalTabBar />);
    expect(screen.queryByRole('button', { name: 'terminal.newSession.title' })).not.toBeInTheDocument();
    expect(container.querySelector<HTMLElement>('[data-slot="scroll-area"]')).toHaveClass('flex-1');
  });

  it('does not fire onNewTabClick when a tab itself is double-clicked', () => {
    addSession('s1', 'A');
    const onNewTabClick = vi.fn();
    render(<TerminalTabBar onNewTabClick={onNewTabClick} />);

    fireEvent.doubleClick(screen.getByRole('tab'));
    expect(onNewTabClick).not.toHaveBeenCalled();
  });

  it('ignores ancestor dblclick synthesized across tabs or tab controls after a dropped trackpad release', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    const onNewTabClick = vi.fn();
    const { container } = render(<TerminalTabBar onNewTabClick={onNewTabClick} />);

    const tabBar = container.querySelector<HTMLElement>('[data-terminal-tab-bar]')!;
    const tablist = screen.getByRole('tablist');
    const [tabA, tabB] = screen.getAllByRole('tab');
    const slotA = tabA.parentElement!;
    const closeA = within(slotA).getByRole('button', { name: 'sessionTab.close' });
    const actions = container.querySelector<HTMLElement>('[data-terminal-tab-actions]')!;

    // 1. Double-tap Tab A where WKWebView drops the 2nd mouseup, then single-tap Tab B:
    // WebKit dispatches dblclick on the lowest common ancestor (role="tablist").
    fireEvent.mouseDown(tabA, { button: 0, detail: 1 });
    fireEvent.mouseUp(tabA, { button: 0, detail: 1 });
    fireEvent.mouseDown(tabA, { button: 0, detail: 2 });
    fireEvent.mouseUp(tabB, { button: 0, detail: 2 });
    fireEvent.doubleClick(tablist, { button: 0, detail: 2 });
    expect(onNewTabClick).not.toHaveBeenCalled();

    // 2. Second press on Tab A released on its sibling close button resolves to .session-tab-slot.
    fireEvent.mouseDown(tabA, { button: 0, detail: 1 });
    fireEvent.mouseUp(tabA, { button: 0, detail: 1 });
    fireEvent.mouseDown(tabA, { button: 0, detail: 2 });
    fireEvent.mouseUp(closeA, { button: 0, detail: 2 });
    fireEvent.doubleClick(slotA, { button: 0, detail: 2 });
    expect(onNewTabClick).not.toHaveBeenCalled();

    // 3. Dropped 2nd release on Tab A followed by a single tap on empty trailing space
    // resolves to [data-terminal-tab-bar] itself.
    fireEvent.mouseDown(tabA, { button: 0, detail: 1 });
    fireEvent.mouseUp(tabA, { button: 0, detail: 1 });
    fireEvent.mouseDown(tabA, { button: 0, detail: 2 });
    fireEvent.mouseUp(actions, { button: 0, detail: 2 });
    fireEvent.doubleClick(tabBar, { button: 0, detail: 2 });
    expect(onNewTabClick).not.toHaveBeenCalled();

    // 4. Genuine double-click on empty trailing space afterwards still opens a new session.
    fireEvent.mouseDown(actions, { button: 0, detail: 1 });
    fireEvent.mouseUp(actions, { button: 0, detail: 1 });
    fireEvent.mouseDown(actions, { button: 0, detail: 2 });
    fireEvent.mouseUp(actions, { button: 0, detail: 2 });
    fireEvent.doubleClick(actions, { button: 0, detail: 2 });
    expect(onNewTabClick).toHaveBeenCalledTimes(1);
  });

  it('reorders sessions via drag-to-reorder (s3 onto s1 -> [s3,s1,s2])', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    addSession('s3', 'C');
    useTerminalStore.getState().setActiveSession('s3');

    const reorderSpy = vi.spyOn(
      useTerminalStore.getState(),
      'reorderSessions',
    );

    render(<TerminalTabBar />);

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(3);

    const setRect = (el: HTMLElement, left: number, width: number): void => {
      el.getBoundingClientRect = vi.fn(() => ({
        left,
        right: left + width,
        top: 0,
        bottom: 24,
        x: left,
        y: 0,
        width,
        height: 24,
        toJSON: () => ({}),
      }));
    };
    setRect(tabs[0], 0, 100);
    setRect(tabs[1], 100, 100);
    setRect(tabs[2], 200, 100);

    await act(async () => {
      fireEvent.pointerDown(tabs[2], {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 250,
        clientY: 10,
      });
      // The first move must clear the PointerSensor's 10px activation
      // distance, or the drag never starts and the drop is a no-op.
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 262, clientY: 10 });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 50, clientY: 10 });
    });
    await act(async () => {
      fireEvent.pointerUp(document, { clientX: 50, clientY: 10 });
    });

    expect(reorderSpy).toHaveBeenCalledWith('s3', 0);
    expect(useTerminalStore.getState().sessions.map((s) => s.sessionId)).toEqual([
      's3',
      's1',
      's2',
    ]);
    expect(useTerminalStore.getState().activeSessionId).toBe('s3');
  });

  it('hands a tab drop to the split target without reordering tabs', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    const onTabDragEnd = vi.fn().mockReturnValue(true);
    const reorderSpy = vi.spyOn(useTerminalStore.getState(), 'reorderSessions');

    render(<TerminalTabBar onTabDragEnd={onTabDragEnd} />);
    const tabs = screen.getAllByRole('tab');
    tabs[0].getBoundingClientRect = vi.fn(() => ({
      left: 0, right: 100, top: 0, bottom: 24, x: 0, y: 0,
      width: 100, height: 24, toJSON: () => ({}),
    }));
    tabs[1].getBoundingClientRect = vi.fn(() => ({
      left: 100, right: 200, top: 0, bottom: 24, x: 100, y: 0,
      width: 100, height: 24, toJSON: () => ({}),
    }));

    await act(async () => {
      fireEvent.pointerDown(tabs[0], {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 50,
        clientY: 10,
      });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 60, clientY: 10 });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 60, clientY: 160 });
    });
    await act(async () => {
      fireEvent.pointerUp(document, { clientX: 60, clientY: 160 });
    });

    expect(onTabDragEnd).toHaveBeenCalled();
    expect(onTabDragEnd.mock.calls[0][0]).toBe('s1');
    expect(reorderSpy).not.toHaveBeenCalled();
  });

  it('keeps a pinned tab pinned when reordered within the pinned region', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    addSession('s3', 'C');
    useTerminalStore.getState().togglePin('s1');
    useTerminalStore.getState().togglePin('s2');

    render(<TerminalTabBar />);

    const tabs = screen.getAllByRole('tab');
    const setRect = (el: HTMLElement, left: number, width: number): void => {
      el.getBoundingClientRect = vi.fn(() => ({
        left,
        right: left + width,
        top: 0,
        bottom: 24,
        x: left,
        y: 0,
        width,
        height: 24,
        toJSON: () => ({}),
      }));
    };
    setRect(tabs[0], 0, 100);
    setRect(tabs[1], 100, 100);
    setRect(tabs[2], 200, 100);

    await act(async () => {
      fireEvent.pointerDown(tabs[0], {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 50,
        clientY: 10,
      });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 62, clientY: 10 });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 180, clientY: 10 });
    });
    await act(async () => {
      fireEvent.pointerUp(document, { clientX: 180, clientY: 10 });
    });

    const state = useTerminalStore.getState();
    expect(state.sessions.map((s) => s.sessionId)).toEqual(['s2', 's1', 's3']);
    expect(state.sessions.find((s) => s.sessionId === 's1')?.pinned).toBe(true);
  });

  it('unpins a pinned tab when dropped into the unpinned region', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    addSession('s3', 'C');
    useTerminalStore.getState().togglePin('s1');
    useTerminalStore.getState().togglePin('s2');

    render(<TerminalTabBar />);

    const tabs = screen.getAllByRole('tab');
    const setRect = (el: HTMLElement, left: number, width: number): void => {
      el.getBoundingClientRect = vi.fn(() => ({
        left,
        right: left + width,
        top: 0,
        bottom: 24,
        x: left,
        y: 0,
        width,
        height: 24,
        toJSON: () => ({}),
      }));
    };
    setRect(tabs[0], 0, 100);
    setRect(tabs[1], 100, 100);
    setRect(tabs[2], 200, 100);

    await act(async () => {
      fireEvent.pointerDown(tabs[0], {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 50,
        clientY: 10,
      });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 62, clientY: 10 });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 260, clientY: 10 });
    });
    await act(async () => {
      fireEvent.pointerUp(document, { clientX: 260, clientY: 10 });
    });

    const state = useTerminalStore.getState();
    expect(state.sessions.map((s) => s.sessionId)).toEqual(['s2', 's3', 's1']);
    expect(state.sessions.find((s) => s.sessionId === 's1')?.pinned).toBe(false);
    expect(state.sessions.find((s) => s.sessionId === 's2')?.pinned).toBe(true);
  });

  it('forces the default cursor via a body class while dragging', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');

    render(<TerminalTabBar />);
    const tabs = screen.getAllByRole('tab');
    tabs[0].getBoundingClientRect = vi.fn(() => ({
      left: 0, right: 100, top: 0, bottom: 24, x: 0, y: 0,
      width: 100, height: 24, toJSON: () => ({}),
    }));
    tabs[1].getBoundingClientRect = vi.fn(() => ({
      left: 100, right: 200, top: 0, bottom: 24, x: 100, y: 0,
      width: 100, height: 24, toJSON: () => ({}),
    }));

    expect(document.body.classList.contains('tab-dragging')).toBe(false);

    await act(async () => {
      fireEvent.pointerDown(tabs[0], {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 50,
        clientY: 10,
      });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 62, clientY: 10 });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 150, clientY: 10 });
    });
    expect(document.body.classList.contains('tab-dragging')).toBe(true);
    const overlayTab = Array.from(document.querySelectorAll<HTMLElement>('[data-session-tab="s1"]'))
      .find((tab) => tab !== tabs[0]);
    expect(overlayTab?.closest('[inert]')?.parentElement?.style.transform)
      .toContain('translate3d(152px, 12px, 0)');

    await act(async () => {
      fireEvent.pointerUp(document, { pointerType: 'mouse', clientX: 150, clientY: 10 });
    });
    expect(document.body.classList.contains('tab-dragging')).toBe(false);
  });

  it('does not start a drag when a trackpad tap is followed by a buttonless move', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    useTerminalStore.getState().setActiveSession('s2');
    const reorderSpy = vi.spyOn(useTerminalStore.getState(), 'reorderSessions');

    render(<TerminalTabBar />);
    const tabs = screen.getAllByRole('tab');

    await act(async () => {
      // Tap-to-click: the pointerdown arrives, but WKWebView can drop the
      // pointerup. The next move reports no buttons held, so it must end the
      // pending interaction instead of starting a drag.
      fireEvent.pointerDown(tabs[0], {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 50,
        clientY: 10,
      });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 0, clientX: 150, clientY: 10 });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 0, clientX: 250, clientY: 10 });
    });

    expect(reorderSpy).not.toHaveBeenCalled();
    // The tap still activates the tab via pointerdown.
    expect(useTerminalStore.getState().activeSessionId).toBe('s1');
    expect(useTerminalStore.getState().sessions.map((s) => s.sessionId)).toEqual(['s1', 's2']);
  });

  it('does not initiate a drag when clicking the close button (pointerDown stopped)', async () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    useTerminalStore.getState().setActiveSession('s2');

    render(<TerminalTabBar />);

    const closeButtons = screen.getAllByLabelText('sessionTab.close');
    fireEvent.pointerDown(closeButtons[0], { clientX: 5, clientY: 5 });
    fireEvent.click(closeButtons[0]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'common.close' })); });

    const state = useTerminalStore.getState();
    expect(state.sessions.some((s) => s.sessionId === 's1')).toBe(false);
    expect(state.sessions.map((s) => s.sessionId)).toEqual(['s2']);
  });

  it('shows a pin icon for pinned tabs and toggles pin on click', () => {
    addSession('s1', 'A');
    useTerminalStore.getState().togglePin('s1');

    const togglePinSpy = vi.spyOn(
      useTerminalStore.getState(),
      'togglePin',
    );

    render(<TerminalTabBar />);

    const pinButton = screen.getByLabelText('sessionTab.unpin');
    expect(pinButton).toBeInTheDocument();
    expect(pinButton.querySelector('svg')).toHaveClass('size-3');

    fireEvent.click(pinButton);
    expect(togglePinSpy).toHaveBeenCalledWith('s1');
  });

  it('shows a close button for unpinned tabs', () => {
    addSession('s1', 'A');

    render(<TerminalTabBar />);

    expect(screen.getByLabelText('sessionTab.close')).toBeInTheDocument();
    expect(screen.queryByLabelText('sessionTab.unpin')).not.toBeInTheDocument();
  });

  it('reserves the close action width and reveals it for keyboard focus', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    useTerminalStore.getState().setActiveSession('s1');
    render(<TerminalTabBar />);
    const tabs = screen.getAllByRole('tab');
    const close = tabs[1].nextElementSibling;
    expect(close).toHaveAttribute('aria-label', 'sessionTab.close');
    expect(tabs[1].firstElementChild).toHaveClass('mr-6');
    expect(close).toHaveClass('session-tab-action', 'invisible', 'group-focus-within/session-tab-slot:visible');
    expect(close).not.toHaveClass('hidden');
    fireEvent.keyDown(tabs[1], { key: 'Enter' });
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
    expect(close).not.toHaveClass('invisible');
    fireEvent.keyDown(tabs[0], { key: ' ' });
    expect(useTerminalStore.getState().activeSessionId).toBe('s1');
  });

  it('renders the session color as the active tab background without a top strip', () => {
    addSession('s1', 'A');
    useTerminalStore.getState().setTabColor('s1', '#ef4444');
    useTerminalStore.getState().setActiveSession('s1');

    render(<TerminalTabBar />);

    const tab = screen.getByRole('tab');
    expect(tab.querySelector('[data-tab-color]')).toBeNull();
    expect(tab.style.backgroundColor).toBe('color-mix(in srgb, #ef4444 25%, var(--app-bg))');
  });

  it('renders a subtler session background on an inactive tab', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    useTerminalStore.getState().setTabColor('s1', '#ef4444');
    useTerminalStore.getState().setActiveSession('s2');

    render(<TerminalTabBar />);

    expect(screen.getAllByRole('tab')[0].style.backgroundColor).toBe('color-mix(in srgb, #ef4444 8%, var(--app-surface-muted))');
  });

  it('uses the terminal theme for an uncolored active tab and restores app surface', () => {
    addSession('s1', 'A');
    const previousScheme = useAppStore.getState().terminalColorScheme;
    try {
      useAppStore.getState().setTerminalColorScheme('dracula');
      render(<TerminalTabBar />);
      const tab = screen.getByRole('tab');
      expect(tab.style.backgroundColor).toBe('rgb(40, 42, 54)');
      expect(tab.style.color).not.toBe('');
      expect(resolveTerminalTheme('dracula')?.background).toBe('#282a36');
      act(() => useTerminalStore.getState().setTabColor('s1', '#f97316'));
      expect(tab.style.backgroundColor).toBe('color-mix(in srgb, #f97316 25%, var(--app-bg))');
      expect(tab.style.color).toBe('');
      act(() => useTerminalStore.getState().setTabColor('s1', undefined));
      expect(tab.style.backgroundColor).toBe('rgb(40, 42, 54)');
      act(() => useAppStore.getState().setTerminalColorScheme('app'));
      expect(tab.style.backgroundColor).toBe('');
      expect(tab.style.color).toBe('');
      expect(tab).toHaveClass('bg-app-surface');
    } finally {
      act(() => useAppStore.getState().setTerminalColorScheme(previousScheme));
    }
  });

  it('draws the active tab border on the tab itself', () => {
    addSession('s1', 'A');
    useTerminalStore.getState().setActiveSession('s1');

    render(<TerminalTabBar />);

    const tab = screen.getByRole('tab');
    expect(tab).toHaveClass('rounded-t-md', 'border-x', 'border-(--terminal-tab-border)');
    expect(tab.querySelector('[data-active-tab-indicator]')).toBeNull();
    expect(tab.style.borderColor).toBe('');
  });

  it('preserves the chosen color while switching and removes the background when cleared', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    useTerminalStore.getState().setTabColor('s1', '#f97316');
    useTerminalStore.getState().setActiveSession('s1');
    render(<TerminalTabBar />);
    const [first, second] = screen.getAllByRole('tab');
    fireEvent.pointerDown(second, { button: 0 });
    expect(first.style.backgroundColor).toContain('8%');
    expect(useTerminalStore.getState().sessions.find((session) => session.sessionId === 's1')?.color).toBe('#f97316');
    fireEvent.keyDown(first, { key: 'Enter' });
    expect(first.style.backgroundColor).toContain('25%');
    act(() => useTerminalStore.getState().setTabColor('s1', undefined));
    expect(first.style.backgroundColor).toBe('');
    expect(first).toHaveClass('bg-app-surface', 'border-(--terminal-tab-border)');
    expect(first.querySelector('[data-tab-color]')).toBeNull();
  });

  it('keeps the active boundary neutral when a session color is set', () => {
    addSession('s1', 'A');
    useTerminalStore.getState().setTabColor('s1', '#ef4444');
    useTerminalStore.getState().setActiveSession('s1');

    render(<TerminalTabBar />);

    expect(screen.getByRole('tab').style.borderColor).toBe('');
  });

  it('does not draw a border on inactive tabs', () => {
    addSession('s1', 'A');
    addSession('s2', 'B');
    useTerminalStore.getState().setActiveSession('s2');

    render(<TerminalTabBar />);

    const inactiveTab = screen.getAllByRole('tab')[0];
    expect(inactiveTab).toHaveClass('border-transparent');
    expect(inactiveTab.querySelector('[data-active-tab-indicator]')).toBeNull();
  });

  it('hides the active broadcast badge on readOnly tabs while keeping the input lock badge', () => {
    addSession('s1', 'Primary');
    addSession('s2', 'Locked');
    const store = useTerminalStore.getState();
    store.setStatus('s1', { sessionId: 's1', status: 'connected' });
    store.setStatus('s2', { sessionId: 's2', status: 'connected' });
    store.toggleReadOnly('s2');
    useTerminalBroadcastStore.getState().configure('custom', ['s1', 's2']);

    try {
      render(<TerminalTabBar />);
      const primaryTab = screen.getByRole('tab', { name: 'Primary' });
      const lockedTab = screen.getByRole('tab', { name: /Locked/ });
      expect(within(primaryTab).getByRole('img', { name: 'terminal.broadcast.target' })).toBeInTheDocument();
      expect(lockedTab.querySelector('[data-terminal-input-lock]')).toBeInTheDocument();
      expect(within(lockedTab).queryByRole('img', { name: 'terminal.broadcast.target' })).toBeNull();
    } finally {
      useTerminalBroadcastStore.getState().configure('off');
    }
  });

  it('hides the active broadcast badge on tabs blocked by an Agent lease or foreground handoff', () => {
    addSession('s1', 'Primary');
    addSession('s2', 'AgentTab');
    addSession('s3', 'HandoffTab');
    const store = useTerminalStore.getState();
    store.setStatus('s1', { sessionId: 's1', status: 'connected' });
    store.setStatus('s2', { sessionId: 's2', status: 'connected' });
    store.setStatus('s3', { sessionId: 's3', status: 'connected' });
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => (
        session.sessionId === 's3' ? { ...session, foregroundHandoffActive: true } : session
      )),
    }));
    useTerminalBroadcastStore.getState().configure('custom', ['s1', 's2', 's3']);

    try {
      render(<TerminalTabBar />);
      const primaryTab = screen.getByRole('tab', { name: 'Primary' });
      const agentTab = screen.getByRole('tab', { name: 'AgentTab' });
      const handoffTab = screen.getByRole('tab', { name: 'HandoffTab' });
      expect(within(primaryTab).getByRole('img', { name: 'terminal.broadcast.target' })).toBeInTheDocument();
      expect(within(agentTab).getByRole('img', { name: 'terminal.broadcast.target' })).toBeInTheDocument();
      expect(within(handoffTab).queryByRole('img', { name: 'terminal.broadcast.target' })).toBeNull();

      act(() => {
        agentTerminalLeaseState.set({
          sessionId: 's2',
          agentSessionId: 'agent-1',
          taskId: 'task-1',
          operationId: 'op-1',
          acquiredAtUnixMs: 1_000,
          state: 'acquired',
          commandDisplay: 'ls',
          terminalOwned: true,
          inputBlocked: false,
          takeoverRequested: false,
          takeoverFailed: false,
          requestTakeover: vi.fn(),
        });
      });

      expect(within(agentTab).queryByRole('img', { name: 'terminal.broadcast.target' })).toBeNull();
    } finally {
      agentTerminalLeaseState.clearAll();
      useTerminalBroadcastStore.getState().configure('off');
    }
  });

  it('shows the inline restore control only while zoomed without triggering double-click new tab', () => {
    addSession('s1', 'Primary');
    const onNewTabClick = vi.fn();
    const onArrangePanes = vi.fn();

    const { rerender } = render(
      <TerminalTabBar
        forceVisible
        activeGroup
        paneZoom={{ zoomed: false, paneIndex: 1, paneCount: 2, shortcut: 'Ctrl+B Z' }}
        onNewTabClick={onNewTabClick}
        onArrangePanes={onArrangePanes}
      />,
    );

    expect(screen.queryByRole('button', { name: 'terminal.tab.maximizePane' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'terminal.tab.restoreZoom' })).toBeNull();

    rerender(
      <TerminalTabBar
        forceVisible
        activeGroup
        paneZoom={{ zoomed: true, paneIndex: 1, paneCount: 3, hiddenActivity: 'error', shortcut: 'Ctrl+B Z' }}
        onNewTabClick={onNewTabClick}
        onArrangePanes={onArrangePanes}
      />,
    );

    const restoreButton = screen.getByRole('button', { name: 'terminal.tab.restoreZoom' });
    expect(restoreButton).toHaveAttribute('aria-pressed', 'true');
    expect(restoreButton).toHaveAttribute('data-zoomed', 'true');
    expect(restoreButton).toHaveTextContent('terminal.tab.paneMaximized');
    expect(restoreButton).toHaveTextContent('1/3');
    expect(restoreButton.querySelector('[data-slot="terminal-pane-zoom-activity"]')).toHaveClass('bg-destructive');
    fireEvent.doubleClick(restoreButton);
    expect(onNewTabClick).not.toHaveBeenCalled();
    fireEvent.click(restoreButton);
    expect(onArrangePanes).toHaveBeenCalledWith('terminalZoomPane');
  });

  it('updates pane menu items and disables equalize/swap while zoomed', () => {
    addSession('s1', 'Primary');
    const onArrangePanes = vi.fn();

    render(
      <TerminalTabBar
        forceVisible
        activeGroup
        paneZoom={{ zoomed: true, paneIndex: 2, paneCount: 2, shortcut: 'Ctrl+B Z' }}
        onNewTabClick={vi.fn()}
        onSplitTab={vi.fn()}
        onArrangePanes={onArrangePanes}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'terminal.tab.moreActions' }));
    const restoreItem = screen.getByRole('menuitem', { name: /terminal\.tab\.restoreZoom/ });
    expect(restoreItem).toHaveTextContent('Ctrl+B Z');
    expect(screen.getByRole('menuitem', { name: 'settings.shortcuts.terminalEqualizePanes' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('menuitem', { name: 'settings.shortcuts.terminalSwapPane' })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(restoreItem);
    expect(onArrangePanes).toHaveBeenCalledWith('terminalZoomPane');
  });

  it('swaps the Agent target icon to the close icon only on close button hover/focus', () => {
    addSession('s1', 'Primary');
    const previousFocus = useFocusStore.getState();
    useFocusStore.setState({ enabled: true, targetSessionId: 's1' });
    try {
      render(<TerminalTabBar />);
      const actionButton = screen.getByRole('button', { name: 'sessionTab.close' });
      const targetIcon = within(actionButton).getByRole('img', { name: 'focus.agentTarget' });
      const closeIcon = actionButton.querySelector('svg.lucide-x');
      expect(actionButton).toHaveClass('group/close');
      expect(targetIcon).toHaveClass('group-hover/close:hidden', 'group-focus-visible/close:hidden');
      expect(targetIcon).not.toHaveClass('group-hover/session-tab-slot:hidden');
      expect(closeIcon).toHaveClass('hidden', 'group-hover/close:block', 'group-focus-visible/close:block');
      expect(closeIcon).not.toHaveClass('group-hover/session-tab-slot:block');
    } finally {
      useFocusStore.setState(previousFocus, true);
    }
  });

  it('shows a background Agent indicator on an inactive tab while leased and hides it when focused', () => {
    addSession('s1', 'Primary');
    addSession('s2', 'Other');
    useTerminalStore.getState().setActiveSession('s2');
    agentTerminalLeaseState.set({
      sessionId: 's1',
      agentSessionId: 'agent-1',
      taskId: 'task-1',
      operationId: 'op-1',
      acquiredAtUnixMs: 1,
      state: 'acquired',
      terminalOwned: true,
      inputBlocked: false,
      takeoverRequested: false,
      takeoverFailed: false,
      requestTakeover: vi.fn(),
    });
    try {
      render(<TerminalTabBar />);
      const primarySlot = screen.getByRole('tab', { name: 'Primary' }).parentElement as HTMLElement;
      const otherSlot = screen.getByRole('tab', { name: 'Other' }).parentElement as HTMLElement;
      const primaryAction = within(primarySlot).getByRole('button', { name: 'sessionTab.close' });
      const indicator = within(primaryAction).getByRole('img', { name: 'terminal.agentLease.turnRunning' });
      const closeIcon = primaryAction.querySelector('svg.lucide-x');
      expect(primaryAction).not.toHaveClass('invisible');
      expect(indicator).toHaveAttribute('data-terminal-agent-active');
      expect(indicator).toHaveClass('group-hover/close:hidden', 'group-focus-visible/close:hidden');
      expect(indicator.querySelector('svg')).toHaveClass('size-3.5');
      expect(indicator.querySelector('.terminal-agent-tab-orbit')).not.toBeNull();
      expect(indicator.querySelector('.terminal-agent-tab-spark')).not.toBeNull();
      expect(closeIcon).toHaveClass('hidden', 'group-hover/close:block', 'group-focus-visible/close:block');
      expect(within(otherSlot).queryByRole('img', { name: 'terminal.agentLease.turnRunning' })).toBeNull();

      act(() => useTerminalStore.getState().setActiveSession('s1'));
      expect(within(primarySlot).queryByRole('img', { name: 'terminal.agentLease.turnRunning' })).toBeNull();

      act(() => useTerminalStore.getState().setActiveSession('s2'));
      expect(within(primaryAction).getByRole('img', { name: 'terminal.agentLease.turnRunning' })).toBeInTheDocument();

      act(() => useTerminalStore.getState().togglePin('s1'));
      const primaryTab = screen.getByRole('tab', { name: 'Primary' });
      const inlineIndicator = within(primaryTab).getByRole('img', { name: 'terminal.agentLease.turnRunning' });
      expect(inlineIndicator).toHaveAttribute('data-terminal-agent-active');
      expect(inlineIndicator.querySelector('.terminal-agent-tab-orbit')).not.toBeNull();
      expect(within(primarySlot).getByRole('button', { name: 'sessionTab.unpin' })).toBeInTheDocument();
      act(() => useTerminalStore.getState().togglePin('s1'));

      act(() => {
        agentTerminalLeaseState.update('s1', 'op-1', (lease) => ({ ...lease, waitingForUserAction: true }));
      });
      expect(within(primarySlot).queryByRole('img', { name: 'terminal.agentLease.turnRunning' })).toBeNull();
    } finally {
      agentTerminalLeaseState.clearAll();
    }
  });

  it('keeps regular top tabs uncluttered, shows only the active sandbox slot, and switches or cleans up sandboxes via the popover', async () => {
    const previousAiSettings = useAiSettingsStore.getState();
    useAiSettingsStore.setState({
      agentSandboxEnabled: true,
      agentSandboxNetworkMode: 'devRegistries',
      agentSandboxNetworkAllowlist: [],
    });

    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 'r1', title: '175.178.66.45', host: '175.178.66.45', port: 22, username: 'root' });
    store.addSession({ sessionId: 'r2', title: 'zsh', host: 'local', port: 0, username: 'demo' });
    store.addSession({
      sessionId: 'sb1',
      title: 'Write demo poem',
      host: 'local',
      port: 0,
      username: 'demo',
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-1',
          kind: 'macNono',
          workspaceRoot: '/tmp/ws-poem',
          policyDigest: 'd1',
          networkMode: 'devRegistries',
        },
      },
    });
    store.addSession({
      sessionId: 'sb2',
      title: 'Inspect Nginx 502',
      host: 'local',
      port: 0,
      username: 'demo',
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-2',
          kind: 'macNono',
          workspaceRoot: '/tmp/ws-nginx',
          policyDigest: 'd2',
          networkMode: 'blocked',
        },
      },
    });
    store.addSession({
      sessionId: 'sb3',
      title: 'Rename scripts',
      host: 'local',
      port: 0,
      username: 'demo',
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-3',
          kind: 'macNono',
          workspaceRoot: '/tmp/ws-rename',
          policyDigest: 'd3',
          networkMode: 'blocked',
        },
      },
    });
    store.setStatus('r1', { sessionId: 'r1', status: 'connected' });
    store.setStatus('r2', { sessionId: 'r2', status: 'connected' });
    store.setStatus('sb1', { sessionId: 'sb1', status: 'connected' });
    store.setStatus('sb2', { sessionId: 'sb2', status: 'connected' });
    store.setStatus('sb3', { sessionId: 'sb3', status: 'disconnected' });
    store.setActiveSession('r1');

    try {
      const { container } = render(<TerminalTabBar onNewTabClick={vi.fn()} />);

      // Regular tab strip renders only the 2 regular terminals while a regular tab is active.
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['175.178.66.45', 'zsh']);

      // Right-side sandbox trigger shows count and drift attention dot.
      const trigger = container.querySelector<HTMLButtonElement>('[data-slot="terminal-sandbox-popover-trigger"]')!;
      expect(trigger).toBeInTheDocument();
      expect(trigger).toHaveTextContent('3');
      expect(trigger.querySelector('[data-slot="terminal-sandbox-attention-dot"]')).toBeInTheDocument();

      // Opening popover lists all 3 sandboxes and allows switching directly to one.
      fireEvent.click(trigger);
      const nginxRow = document.querySelector<HTMLElement>('[data-sandbox-popover-item="sb2"]')!;
      expect(nginxRow).toBeInTheDocument();
      fireEvent.click(within(nginxRow).getByRole('button', { name: /Inspect Nginx 502/ }));

      expect(useTerminalStore.getState().activeSessionId).toBe('sb2');
      // Only the active sandbox appears flush after regular tabs in the top strip.
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
        '175.178.66.45',
        'zsh',
        'Inspect Nginx 502',
      ]);
      expect(screen.getByRole('tab', { name: 'Inspect Nginx 502' }).querySelector('[data-terminal-sandbox-tab-icon]'))
        .toHaveAttribute('data-sandbox-state', 'drifted');

      // Closing a running sandbox tab opens the confirmation dialog with sandbox workspace and warning (not demo@local:0).
      const sandboxTabSlot = screen.getByRole('tab', { name: 'Inspect Nginx 502' }).parentElement as HTMLElement;
      fireEvent.click(within(sandboxTabSlot).getByRole('button', { name: 'sessionTab.close' }));
      const closeDetails = document.querySelector<HTMLElement>('[data-terminal-close-details]')!;
      expect(closeDetails).toHaveTextContent('/tmp/ws-nginx');
      expect(closeDetails).toHaveTextContent('terminal.sandbox.closeWarning');
      expect(closeDetails).not.toHaveTextContent('demo@local:0');
      fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));

      // Re-open popover and clean up the exited sandbox without confirmation.
      fireEvent.click(trigger);
      const cleanupBtn = document.querySelector<HTMLButtonElement>('[data-slot="terminal-sandbox-cleanup"]')!;
      await act(async () => {
        fireEvent.click(cleanupBtn);
      });
      expect(useTerminalStore.getState().sessions.some((s) => s.sessionId === 'sb3')).toBe(false);
      expect(trigger).toHaveTextContent('2');
    } finally {
      useAiSettingsStore.setState(previousAiSettings, true);
    }
  });

  it('resets sandbox popover open state when the last sandbox closes so later sandboxes do not auto-open it', async () => {
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 'r1', title: '175.178.66.45', host: '175.178.66.45', port: 22, username: 'root' });
    store.addSession({
      sessionId: 'sb1',
      title: 'Old sandbox',
      host: 'local',
      port: 0,
      username: 'demo',
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-old',
          kind: 'macNono',
          workspaceRoot: '/tmp/ws-old',
          policyDigest: 'd1',
          networkMode: 'blocked',
        },
      },
    });
    store.setStatus('sb1', { sessionId: 'sb1', status: 'disconnected' });
    store.setActiveSession('r1');

    const { container } = render(<TerminalTabBar onNewTabClick={vi.fn()} />);
    const trigger = container.querySelector<HTMLButtonElement>('[data-slot="terminal-sandbox-popover-trigger"]')!;
    fireEvent.click(trigger);
    expect(document.querySelector('[data-sandbox-popover-item="sb1"]')).toBeInTheDocument();

    // Clean up the only sandbox while popover is open.
    const cleanupBtn = document.querySelector<HTMLButtonElement>('[data-slot="terminal-sandbox-cleanup"]')!;
    await act(async () => {
      fireEvent.click(cleanupBtn);
    });
    expect(container.querySelector('[data-slot="terminal-sandbox-popover-trigger"]')).toBeNull();

    // Later adding a new sandbox must NOT auto-open the popover.
    act(() => {
      useTerminalStore.getState().addSession({
        sessionId: 'sb2',
        title: 'Fresh sandbox',
        host: 'local',
        port: 0,
        username: 'demo',
        ptyInfo: {
          transportKind: 'localPty',
          sandboxBinding: {
            agentSessionId: 'agent-fresh',
            kind: 'macNono',
            workspaceRoot: '/tmp/ws-fresh',
            policyDigest: 'd2',
            networkMode: 'blocked',
          },
        },
      });
    });
    expect(container.querySelector('[data-slot="terminal-sandbox-popover-trigger"]')).toBeInTheDocument();
    expect(document.querySelector('[data-sandbox-popover-item="sb2"]')).toBeNull();
  });

  it('opens the sandbox popover on hover in the top tab bar', () => {
    vi.useFakeTimers();
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 'r1', title: 'zsh', host: 'local', port: 0, username: '' });
    store.addSession({
      sessionId: 'sb1',
      title: 'Hover top sandbox',
      host: 'local',
      port: 0,
      username: 'demo',
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-top-hover',
          kind: 'macNono',
          workspaceRoot: '/tmp/ws-top-hover',
          policyDigest: 'd1',
          networkMode: 'blocked',
        },
      },
    });
    store.setActiveSession('r1');

    try {
      const { container } = render(<TerminalTabBar onNewTabClick={vi.fn()} />);
      const trigger = container.querySelector<HTMLButtonElement>('[data-slot="terminal-sandbox-popover-trigger"]')!;
      expect(document.querySelector('[data-sandbox-popover-item="sb1"]')).toBeNull();

      fireEvent.mouseEnter(trigger);
      expect(document.querySelector('[data-sandbox-popover-item="sb1"]')).toBeInTheDocument();

      fireEvent.mouseLeave(trigger);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(document.querySelector('[data-sandbox-popover-item="sb1"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('animates the top inline sandbox tab out when switching to a regular tab', () => {
    vi.useFakeTimers();
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 'r1', title: 'zsh', host: 'local', port: 0, username: '' });
    store.addSession({
      sessionId: 'sb1',
      title: 'Top exit sandbox',
      host: 'local',
      port: 0,
      username: 'demo',
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-top-exit',
          kind: 'macNono',
          workspaceRoot: '/tmp/ws-top-exit',
          policyDigest: 'd1',
          networkMode: 'blocked',
        },
      },
    });
    store.setActiveSession('sb1');

    try {
      const { container } = render(<TerminalTabBar onNewTabClick={vi.fn()} />);
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['zsh', 'Top exit sandbox']);

      act(() => {
        useTerminalStore.getState().setActiveSession('r1');
      });

      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['zsh']);
      const exiting = container.querySelector<HTMLElement>('[data-sandbox-tab-exiting="sb1"]');
      expect(exiting).toBeInTheDocument();
      expect(exiting).toHaveAttribute('aria-hidden', 'true');
      expect(exiting).toHaveClass('sandbox-tab-exit-horizontal');

      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(container.querySelector('[data-sandbox-tab-exiting="sb1"]')).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(container.querySelector('[data-sandbox-tab-exiting]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
