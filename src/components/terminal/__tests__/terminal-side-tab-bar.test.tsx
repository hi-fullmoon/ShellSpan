import { describe, expect, it, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  TerminalSideTabBar,
  getCollapsedTabMonogram,
  type TerminalSideTabGroup,
} from '../terminal-side-tab-bar';
import { useAppStore, DEFAULT_TERMINAL_SIDE_TAB_WIDTH } from '@/stores/appStore';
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
    expect(container.querySelector('[data-terminal-side-tab-header]')).toHaveClass('h-8');
    expect(screen.getByRole('tablist')).toHaveAttribute('aria-orientation', 'vertical');

    const tab1 = screen.getByRole('tab', { name: 'prod-web' });
    const tab2 = screen.getByRole('tab', { name: 'staging-db' });
    expect(tab1).toHaveAttribute('aria-selected', 'true');
    expect(tab2).toHaveAttribute('aria-selected', 'false');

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

    // Tabs remain accessible in the collapsed rail with readable monograms and no redundant connected dots
    const collapsedTab2 = screen.getByRole('tab', { name: 'staging-db' });
    expect(collapsedTab2).toHaveTextContent('SD');
    expect(collapsedTab2.querySelector('[data-slot="collapsed-tab-badge"]')).toBeNull();
    fireEvent.click(collapsedTab2);
    expect(onTabActivate).toHaveBeenCalledWith(null, 's2');

    expect(getCollapsedTabMonogram({ title: 'root@175.178.66.45', host: '175.178.66.45' })).toBe('45');
    expect(getCollapsedTabMonogram({ title: 'deploy@prod-api-01', host: '10.0.1.12' })).toBe('PA');
    expect(getCollapsedTabMonogram({ title: '生产主库', host: '10.0.1.2' })).toBe('生');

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
});
