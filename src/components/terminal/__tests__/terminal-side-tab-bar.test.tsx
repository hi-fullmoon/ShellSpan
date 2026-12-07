import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  TerminalSideTabBar,
  type TerminalSideTabGroup,
} from '../terminal-side-tab-bar';
import {
  useAppStore,
  DEFAULT_TERMINAL_SIDE_TAB_WIDTH,
  MIN_TERMINAL_SIDE_TAB_WIDTH,
} from '@/stores/appStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';

const mockCloseTerminal = vi.fn().mockResolvedValue(true);

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params && 'index' in params ? `${key}:${params.index}` : key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

vi.mock('@/hooks/useCloseTerminal', () => ({
  useCloseTerminal: () => mockCloseTerminal,
}));

function makeSession(sessionId: string, title: string, overrides?: Partial<TerminalSession>): TerminalSession {
  return {
    sessionId,
    title,
    host: 'example.com',
    port: 22,
    username: 'root',
    status: 'connected',
    ...overrides,
  };
}

describe('TerminalSideTabBar', () => {
  beforeEach(() => {
    mockCloseTerminal.mockClear();
    useTerminalStore.setState({ sessions: [], activeSessionId: null });
    useAppStore.setState({
      terminalTabPosition: 'left',
      terminalSideTabWidth: DEFAULT_TERMINAL_SIDE_TAB_WIDTH,
      terminalSideTabCollapsed: false,
      terminalHideSingleTabBar: false,
    });
  });

  it('renders vertical tabs, activates on pointerdown, and supports keyboard resize and collapse', () => {
    const sessions = [makeSession('s1', 'prod-web'), makeSession('s2', 'staging-db')];
    const onTabActivate = vi.fn();
    const onNewTabClick = vi.fn();

    const { container } = render(
      <TerminalSideTabBar
        position="left"
        sessions={sessions}
        activeSessionId="s1"
        groups={null}
        onNewTabClick={onNewTabClick}
        onTabActivate={onTabActivate}
        onTabReorder={vi.fn()}
      />,
    );

    const aside = container.querySelector('[data-terminal-side-tab-bar="left"]');
    expect(aside).toBeInTheDocument();
    expect(container.querySelector('[data-terminal-side-tab-header]')).toHaveClass('h-8', 'pl-2', 'pr-1');
    const tablist = screen.getByRole('tablist');
    expect(tablist).toHaveAttribute('aria-orientation', 'vertical');
    expect(tablist.parentElement).toHaveClass('p-1', 'gap-1');

    const tab1 = screen.getByRole('tab', { name: 'prod-web' });
    const tab2 = screen.getByRole('tab', { name: 'staging-db' });
    expect(tab1).toHaveAttribute('aria-selected', 'true');
    expect(tab1).toHaveClass('px-1.5');
    expect(tab1.parentElement?.querySelector('[data-slot="session-tab-action"]')).toHaveClass('right-1!');
    expect(tab2).toHaveAttribute('aria-selected', 'false');
    expect(tab2).toHaveClass('group-hover/session-tab-slot:bg-accent/65', 'group-hover/session-tab-slot:text-foreground');

    fireEvent.pointerDown(tab2, { button: 0 });
    expect(onTabActivate).toHaveBeenCalledWith(null, 's2');

    // Keyboard resize widens and resets on double click
    const divider = screen.getByRole('separator', { name: 'terminal.tab.resizeSidebar' });
    fireEvent.keyDown(divider, { key: 'ArrowRight' });
    expect(useAppStore.getState().terminalSideTabWidth).toBe(DEFAULT_TERMINAL_SIDE_TAB_WIDTH + 12);
    fireEvent.doubleClick(divider);
    expect(useAppStore.getState().terminalSideTabWidth).toBe(DEFAULT_TERMINAL_SIDE_TAB_WIDTH);

    // Collapse to icon rail and expand back
    fireEvent.click(screen.getByRole('button', { name: 'terminal.tab.collapseSidebar' }));
    expect(useAppStore.getState().terminalSideTabCollapsed).toBe(true);
    expect(container.querySelector('[data-terminal-side-tab-bar="left"]')).toHaveAttribute('data-collapsed', 'true');
    expect(container.querySelector('[data-terminal-side-tab-header]')).toHaveClass('h-8');

    // Tabs remain accessible in the collapsed rail using unified icons and no redundant connected dots
    onTabActivate.mockClear();
    const collapsedTab1 = screen.getByRole('tab', { name: 'prod-web' });
    const collapsedTab2 = screen.getByRole('tab', { name: 'staging-db' });
    expect(collapsedTab1).toHaveAttribute('aria-selected', 'true');
    expect(collapsedTab1).toHaveClass('size-6.5', 'shrink-0');
    expect(collapsedTab2).toHaveTextContent('');
    expect(collapsedTab2.querySelector('[data-collapsed-tab-icon="remote"]')).toBeInTheDocument();
    expect(collapsedTab2.querySelector('[data-slot="collapsed-tab-badge"]')).toBeNull();
    expect(collapsedTab1.parentElement?.querySelector('[data-slot="collapsed-tab-indicator"]')).toBeNull();
    fireEvent.click(collapsedTab2);
    expect(onTabActivate).toHaveBeenCalledTimes(1);
    expect(onTabActivate).toHaveBeenCalledWith(null, 's2');

    fireEvent.click(screen.getByRole('button', { name: 'terminal.tab.expandSidebar' }));
    expect(useAppStore.getState().terminalSideTabCollapsed).toBe(false);
  });

  it('renders grouped panes when split and targets the chosen group on activation or new tab', () => {
    const s1 = makeSession('s1', 'API');
    const s2 = makeSession('s2', 'Worker');
    const s3 = makeSession('s3', 'Logs');
    const groups: TerminalSideTabGroup[] = [
      { id: 'first', index: 1, sessions: [s1], activeSessionId: 's1', focused: true, zoomed: false },
      { id: 'second', index: 2, sessions: [s2, s3], activeSessionId: 's2', focused: false, zoomed: false },
    ];
    const onFocusGroup = vi.fn();
    const onTabActivate = vi.fn();
    const onNewTabClick = vi.fn();

    const { container } = render(
      <TerminalSideTabBar
        position="right"
        sessions={[s1, s2, s3]}
        activeSessionId="s1"
        groups={groups}
        onNewTabClick={onNewTabClick}
        onFocusGroup={onFocusGroup}
        onTabActivate={onTabActivate}
        onTabReorder={vi.fn()}
      />,
    );

    const groupOne = container.querySelector<HTMLElement>('[data-terminal-side-group="first"]')!;
    const groupTwo = container.querySelector<HTMLElement>('[data-terminal-side-group="second"]')!;
    expect(groupOne).toHaveAttribute('data-focused', 'true');
    expect(groupTwo).not.toHaveAttribute('data-focused');

    // Unfocused group's active session is marked as pane-active while focused group's active session is aria-selected
    expect(within(groupOne).getByRole('tab', { name: 'API' })).toHaveAttribute('aria-selected', 'true');
    expect(within(groupTwo).getByRole('tab', { name: 'Worker' })).toHaveAttribute('aria-selected', 'false');
    expect(within(groupTwo).getByRole('tab', { name: 'Worker' })).toHaveAttribute('data-pane-active', 'true');

    // Clicking Pane 2 header focuses Pane 2
    fireEvent.click(within(groupTwo).getByRole('button', { name: /terminal\.tab\.paneGroup:2/ }));
    expect(onFocusGroup).toHaveBeenCalledWith('second');

    // Clicking the + button on Pane 2 requests a new tab for Pane 2
    fireEvent.click(within(groupTwo).getByRole('button', { name: 'terminal.newSession.title' }));
    expect(onNewTabClick).toHaveBeenCalledWith('second');

    // Clicking a tab inside Pane 2 passes slot="second"
    fireEvent.pointerDown(within(groupTwo).getByRole('tab', { name: 'Logs' }), { button: 0 });
    expect(onTabActivate).toHaveBeenCalledWith('second', 's3');
  });

  it('hides when terminalHideSingleTabBar is enabled with a single unsplit session', () => {
    useAppStore.setState({ terminalHideSingleTabBar: true });
    const { container } = render(
      <TerminalSideTabBar
        position="left"
        sessions={[makeSession('s1', 'Solo')]}
        activeSessionId="s1"
        groups={null}
        onNewTabClick={vi.fn()}
        onTabActivate={vi.fn()}
        onTabReorder={vi.fn()}
      />,
    );

    expect(container.querySelector('[data-terminal-side-tab-bar]')).toBeNull();
  });

  it('exposes split, arrange, and tab position controls in the actions menu', async () => {
    const user = userEvent.setup();
    const onSplitTab = vi.fn();
    const onUnsplit = vi.fn();
    const s1 = makeSession('s1', 'One');
    const s2 = makeSession('s2', 'Two');
    const groups: TerminalSideTabGroup[] = [
      { id: 'first', index: 1, sessions: [s1], activeSessionId: 's1', focused: true, zoomed: false },
      { id: 'second', index: 2, sessions: [s2], activeSessionId: 's2', focused: false, zoomed: false },
    ];

    render(
      <TerminalSideTabBar
        position="left"
        sessions={[s1, s2]}
        activeSessionId="s1"
        groups={groups}
        onNewTabClick={vi.fn()}
        onSwitchTab={vi.fn()}
        onSplitTab={onSplitTab}
        canSplitTab={() => true}
        onArrangePanes={vi.fn()}
        onUnsplit={onUnsplit}
        onTabActivate={vi.fn()}
        onTabReorder={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'terminal.tab.moreActions' }));
    const menu = within(await screen.findByRole('menu'));
    expect(menu.getByRole('menuitem', { name: 'terminal.tab.splitRight' })).toBeInTheDocument();
    expect(menu.getByRole('menuitem', { name: 'terminal.tab.splitDown' })).toBeInTheDocument();
    expect(menu.getByRole('menuitem', { name: 'terminal.tab.unsplit' })).toBeInTheDocument();
    expect(menu.getByRole('menuitem', { name: 'terminal.tab.position' })).toBeInTheDocument();

    await user.click(menu.getByRole('menuitem', { name: 'terminal.tab.unsplit' }));
    expect(onUnsplit).toHaveBeenCalledTimes(1);
  });

  it('does not render a duplicate inline restore zoom button when zoomed while keeping the actions menu item', async () => {
    const user = userEvent.setup();
    const onArrangePanes = vi.fn();
    const s1 = makeSession('s1', 'One');
    const s2 = makeSession('s2', 'Two');
    const groups: TerminalSideTabGroup[] = [
      { id: 'first', index: 1, sessions: [s1], activeSessionId: 's1', focused: false, zoomed: false },
      { id: 'second', index: 2, sessions: [s2], activeSessionId: 's2', focused: true, zoomed: true },
    ];
    const paneZoom = { zoomed: true, paneIndex: 2, paneCount: 2, shortcut: 'Ctrl+B Z' };

    const { container } = render(
      <TerminalSideTabBar
        position="left"
        sessions={[s1, s2]}
        activeSessionId="s2"
        groups={groups}
        paneZoom={paneZoom}
        onNewTabClick={vi.fn()}
        onSplitTab={vi.fn()}
        canSplitTab={() => true}
        onArrangePanes={onArrangePanes}
        onUnsplit={vi.fn()}
        onTabActivate={vi.fn()}
        onTabReorder={vi.fn()}
      />,
    );

    expect(container.querySelector('[data-slot="terminal-pane-zoom"]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'terminal.tab.restoreZoom' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'terminal.tab.moreActions' }));
    const menu = within(await screen.findByRole('menu'));
    const restoreItem = menu.getByRole('menuitem', { name: /terminal\.tab\.restoreZoom/ });
    expect(restoreItem).toHaveTextContent('Ctrl+B Z');
    await user.click(restoreItem);
    expect(onArrangePanes).toHaveBeenCalledWith('terminalZoomPane');

    // Collapsed rail also omits a duplicate zoom button
    fireEvent.click(screen.getByRole('button', { name: 'terminal.tab.collapseSidebar' }));
    expect(container.querySelector('[data-slot="terminal-pane-zoom"]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'terminal.tab.restoreZoom' })).toBeNull();
  });

  it('sizes the drag preview to the source tab width instead of forcing a wider fixed width', async () => {
    useAppStore.setState({ terminalSideTabWidth: MIN_TERMINAL_SIDE_TAB_WIDTH });
    const sessions = [makeSession('s1', '8.216.9.10'), makeSession('s2', '175.178.66.45')];

    render(
      <TerminalSideTabBar
        position="left"
        sessions={sessions}
        activeSessionId="s1"
        groups={null}
        onNewTabClick={vi.fn()}
        onTabActivate={vi.fn()}
        onTabReorder={vi.fn()}
      />,
    );

    const sourceTab = screen.getByRole('tab', { name: '8.216.9.10' });
    const sourceSlot = sourceTab.parentElement!;
    const mockRect = () => ({
      left: 6,
      right: 122,
      top: 38,
      bottom: 66,
      x: 6,
      y: 38,
      width: 116,
      height: 28,
      toJSON: () => ({}),
    });
    vi.spyOn(sourceSlot, 'getBoundingClientRect').mockImplementation(mockRect);
    vi.spyOn(sourceTab, 'getBoundingClientRect').mockImplementation(mockRect);

    await act(async () => {
      fireEvent.pointerDown(sourceTab, {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 40,
        clientY: 52,
      });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 40, clientY: 66 });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 80, clientY: 96 });
    });

    const overlayTab = Array.from(document.querySelectorAll<HTMLElement>('[data-session-tab="s1"]'))
      .find((tab) => tab !== sourceTab);
    expect(overlayTab).toBeDefined();
    expect(overlayTab).toHaveClass('session-tab-drag-preview', 'w-full', 'max-w-44');
    expect(overlayTab).not.toHaveClass('w-44');
    expect(overlayTab?.firstElementChild).not.toHaveClass('pr-5');

    const overlayWrapper = overlayTab?.closest('[inert]')?.parentElement;
    expect(overlayWrapper?.style.width).toBe('116px');

    await act(async () => {
      fireEvent.pointerUp(document, { pointerType: 'mouse', clientX: 80, clientY: 96 });
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(document.querySelectorAll('[data-session-tab="s1"]')).toHaveLength(1);
  });

  it('renders unified session type icons, status/meta badges, and pinned divider without pane index headers when collapsed', () => {
    useAppStore.setState({ terminalSideTabCollapsed: true });
    const pinnedRemote = makeSession('s1', '175.178.66.45', { pinned: true, color: '#10b981' });
    const localSession = makeSession('s2', 'zsh', { host: 'local', port: 0, username: '', readOnly: true });
    const disconnectedRemote = makeSession('s3', '10.0.0.10', { status: 'disconnected' });
    const sandboxSession = makeSession('s4', 'sandbox', {
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-1',
          kind: 'macNono',
          workspaceRoot: '/tmp/workspace',
          policyDigest: 'digest-1',
          networkMode: 'blocked',
        },
      },
      unreadCommand: 'completed',
    });
    const groups: TerminalSideTabGroup[] = [
      { id: 'first', index: 1, sessions: [pinnedRemote, localSession], activeSessionId: 's2', focused: true, zoomed: false },
      { id: 'second', index: 2, sessions: [disconnectedRemote, sandboxSession], activeSessionId: 's3', focused: false, zoomed: false },
    ];

    const { container } = render(
      <TerminalSideTabBar
        position="left"
        sessions={[pinnedRemote, localSession, disconnectedRemote, sandboxSession]}
        activeSessionId="s2"
        groups={groups}
        onNewTabClick={vi.fn()}
        onTabActivate={vi.fn()}
        onTabReorder={vi.fn()}
      />,
    );

    const groupOne = container.querySelector<HTMLElement>('[data-terminal-side-group="first"]')!;
    const groupTwo = container.querySelector<HTMLElement>('[data-terminal-side-group="second"]')!;
    expect(groupOne).toHaveAttribute('data-focused', 'true');
    expect(groupTwo).not.toHaveAttribute('data-focused');
    expect(groupOne.querySelector('[data-slot="collapsed-pinned-divider"]')).toBeInTheDocument();
    expect(container.querySelector('[data-terminal-side-group-header]')).toBeNull();

    // Unified icon kinds
    const tab1 = within(groupOne).getByRole('tab', { name: '175.178.66.45' });
    const tab2 = within(groupOne).getByRole('tab', { name: 'zsh · terminal.inputLock.label' });
    const tab3 = within(groupTwo).getByRole('tab', { name: '10.0.0.10' });
    const tab4 = within(groupTwo).getByRole('tab', { name: 'sandbox' });

    expect(tab1.querySelector('[data-collapsed-tab-icon="remote"]')).toBeInTheDocument();
    expect(tab1.querySelector('[data-slot="collapsed-tab-meta"]')).toHaveAttribute('data-meta-kind', 'pinned');
    expect(tab2.querySelector('[data-collapsed-tab-icon="local"]')).toBeInTheDocument();
    expect(tab2.querySelector('[data-slot="collapsed-tab-meta"]')).toHaveAttribute('data-meta-kind', 'readonly');
    expect(tab2).toHaveAttribute('aria-selected', 'true');

    expect(tab3.querySelector('[data-collapsed-tab-icon="remote"]')).toHaveClass('opacity-55');
    expect(tab3.querySelector('[data-slot="collapsed-tab-badge"]')).toHaveAttribute('data-badge-kind', 'disconnected');
    expect(tab3).toHaveAttribute('data-pane-active', 'true');

    expect(tab4.querySelector('[data-collapsed-tab-icon="sandbox"]')).toBeInTheDocument();
    expect(tab4.querySelector('[data-slot="collapsed-tab-badge"]')).toHaveAttribute('data-badge-kind', 'unread');
  });

  it('supports drag-and-drop reordering and cross-group movement when collapsed', async () => {
    useAppStore.setState({ terminalSideTabCollapsed: true });
    const s1 = makeSession('s1', '8.216.9.10');
    const s2 = makeSession('s2', 'zsh', { host: 'local', port: 0, username: '' });
    const s3 = makeSession('s3', '175.178.66.45');
    const onTabReorder = vi.fn();

    const { container, rerender } = render(
      <TerminalSideTabBar
        position="left"
        sessions={[s1, s2, s3]}
        activeSessionId="s1"
        groups={null}
        onNewTabClick={vi.fn()}
        onTabActivate={vi.fn()}
        onTabReorder={onTabReorder}
      />,
    );

    const aside = container.querySelector<HTMLElement>('[data-terminal-side-tab-bar="left"]')!;
    const mockRect = (top: number, height: number, width = 28): DOMRect => ({
      left: 4,
      right: 4 + width,
      top,
      bottom: top + height,
      x: 4,
      y: top,
      width,
      height,
      toJSON: () => ({}),
    });

    vi.spyOn(aside, 'getBoundingClientRect').mockImplementation(() => ({
      left: 0,
      right: 36,
      top: 0,
      bottom: 300,
      x: 0,
      y: 0,
      width: 36,
      height: 300,
      toJSON: () => ({}),
    }));

    const tab1 = screen.getByRole('tab', { name: '8.216.9.10' });
    const tab2 = screen.getByRole('tab', { name: 'zsh' });
    const tab3 = screen.getByRole('tab', { name: '175.178.66.45' });
    vi.spyOn(tab1, 'getBoundingClientRect').mockImplementation(() => mockRect(60, 28));
    vi.spyOn(tab1.parentElement!, 'getBoundingClientRect').mockImplementation(() => mockRect(60, 28));
    vi.spyOn(tab2, 'getBoundingClientRect').mockImplementation(() => mockRect(92, 28));
    vi.spyOn(tab3, 'getBoundingClientRect').mockImplementation(() => mockRect(124, 28));

    await act(async () => {
      fireEvent.pointerDown(tab1, {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 18,
        clientY: 74,
      });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 18, clientY: 90 });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 18, clientY: 146 });
    });

    const preview = document.querySelector<HTMLElement>('[data-slot="collapsed-drag-preview"]');
    expect(preview).toBeInTheDocument();
    expect(preview).toHaveTextContent('8.216.9.10');
    expect(tab3.parentElement?.querySelector('[data-drop-indicator="bottom"]')).toBeInTheDocument();

    await act(async () => {
      fireEvent.pointerUp(document, { pointerType: 'mouse', clientX: 18, clientY: 146 });
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    expect(onTabReorder).toHaveBeenCalledWith(null, 's1', 2);

    // Cross-group drag when split and collapsed
    const onTabMoveToGroup = vi.fn().mockReturnValue(true);
    const groups: TerminalSideTabGroup[] = [
      { id: 'first', index: 1, sessions: [s1, s2], activeSessionId: 's1', focused: true, zoomed: false },
      { id: 'second', index: 2, sessions: [s3], activeSessionId: 's3', focused: false, zoomed: false },
    ];

    rerender(
      <TerminalSideTabBar
        position="left"
        sessions={[s1, s2, s3]}
        activeSessionId="s1"
        groups={groups}
        onNewTabClick={vi.fn()}
        onTabActivate={vi.fn()}
        onTabReorder={onTabReorder}
        onTabMoveToGroup={onTabMoveToGroup}
      />,
    );

    const groupOne = container.querySelector<HTMLElement>('[data-terminal-side-group="first"]')!;
    const groupTwo = container.querySelector<HTMLElement>('[data-terminal-side-group="second"]')!;
    vi.spyOn(groupOne, 'getBoundingClientRect').mockImplementation(() => mockRect(56, 84, 36));
    vi.spyOn(groupTwo, 'getBoundingClientRect').mockImplementation(() => mockRect(150, 64, 36));

    const splitTab1 = within(groupOne).getByRole('tab', { name: '8.216.9.10' });
    const splitTab2 = within(groupOne).getByRole('tab', { name: 'zsh' });
    const splitTab3 = within(groupTwo).getByRole('tab', { name: '175.178.66.45' });
    vi.spyOn(splitTab1, 'getBoundingClientRect').mockImplementation(() => mockRect(76, 28));
    vi.spyOn(splitTab1.parentElement!, 'getBoundingClientRect').mockImplementation(() => mockRect(76, 28));
    vi.spyOn(splitTab2, 'getBoundingClientRect').mockImplementation(() => mockRect(108, 28));
    vi.spyOn(splitTab3, 'getBoundingClientRect').mockImplementation(() => mockRect(172, 28));

    await act(async () => {
      fireEvent.pointerDown(splitTab1, {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 18,
        clientY: 90,
      });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 18, clientY: 108 });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 18, clientY: 196 });
    });

    await act(async () => {
      fireEvent.pointerUp(document, { pointerType: 'mouse', clientX: 18, clientY: 196 });
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    expect(onTabMoveToGroup).toHaveBeenCalledWith('s1', 'first', 'second', 1);
  });

  it('prevents primary mousedown on expanded and collapsed tabs from stealing terminal focus while keeping keyboard focus', () => {
    const sessions = [makeSession('s1', 'local', { host: 'local', port: 0 })];
    render(
      <TerminalSideTabBar
        position="left"
        sessions={sessions}
        activeSessionId="s1"
        groups={null}
        onNewTabClick={vi.fn()}
        onTabActivate={vi.fn()}
        onTabReorder={vi.fn()}
      />,
    );

    const expandedTab = screen.getByRole('tab', { name: 'local' });
    expect(fireEvent.mouseDown(expandedTab, { button: 0 })).toBe(false);
    expect(fireEvent.mouseDown(expandedTab, { button: 2 })).toBe(true);
    expandedTab.focus();
    expect(document.activeElement).toBe(expandedTab);

    fireEvent.click(screen.getByRole('button', { name: 'terminal.tab.collapseSidebar' }));
    const collapsedTab = screen.getByRole('tab', { name: 'local' });
    expect(fireEvent.mouseDown(collapsedTab, { button: 0 })).toBe(false);
    expect(fireEvent.mouseDown(collapsedTab, { button: 2 })).toBe(true);
    collapsedTab.focus();
    expect(document.activeElement).toBe(collapsedTab);
  });

  it('places the collapsed new-tab button immediately after the tab list inside the scroll area while keeping expanded header unchanged', () => {
    const sessions = [makeSession('s1', 'prod-web'), makeSession('s2', 'staging-db')];
    const onNewTabClick = vi.fn();

    const { container } = render(
      <TerminalSideTabBar
        position="left"
        sessions={sessions}
        activeSessionId="s1"
        groups={null}
        onNewTabClick={onNewTabClick}
        onTabActivate={vi.fn()}
        onTabReorder={vi.fn()}
      />,
    );

    const expandedHeader = container.querySelector<HTMLElement>('[data-terminal-side-tab-header]')!;
    expect(within(expandedHeader).getByRole('button', { name: 'terminal.newSession.title' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'terminal.tab.collapseSidebar' }));

    const collapsedHeader = container.querySelector<HTMLElement>('[data-terminal-side-tab-header]')!;
    expect(within(collapsedHeader).queryByRole('button', { name: 'terminal.newSession.title' })).toBeNull();

    const scrollViewport = container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const newTabButton = within(scrollViewport).getByRole('button', { name: 'terminal.newSession.title' });
    const lastTab = within(scrollViewport).getByRole('tab', { name: 'staging-db' });

    expect(lastTab.compareDocumentPosition(newTabButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(newTabButton).toHaveClass('shrink-0');

    fireEvent.click(newTabButton);
    expect(onNewTabClick).toHaveBeenCalledTimes(1);
    expect(onNewTabClick).toHaveBeenCalledWith();
  });

  it('limits the resize divider overhang into the terminal pane to 2px on both left and right docks', () => {
    const sessions = [makeSession('s1', 'prod-web')];

    const { rerender } = render(
      <TerminalSideTabBar
        position="left"
        sessions={sessions}
        activeSessionId="s1"
        groups={null}
        onNewTabClick={vi.fn()}
        onTabActivate={vi.fn()}
        onTabReorder={vi.fn()}
      />,
    );

    const leftDivider = screen.getByRole('separator', { name: 'terminal.tab.resizeSidebar' });
    expect(leftDivider).toHaveClass('before:w-2', 'before:-right-0.5');
    expect(leftDivider).not.toHaveClass('before:left-1/2', 'before:-translate-x-1/2', 'before:-left-0.5');

    rerender(
      <TerminalSideTabBar
        position="right"
        sessions={sessions}
        activeSessionId="s1"
        groups={null}
        onNewTabClick={vi.fn()}
        onTabActivate={vi.fn()}
        onTabReorder={vi.fn()}
      />,
    );

    const rightDivider = screen.getByRole('separator', { name: 'terminal.tab.resizeSidebar' });
    expect(rightDivider).toHaveClass('before:w-2', 'before:-left-0.5');
    expect(rightDivider).not.toHaveClass('before:left-1/2', 'before:-translate-x-1/2', 'before:-right-0.5');
  });
});
