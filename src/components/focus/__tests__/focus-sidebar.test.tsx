import { readFileSync } from 'node:fs';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TooltipProvider } from '@/components/ui/tooltip';
import { FocusLayout } from '../focus-layout';
import { FocusSidebar } from '../focus-sidebar';
import { FocusAgent } from '../focus-workspace';
import type { AiSidebarBridge } from '@/components/ai/workspace/ai-workspace-controller';
import type { AiSessionSummary } from '@/lib/ai/session-adapter';
import { initI18n, t } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useFocusStore } from '@/stores/focusStore';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore } from '@/stores/terminalStore';
import * as connectSessionModule from '@/hooks/useConnectSession';
import { useWorkbenchWorkspaceStore } from '@/stores/workbenchWorkspaceStore';

function makeBridge(overrides?: Partial<AiSidebarBridge>): AiSidebarBridge {
  return {
    sessions: [],
    loading: false,
    error: null,
    activeSessionId: null,
    archivingId: null,
    deletingId: null,
    renamingId: null,
    renameError: null,
    openSession: vi.fn(),
    newSession: vi.fn(),
    refreshSessions: vi.fn(),
    archiveSession: vi.fn(),
    deleteSession: vi.fn(),
    renameSession: vi.fn(),
    ...overrides,
  };
}

function makeSummary(overrides: Partial<AiSessionSummary> & { readonly id: string; readonly title: string }): AiSessionSummary {
  return {
    kind: 'agent',
    updatedAt: '2026-12-21T03:00:00Z',
    status: 'idle',
    scopeKey: 'workbench-ai',
    archived: false,
    ...overrides,
  };
}

describe('FocusSidebar', () => {
  beforeEach(async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    useWorkbenchWorkspaceStore.getState().resetForTests();
    useTerminalStore.setState({ sessions: [], activeSessionId: null });
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      hasExplicitLane: true,
      sidebarOpen: true,
      terminalOpen: false,
      terminalOpenByLane: { project: false, terminal: true },
      targetSessionId: null,
      conversationSessionId: null,
    });
  });

  afterEach(() => {
    cleanup();
    useWorkbenchWorkspaceStore.getState().resetForTests();
  });

  it('groups project sessions by workspaceRoot, separates general sessions, and starts a new project session in one click', async () => {
    const user = userEvent.setup();
    const projectBridge = makeBridge({
      sessions: [
        makeSummary({
          id: 'focus-project-general-1',
          title: 'Multi-host check',
        }),
        makeSummary({
          id: 'focus-project-repo-1',
          title: 'Refactor sidebar',
          workspaceRoot: '/Users/dev/ShellSpan',
        }),
        makeSummary({
          id: 'workbench-agent-legacy-1',
          title: 'Legacy deploy fix',
          workspaceRoot: '/Users/dev/h21',
          status: 'waiting',
        }),
      ],
    });
    const terminalBridge = makeBridge();

    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    expect(screen.getByText('Multi-host check')).toBeVisible();
    expect(screen.getByText('ShellSpan')).toBeVisible();
    expect(screen.getByText('Refactor sidebar')).toBeVisible();
    expect(screen.getByText('h21')).toBeVisible();
    expect(screen.getByText('Legacy deploy fix')).toBeVisible();

    // Collapse h21 and verify waiting approval badge surfaces on the collapsed project row.
    const h21Group = document.querySelector('[data-project-path="/Users/dev/h21"]') as HTMLElement;
    await user.click(within(h21Group).getByRole('button', { name: 'h21' }));
    expect(within(h21Group).queryByText('Legacy deploy fix')).toBeNull();
    expect(h21Group.querySelector('[data-slot="focus-group-waiting-badge"]')).toHaveTextContent('1');

    // Click + on ShellSpan to immediately select root and start a fresh project session.
    await user.click(screen.getByRole('button', { name: t('focus.sidebar.newProjectSession', { name: 'ShellSpan' }) }));
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).toBe('/Users/dev/ShellSpan');
    expect(useFocusStore.getState().activeLane).toBe('project');
    expect(projectBridge.newSession).toHaveBeenCalledTimes(1);
  });

  it('adds a project folder, supports pinning and removing from list, and keeps search filtering reactive', async () => {
    const user = userEvent.setup();
    const projectBridge = makeBridge();
    const terminalBridge = makeBridge();
    const onPickFolder = vi.fn(async () => '/Users/dev/infra-ops');

    render(
      <TooltipProvider>
        <FocusSidebar
          projectBridge={projectBridge}
          terminalBridge={terminalBridge}
          onPickFolder={onPickFolder}
        />
      </TooltipProvider>,
    );

    await user.click(document.querySelector('[data-slot="focus-add-project"]')!);
    await waitFor(() => expect(onPickFolder).toHaveBeenCalledTimes(1));
    expect(screen.getByText('infra-ops')).toBeVisible();
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).toBe('/Users/dev/infra-ops');
    expect(projectBridge.newSession).toHaveBeenCalledTimes(1);

    // Search filters down projects.
    const search = screen.getByRole('searchbox', { name: t('focus.sidebar.searchPlaceholder') });
    await user.type(search, 'non-existent-project');
    expect(screen.queryByText('infra-ops')).toBeNull();
    await user.clear(search);
    expect(screen.getByText('infra-ops')).toBeVisible();

    // Remove project requires confirmation before hiding it from the sidebar.
    const actionsButton = screen.getByRole('button', { name: t('focus.sidebar.projectActions', { name: 'infra-ops' }) });
    expect(actionsButton).toHaveClass('data-popup-open:bg-foreground/10', 'data-popup-open:text-foreground');
    await user.click(actionsButton);
    const removeMenuItem = await screen.findByRole('menuitem', { name: t('focus.sidebar.removeProject') });
    expect(actionsButton).toHaveAttribute('data-popup-open');
    await user.click(removeMenuItem);
    expect(await screen.findByText(t('focus.sidebar.removeProjectConfirmTitle'))).toBeVisible();
    // Canceling keeps the project in the sidebar.
    await user.click(screen.getByRole('button', { name: t('common.cancel') }));
    expect(screen.getByText('infra-ops')).toBeVisible();

    // Confirming removes the project from the sidebar.
    await user.click(screen.getByRole('button', { name: t('focus.sidebar.projectActions', { name: 'infra-ops' }) }));
    await user.click(await screen.findByRole('menuitem', { name: t('focus.sidebar.removeProject') }));
    await user.click(await screen.findByRole('button', { name: t('focus.sidebar.removeProject') }));
    expect(screen.queryByText('infra-ops')).toBeNull();
  });

  it('lists connected terminals and switches Focus to terminal lane with terminal pane expanded', async () => {
    const user = userEvent.setup();
    useTerminalStore.setState({
      sessions: [
        {
          sessionId: 'term-prod-1',
          title: 'prod-api',
          host: '10.0.0.10',
          port: 22,
          username: 'ops',
          status: 'connected',
        } as never,
      ],
      activeSessionId: 'term-prod-1',
    });
    const terminalSession = makeSummary({
      id: 'focus-agent-term-prod-1-abc',
      title: 'Inspect systemd unit',
      targetId: 'terminal-term-prod-1',
      targetLabel: 'prod-api',
      scopeKey: 'ssh:ops@10.0.0.10:22',
    });
    const projectBridge = makeBridge();
    const terminalBridge = makeBridge({ sessions: [terminalSession] });

    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    expect(screen.getByText('prod-api')).toBeVisible();
    expect(screen.getByText('Inspect systemd unit')).toBeVisible();

    await user.click(screen.getByText('Inspect systemd unit').closest('button')!);
    expect(useFocusStore.getState().activeLane).toBe('terminal');
    expect(useFocusStore.getState().terminalOpen).toBe(true);
    expect(useFocusStore.getState().targetSessionId).toBe('term-prod-1');
    expect(terminalBridge.openSession).toHaveBeenCalledWith(terminalSession);
  });

  it('collapses long project session lists after 5 items and switches to recent flat view', async () => {
    const user = userEvent.setup();
    const sessions = Array.from({ length: 7 }, (_, index) => makeSummary({
      id: `focus-project-s-${index + 1}`,
      title: `Task #${index + 1}`,
      workspaceRoot: '/Users/dev/big-repo',
      updatedAt: `2026-12-21T0${index}:00:00Z`,
    }));
    const projectBridge = makeBridge({ sessions });
    const terminalBridge = makeBridge();

    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    expect(screen.getByText('Task #1')).toBeVisible();
    expect(screen.queryByText('Task #7')).toBeNull();
    await user.click(screen.getByRole('button', { name: t('focus.sidebar.showMoreSessions', { count: 2 }) }));
    expect(screen.getByText('Task #7')).toBeVisible();

    // Switch layout to recent flat list via options menu.
    await user.click(document.querySelector('[data-slot="focus-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('focus.sidebar.viewMode.recent') }));
    expect(document.querySelector('[data-slot="focus-sidebar-recent-list"]')).not.toBeNull();
    expect(screen.getByText('Task #7')).toBeVisible();
  });

  it('aligns sidebar visual tokens, shared Badge, status dot, search input, and independent three-pane column layout', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    const projectBridge = makeBridge({
      sessions: [
        makeSummary({
          id: 'focus-project-waiting-1',
          title: 'Wait approval task',
          workspaceRoot: '/Users/dev/ShellSpan',
          status: 'waiting',
        }),
      ],
    });
    useWorkbenchWorkspaceStore.getState().setProjectCollapsed('/Users/dev/ShellSpan', true);

    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const aside = document.querySelector('[data-slot="focus-sidebar"]');
    expect(aside).toHaveClass('ai-panel-shell', 'bg-muted/35');
    const searchGroup = document.querySelector('.ai-session-search');
    expect(searchGroup).not.toBeNull();
    expect(searchGroup).toHaveClass('focus-sidebar-search', 'h-7', 'rounded-lg', 'has-[>[data-align=inline-start]]:[&>input]:pl-1');
    expect(searchGroup?.querySelector('input')).toHaveClass('text-xs');
    expect(document.querySelector('.ai-session-browser-scroll')).not.toBeNull();

    const waitingBadge = document.querySelector('[data-slot="focus-group-waiting-badge"]');
    expect(waitingBadge).not.toBeNull();
    expect(waitingBadge).toHaveTextContent('1');

    // Expand and verify shared ai-session-row-status + gap-1 spacing.
    useWorkbenchWorkspaceStore.getState().setProjectCollapsed('/Users/dev/ShellSpan', false);
    cleanup();

    render(
      <TooltipProvider>
        <FocusLayout>
          <div data-testid="terminal-child" />
        </FocusLayout>
      </TooltipProvider>,
    );

    const sidebarPane = document.querySelector('[data-slot="focus-sidebar-pane"]');
    const splitLayout = document.querySelector('[data-slot="focus-layout"]');
    expect(sidebarPane).not.toBeNull();
    expect(splitLayout).not.toBeNull();
    // Sidebar must live outside the split pane so FocusDivider only divides middle agent and right terminal.
    expect(splitLayout!.contains(sidebarPane)).toBe(false);
    // Both dividers (left sidebar divider + right agent/terminal divider) are rendered and keyboard-resizable.
    const sidebarDivider = document.querySelector<HTMLElement>('[data-slot="focus-sidebar-divider"]');
    const rightDivider = document.querySelector<HTMLElement>('[data-slot="focus-divider"]');
    expect(sidebarDivider).not.toBeNull();
    expect(rightDivider).not.toBeNull();
    expect(splitLayout!.contains(sidebarDivider)).toBe(false);
    const initialWidth = useFocusStore.getState().sidebarWidth;
    act(() => {
      sidebarDivider!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(useFocusStore.getState().sidebarWidth).toBe(initialWidth + 16);
  });

  it('opens the view/filter dropdown menu inside full FocusLayout under React StrictMode without crashing', async () => {
    const user = userEvent.setup();
    useAppStore.setState({ activeSection: 'terminal' });
    render(
      <StrictMode>
        <TooltipProvider>
          <FocusLayout>
            <div data-testid="terminal-child" />
          </FocusLayout>
        </TooltipProvider>
      </StrictMode>,
    );

    const trigger = await waitFor(() => {
      const node = document.querySelector('[data-slot="focus-sidebar-filter"]');
      expect(node).not.toBeNull();
      return node!;
    });
    await user.click(trigger);
    const groupedItem = await screen.findByRole('menuitemradio', { name: t('focus.sidebar.viewMode.grouped') });
    expect(groupedItem).toBeVisible();
    expect(groupedItem).toHaveClass('text-xs');
    expect(screen.getByRole('menuitemradio', { name: t('focus.sidebar.sort.name') })).toBeVisible();
    const refreshItem = screen.getByRole('menuitem', { name: t('common.refresh') });
    expect(refreshItem).toHaveClass('text-xs');
    expect(refreshItem.querySelector('svg')).toBeNull();
  });

  it('does not reorder projects or re-open when clicking project sessions or the already-active session', async () => {
    const user = userEvent.setup();
    const sessionA = makeSummary({
      id: 'focus-project-a',
      title: 'Session A',
      workspaceRoot: '/Users/dev/for-you',
      updatedAt: '2026-12-21T03:00:00Z',
    });
    const sessionB = makeSummary({
      id: 'focus-project-b',
      title: 'Session B',
      workspaceRoot: '/Users/dev/untitled-folder',
      updatedAt: '2026-12-21T02:00:00Z',
    });
    const projectBridge = makeBridge({
      sessions: [sessionA, sessionB],
      activeSessionId: sessionA.id,
    });

    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    // Clicking the already active session is a no-op.
    await user.click(screen.getByText('Session A').closest('button')!);
    expect(projectBridge.openSession).not.toHaveBeenCalled();

    // Clicking another project's session opens it without mutating persisted projects order.
    await user.click(screen.getByText('Session B').closest('button')!);
    expect(projectBridge.openSession).toHaveBeenCalledWith(sessionB);
    expect(useWorkbenchWorkspaceStore.getState().projects).toEqual([]);
    const projectPaths = Array.from(document.querySelectorAll('[data-slot="focus-project-group"]'))
      .map((node) => node.getAttribute('data-project-path'));
    expect(projectPaths).toEqual(['/Users/dev/for-you', '/Users/dev/untitled-folder']);
  });

  it('supports manual project reordering and preserves the custom order in the sidebar', () => {
    const projectBridge = makeBridge({
      sessions: [
        makeSummary({
          id: 'focus-project-a',
          title: 'Session A',
          workspaceRoot: '/Users/dev/for-you',
          updatedAt: '2026-12-21T03:00:00Z',
        }),
        makeSummary({
          id: 'focus-project-b',
          title: 'Session B',
          workspaceRoot: '/Users/dev/untitled-folder',
          updatedAt: '2026-12-21T02:00:00Z',
        }),
      ],
    });

    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const getPaths = () => Array.from(document.querySelectorAll('[data-slot="focus-project-group"]'))
      .map((node) => node.getAttribute('data-project-path'));

    expect(getPaths()).toEqual(['/Users/dev/for-you', '/Users/dev/untitled-folder']);
    const projectGroup = document.querySelector('[data-project-path="/Users/dev/for-you"]');
    expect(projectGroup).toHaveAttribute('data-draggable', 'true');
    expect(projectGroup?.querySelector('button')?.className).not.toContain('active:cursor-grabbing');
    expect(projectGroup?.querySelector('[data-slot="focus-project-folder-icon"]')).toHaveAttribute('data-state', 'expanded');
    const folderRow = projectGroup?.querySelector('.focus-sidebar-folder-row');
    expect(folderRow).toHaveClass('h-7', 'pr-1');
    expect(projectGroup?.querySelector('button')).toHaveClass('h-full', 'pl-1.5');
    const sessionRow = projectGroup?.querySelector('[data-slot="focus-sidebar-session-row"]');
    expect(sessionRow).toHaveClass('pr-1');
    expect(sessionRow?.querySelector('button')).toHaveClass('min-h-7');
    const sessionMenuBtn = sessionRow?.querySelector('.focus-sidebar-session-menu') as HTMLElement | null;
    expect(sessionMenuBtn).toHaveClass('size-5');
    expect(sessionMenuBtn).not.toHaveClass('mr-0.5');
    expect(sessionMenuBtn?.querySelector('svg')).toHaveClass('size-3');
    act(() => {
      useWorkbenchWorkspaceStore.getState().setProjectCollapsed('/Users/dev/for-you', true);
    });
    expect(projectGroup?.querySelector('[data-slot="focus-project-folder-icon"]')).toHaveAttribute('data-state', 'collapsed');

    act(() => {
      useWorkbenchWorkspaceStore.getState().reorderProjects([
        '/Users/dev/untitled-folder',
        '/Users/dev/for-you',
      ]);
    });
    expect(useWorkbenchWorkspaceStore.getState().sortBy).toBe('manual');
    expect(getPaths()).toEqual(['/Users/dev/untitled-folder', '/Users/dev/for-you']);

    // Starting a new session in a lower manually-ordered project must preserve custom order.
    act(() => {
      useWorkbenchWorkspaceStore.getState().setSelectedRoot('/Users/dev/for-you');
    });
    expect(getPaths()).toEqual(['/Users/dev/untitled-folder', '/Users/dev/for-you']);
  });

  it('locks focus-terminal-inner width while collapsing so terminal content does not squish', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    useFocusStore.setState({ enabled: true, hasOpened: true, activeLane: 'terminal', terminalOpen: true, split: 0.6 });
    const originalGetAnimations = HTMLElement.prototype.getAnimations;
    Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
      configurable: true,
      value: () => [],
    });

    try {
      render(
        <TooltipProvider>
          <FocusLayout>
            <div data-testid="terminal-child" />
          </FocusLayout>
        </TooltipProvider>,
      );

      const frame = document.querySelector<HTMLElement>('[data-slot="focus-layout"]')!;
      const terminalPane = document.querySelector<HTMLElement>('[data-slot="focus-terminal"]')!;
      expect(terminalPane.querySelector('[data-slot="focus-terminal-inner"]')).not.toBeNull();
      vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
        width: 1000,
        height: 600,
        top: 0,
        left: 0,
        right: 1000,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      act(() => {
        useFocusStore.getState().setTerminalOpen(false);
      });

      expect(terminalPane).toHaveAttribute('data-pane-transition', 'closing');
      expect(terminalPane.style.getPropertyValue('--focus-terminal-lock-width')).toBe('399px');
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
        configurable: true,
        value: originalGetAnimations,
      });
    }
  });

  it('snaps the right companion pane open or closed without slide animation when switching Focus lanes or sessions', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    useTerminalStore.getState().addSession({
      sessionId: 'term-snap',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'user',
    });
    useTerminalStore.getState().setStatus('term-snap', { sessionId: 'term-snap', status: 'connected' });
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      conversationSessionId: 'proj-session-1',
      terminalOpen: false,
      terminalOpenByLane: { project: false, terminal: true },
      split: 0.6,
    });
    const originalGetAnimations = HTMLElement.prototype.getAnimations;
    Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
      configurable: true,
      value: () => [],
    });

    try {
      render(
        <TooltipProvider>
          <FocusLayout>
            <div data-testid="terminal-child" />
          </FocusLayout>
        </TooltipProvider>,
      );

      const terminalPane = document.querySelector<HTMLElement>('[data-slot="focus-terminal"]')!;
      expect(terminalPane).toHaveClass('hidden');

      act(() => {
        useFocusStore.getState().enterForTerminal('term-snap', 'term-session-1');
      });

      expect(terminalPane).not.toHaveClass('hidden');
      expect(terminalPane).not.toHaveAttribute('data-pane-transition');

      act(() => {
        useFocusStore.getState().enterForProject(undefined, 'proj-session-1');
      });

      expect(terminalPane).toHaveClass('hidden');
      expect(terminalPane).not.toHaveAttribute('data-pane-transition');
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
        configurable: true,
        value: originalGetAnimations,
      });
    }
  });

  it('shows active filter indicator, unified empty search state, loading skeleton, and error notice', async () => {
    const user = userEvent.setup();

    // Initial loading skeleton when both bridges are loading with no items yet.
    const { rerender } = render(
      <TooltipProvider>
        <FocusSidebar
          projectBridge={makeBridge({ loading: true })}
          terminalBridge={makeBridge({ loading: true })}
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="focus-sidebar-loading"]')).not.toBeNull();

    // Error notice renders inline when session fetch fails.
    rerender(
      <TooltipProvider>
        <FocusSidebar
          projectBridge={makeBridge({ error: 'Failed to load sessions' })}
          terminalBridge={makeBridge()}
        />
      </TooltipProvider>,
    );
    expect(screen.getByText('Failed to load sessions')).toBeVisible();

    // Grouped search with zero matches renders a single unified empty state (no orphan terminal section).
    rerender(
      <TooltipProvider>
        <FocusSidebar
          projectBridge={makeBridge({
            sessions: [
              makeSummary({ id: 's-1', title: 'Alpha task', workspaceRoot: '/Users/dev/alpha' }),
            ],
          })}
          terminalBridge={makeBridge()}
        />
      </TooltipProvider>,
    );
    const search = screen.getByRole('searchbox', { name: t('focus.sidebar.searchPlaceholder') });
    await user.type(search, 'zzzz-no-match');
    expect(document.querySelector('[data-slot="focus-sidebar-empty"]')).toHaveTextContent(t('common.noSearchResults'));
    expect(document.querySelector('[data-slot="focus-terminals-section"]')).toBeNull();

    // Clear search button resets query immediately.
    await user.click(document.querySelector('[data-slot="focus-sidebar-search-clear"]')!);
    expect(search).toHaveValue('');
    expect(screen.getByText('Alpha task')).toBeVisible();

    // Selecting "Running" filter surfaces active indicator + filter chip and allows one-click reset.
    const filterButton = document.querySelector('[data-slot="focus-sidebar-filter"]') as HTMLElement;
    expect(filterButton).toHaveClass('text-muted-foreground', 'hover:text-foreground');
    await user.click(filterButton);
    expect(document.querySelector('[data-slot="dropdown-menu-content"]')).toHaveAttribute('data-align', 'start');
    await user.click(await screen.findByRole('menuitemradio', { name: t('ai.workspace.sessions.filter.running') }));
    expect(filterButton).toHaveClass('text-primary', 'hover:text-primary', 'data-popup-open:text-primary');
    expect(filterButton).not.toHaveClass('text-muted-foreground');
    expect(document.querySelector('[data-slot="focus-sidebar-filter-dot"]')).not.toBeNull();
    const filterChip = document.querySelector('[data-slot="focus-sidebar-active-filter"]') as HTMLElement;
    expect(filterChip).not.toBeNull();
    expect(document.querySelector('[data-slot="focus-sidebar-empty"]')).toHaveTextContent(t('focus.sidebar.emptyFiltered'));

    await user.click(within(filterChip).getByRole('button', { name: t('focus.sidebar.clearFilter') }));
    expect(document.querySelector('[data-slot="focus-sidebar-active-filter"]')).toBeNull();
    expect(screen.getByText('Alpha task')).toBeVisible();
  });

  it('marks offline terminals cleanly without exposing raw scope keys, preserves collapsed active orientation, and separates pinned projects', async () => {
    const user = userEvent.setup();
    useWorkbenchWorkspaceStore.getState().addProject('/Users/dev/empty-repo');
    useWorkbenchWorkspaceStore.getState().addProject('/Users/dev/pinned-repo');
    useWorkbenchWorkspaceStore.getState().togglePinProject('/Users/dev/pinned-repo');
    useWorkbenchWorkspaceStore.getState().setProjectCollapsed('/Users/dev/pinned-repo', true);

    const activeSession = makeSummary({
      id: 'active-in-pinned',
      title: 'Fix deploy pipeline',
      workspaceRoot: '/Users/dev/pinned-repo',
    });
    const offlineTerminalSession = makeSummary({
      id: 'offline-term-sess',
      title: 'Check nginx config',
      scopeKey: 'terminal-login:["ops","10.0.0.42",22]',
      targetLabel: '',
    });

    const projectBridge = makeBridge({
      sessions: [activeSession],
      activeSessionId: activeSession.id,
    });
    const terminalBridge = makeBridge({
      sessions: [offlineTerminalSession],
    });
    render(
      <TooltipProvider>
        <FocusSidebar
          projectBridge={projectBridge}
          terminalBridge={terminalBridge}
        />
      </TooltipProvider>,
    );

    // Pinned project renders in dedicated Pinned section above Projects.
    const pinnedSection = document.querySelector('[data-slot="focus-pinned-section"]') as HTMLElement;
    expect(pinnedSection).not.toBeNull();
    expect(within(pinnedSection).getByText(t('focus.sidebar.pinnedTitle'))).toBeVisible();
    const pinnedGroup = pinnedSection.querySelector('[data-project-path="/Users/dev/pinned-repo"]') as HTMLElement;
    expect(pinnedGroup).not.toBeNull();
    expect(pinnedGroup).toHaveAttribute('data-has-active-session', 'true');
    const pinnedToggle = within(pinnedGroup).getByRole('button', { name: 'pinned-repo' });
    expect(pinnedToggle).toHaveAttribute('aria-expanded', 'false');

    // Empty unpinned project stays in Projects section and supports expand/collapse toggle without starting a session on click.
    const projectsSection = document.querySelector('[data-slot="focus-projects-section"]') as HTMLElement;
    const emptyGroup = projectsSection.querySelector('[data-project-path="/Users/dev/empty-repo"]') as HTMLElement;
    const emptyLabel = within(emptyGroup).getByText('empty-repo');
    expect(emptyLabel).toHaveClass('focus-sidebar-text-trim');
    const emptyToggle = within(emptyGroup).getByRole('button', { name: 'empty-repo' });
    expect(emptyToggle).toHaveAttribute('aria-expanded', 'true');
    expect(emptyGroup.querySelector('[data-slot="focus-group-chevron"]')).not.toBeNull();
    expect(emptyGroup.querySelector('[data-slot="focus-project-folder-icon"]')).toHaveAttribute('data-state', 'expanded');
    await user.click(emptyToggle);
    expect(emptyToggle).toHaveAttribute('aria-expanded', 'false');
    expect(emptyGroup.querySelector('[data-slot="focus-project-folder-icon"]')).toHaveAttribute('data-state', 'collapsed');
    expect(projectBridge.newSession).not.toHaveBeenCalled();
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).not.toBe('/Users/dev/empty-repo');
    await user.click(emptyToggle);
    expect(emptyToggle).toHaveAttribute('aria-expanded', 'true');
    expect(emptyGroup.querySelector('[data-slot="focus-project-folder-icon"]')).toHaveAttribute('data-state', 'expanded');

    // Offline terminal renders readable endpoint + Offline badge instead of raw terminal-login JSON.
    const offlineGroup = document.querySelector('[data-terminal-offline="true"]') as HTMLElement;
    expect(offlineGroup).not.toBeNull();
    expect(within(offlineGroup).getByText('ops@10.0.0.42:22')).toBeVisible();
    expect(within(offlineGroup).getByText(t('focus.sidebar.offline'))).toBeVisible();
    expect(offlineGroup.textContent).not.toContain('terminal-login:');

    // Switch to recent flat mode and confirm readable subtitle without raw scopeKey.
    await user.click(document.querySelector('[data-slot="focus-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('focus.sidebar.viewMode.recent') }));
    const recentList = document.querySelector('[data-slot="focus-sidebar-recent-list"]') as HTMLElement;
    expect(within(recentList).getByText('ops@10.0.0.42:22')).toBeVisible();
    expect(recentList.textContent).not.toContain('terminal-login:');
  });

  it('resets sidebar width and split ratio on divider double-click', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      terminalOpen: true,
      sidebarOpen: true,
      sidebarWidth: 340,
      split: 0.45,
    });

    render(
      <TooltipProvider>
        <FocusLayout>
          <div data-testid="terminal-child" />
        </FocusLayout>
      </TooltipProvider>,
    );

    const sidebarDivider = document.querySelector<HTMLElement>('[data-slot="focus-sidebar-divider"]')!;
    const rightDivider = document.querySelector<HTMLElement>('[data-slot="focus-divider"]')!;

    act(() => {
      sidebarDivider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      rightDivider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });

    expect(useFocusStore.getState().sidebarWidth).toBe(256);
    expect(useFocusStore.getState().split).toBe(0.6);
  });

  it('opens the new terminal dialog from the sidebar plus button without switching away from the active project lane', async () => {
    const user = userEvent.setup();
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: false,
      sidebarOpen: true,
    });
    const newTabListener = vi.fn();
    document.addEventListener('shellspan:new-terminal-tab', newTabListener);

    try {
      render(
        <TooltipProvider>
          <FocusSidebar
            projectBridge={makeBridge()}
            terminalBridge={makeBridge()}
          />
        </TooltipProvider>,
      );

      await user.click(screen.getByRole('button', { name: t('focus.connect') }));

      expect(newTabListener).toHaveBeenCalledTimes(1);
      expect((newTabListener.mock.calls[0][0] as CustomEvent<{ mode?: string }>).detail).toEqual({
        mode: 'open',
      });
      expect(useFocusStore.getState().activeLane).toBe('project');
      expect(useFocusStore.getState().terminalOpen).toBe(false);
    } finally {
      document.removeEventListener('shellspan:new-terminal-tab', newTabListener);
    }
  });

  it('defaults Focus cold-start to project lane from workbench or when no terminals are connected', () => {
    useTerminalStore.getState().addSession({
      sessionId: 'term-bg',
      title: 'prod-1',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('term-bg', { sessionId: 'term-bg', status: 'connected' });
    useTerminalStore.getState().setActiveSession('term-bg');
    useFocusStore.setState({
      enabled: false,
      hasOpened: false,
      activeLane: 'terminal',
      hasExplicitLane: false,
      targetSessionId: null,
      terminalOpenByLane: { project: false, terminal: true },
    });

    // From workbench, cold-start opens the project lane even if a background terminal exists.
    useAppStore.setState({ activeSection: 'workbench' });
    useFocusStore.getState().enter();
    expect(useFocusStore.getState().activeLane).toBe('project');
    expect(useFocusStore.getState().terminalOpen).toBe(false);

    // From terminal with no connected terminals, cold-start also opens the project lane.
    useTerminalStore.setState({ sessions: [], activeSessionId: null });
    useFocusStore.setState({
      enabled: false,
      hasOpened: false,
      activeLane: 'terminal',
      hasExplicitLane: false,
      targetSessionId: null,
    });
    useAppStore.setState({ activeSection: 'terminal' });
    useFocusStore.getState().enter();
    expect(useFocusStore.getState().activeLane).toBe('project');
  });

  it('clears stale targetSessionId and keeps terminal pane closed when opening an offline terminal session', async () => {
    const user = userEvent.setup();
    useTerminalStore.getState().addSession({
      sessionId: 'term-online',
      title: 'prod-online',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('term-online', { sessionId: 'term-online', status: 'connected' });
    useTerminalStore.getState().setActiveSession('term-online');
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: false,
      targetSessionId: 'term-online',
      conversationSessionId: null,
    });

    const offlineSession = makeSummary({
      id: 'focus-agent-offline-1',
      title: 'Offline incident review',
      scopeKey: 'terminal-login:["ops","10.0.0.99",22]',
      targetId: 'terminal-gone',
      targetLabel: 'prod-offline',
    });
    const terminalBridge = makeBridge({ sessions: [offlineSession] });

    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={makeBridge()} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    await user.click(screen.getByText('Offline incident review'));

    expect(terminalBridge.openSession).toHaveBeenCalledWith(offlineSession);
    expect(useFocusStore.getState().activeLane).toBe('terminal');
    expect(useFocusStore.getState().targetSessionId).toBeNull();
    expect(useFocusStore.getState().terminalOpen).toBe(false);
  });

  it('rebinds an already-opened offline session when clicked again after the same host reconnects', async () => {
    const user = userEvent.setup();
    const session = makeSummary({
      id: 'focus-agent-reconnected-1',
      title: 'Recovered incident',
      scopeKey: 'terminal-login:["ops","10.0.0.99",22]',
      targetId: 'terminal-gone',
      targetLabel: 'prod-99',
    });
    useTerminalStore.getState().addSession({
      sessionId: 'term-99-new',
      title: 'prod-99',
      host: '10.0.0.99',
      port: 22,
      username: 'ops',
    });
    useTerminalStore.getState().setStatus('term-99-new', { sessionId: 'term-99-new', status: 'connected' });
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      terminalOpen: false,
      targetSessionId: null,
      conversationSessionId: session.id,
    });
    const terminalBridge = makeBridge({
      sessions: [session],
      activeSessionId: session.id,
    });

    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={makeBridge()} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    await user.click(screen.getByText('Recovered incident'));

    expect(useFocusStore.getState().targetSessionId).toBe('term-99-new');
    expect(useFocusStore.getState().terminalOpen).toBe(true);
    expect(terminalBridge.openSession).toHaveBeenCalledWith(session);
  });

  it('hides the ungrouped group when empty, reveals it on explicit new session, and supports custom renaming', async () => {
    const user = userEvent.setup();
    const repoSession = makeSummary({
      id: 'focus-project-repo-only',
      title: 'Repo work',
      workspaceRoot: '/Users/dev/ShellSpan',
    });
    const ungroupedSession = makeSummary({
      id: 'focus-project-ungrouped-1',
      title: 'Cross-host audit',
    });
    const projectBridge = makeBridge({
      sessions: [repoSession],
      activeSessionId: repoSession.id,
    });
    const terminalBridge = makeBridge();

    const { rerender } = render(
      <TooltipProvider>
        <FocusSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    // Hidden when there are no ungrouped sessions.
    expect(document.querySelector('[data-slot="focus-general-group"]')).toBeNull();
    expect(screen.queryByText(t('focus.sidebar.general'))).toBeNull();

    // Clicking the header button starts an ungrouped draft and surfaces the group row.
    await user.click(document.querySelector('[data-slot="focus-new-general-session"]')!);
    expect(projectBridge.newSession).toHaveBeenCalledTimes(1);
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).toBeNull();
    const generalGroup = document.querySelector('[data-slot="focus-general-group"]') as HTMLElement;
    expect(generalGroup).not.toBeNull();
    expect(within(generalGroup).getByText(t('focus.sidebar.general'))).toBeVisible();

    // Switching back to a project session hides the empty ungrouped draft again.
    await user.click(screen.getByText('Repo work').closest('button')!);
    expect(document.querySelector('[data-slot="focus-general-group"]')).toBeNull();

    // When an ungrouped session exists, the group is shown and can be renamed via its actions menu.
    rerender(
      <TooltipProvider>
        <FocusSidebar
          projectBridge={makeBridge({ sessions: [repoSession, ungroupedSession] })}
          terminalBridge={terminalBridge}
        />
      </TooltipProvider>,
    );
    const activeGeneralGroup = document.querySelector('[data-slot="focus-general-group"]') as HTMLElement;
    expect(activeGeneralGroup).not.toBeNull();
    expect(activeGeneralGroup.querySelector('[data-slot="focus-general-folder-icon"]')).toHaveAttribute('data-state', 'expanded');
    await user.click(within(activeGeneralGroup).getByRole('button', {
      name: t('focus.sidebar.generalActions', { name: t('focus.sidebar.general') }),
    }));
    await user.click(await screen.findByRole('menuitem', { name: t('focus.sidebar.renameGeneral') }));

    const input = await screen.findByLabelText(t('focus.sidebar.renameGeneralLabel'));
    const cancelButton = screen.getByRole('button', { name: t('common.cancel') });
    const saveButton = screen.getByRole('button', { name: t('common.save') });
    expect(cancelButton).toHaveClass('h-8', 'text-xs');
    expect(saveButton).toHaveClass('h-8', 'text-xs');
    await user.clear(input);
    await user.type(input, 'Ops Inbox');
    await user.click(saveButton);

    expect(useWorkbenchWorkspaceStore.getState().generalGroupName).toBe('Ops Inbox');
    expect(within(activeGeneralGroup).getByText('Ops Inbox')).toBeVisible();

    // Custom name is searchable and shown as subtitle in recent flat view.
    const search = screen.getByRole('searchbox', { name: t('focus.sidebar.searchPlaceholder') });
    await user.type(search, 'Ops Inbox');
    expect(screen.getByText('Cross-host audit')).toBeVisible();
    await user.clear(search);

    await user.click(document.querySelector('[data-slot="focus-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('focus.sidebar.viewMode.recent') }));
    const recentList = document.querySelector('[data-slot="focus-sidebar-recent-list"]') as HTMLElement;
    expect(within(recentList).getByText('Ops Inbox')).toBeVisible();

    // Switch back to grouped view and clear name to restore default label.
    await user.click(document.querySelector('[data-slot="focus-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('focus.sidebar.viewMode.grouped') }));
    await user.click(screen.getByRole('button', {
      name: t('focus.sidebar.generalActions', { name: 'Ops Inbox' }),
    }));
    await user.click(await screen.findByRole('menuitem', { name: t('focus.sidebar.renameGeneral') }));
    const resetInput = await screen.findByLabelText(t('focus.sidebar.renameGeneralLabel'));
    await user.clear(resetInput);
    await user.click(screen.getByRole('button', { name: t('common.save') }));

    expect(useWorkbenchWorkspaceStore.getState().generalGroupName).toBeNull();
    expect(screen.getByText(t('focus.sidebar.general'))).toBeVisible();
  });

  it('backs Focus gutters with card surface and keeps resting dividers a single physical pixel on HiDPI displays', () => {
    const focusCss = readFileSync('src/components/focus/focus.css', 'utf8');
    const globalFocusCss = readFileSync('src/styles/focus.css', 'utf8');

    expect(focusCss).toMatch(/\.focus-frame\[data-focus\]\s*>\s*\.focus-gutter\s*\{[^}]*background-color:\s*var\(--card\);/);
    expect(focusCss).not.toMatch(/\.focus-frame\[data-focus\]\s*>\s*\.focus-gutter\s*\{[^}]*display:\s*flex;/);
    expect(focusCss).toMatch(/\.focus-sidebar-gutter\s*\{[^}]*background-color:\s*var\(--card\);/);
    expect(focusCss).not.toMatch(/\.focus-sidebar-gutter\[data-right-maximized\]/);
    expect(focusCss).toContain("[data-slot='focus-file-explorer-divider']:focus-visible");
    expect(focusCss).toContain('@media (forced-colors: none) and (min-resolution: 1.25dppx)');
    expect(focusCss).toContain('--focus-divider-stop: calc(100% / 1.25);');
    expect(focusCss).toContain('@media (forced-colors: none) and (min-resolution: 1.5dppx)');
    expect(focusCss).toContain('--focus-divider-stop: calc(100% / 1.5);');
    expect(focusCss).toContain('@media (forced-colors: none) and (min-resolution: 1.75dppx)');
    expect(focusCss).toContain('--focus-divider-stop: calc(100% / 1.75);');
    expect(focusCss).toContain('@media (forced-colors: none) and (min-resolution: 2dppx)');
    expect(focusCss).toContain('--focus-divider-stop: 50%;');
    expect(focusCss).toContain('@media (forced-colors: none) and (min-resolution: 3dppx)');
    expect(focusCss).toContain('--focus-divider-stop: calc(100% / 3);');
    expect(focusCss).toMatch(
      /linear-gradient\(\s*to right,\s*var\(--app-resize-divider\)\s+0\s+var\(--focus-divider-stop\),\s*transparent\s+var\(--focus-divider-stop\)\s*\)/,
    );
    expect(focusCss).toMatch(
      /linear-gradient\(\s*to left,\s*var\(--app-resize-divider\)\s+0\s+var\(--focus-divider-stop\),\s*transparent\s+var\(--focus-divider-stop\)\s*\)/,
    );
    expect(focusCss).toContain(".focus-sidebar-gutter > [data-slot='focus-sidebar-divider']:focus-visible");
    expect(focusCss).toContain(".focus-gutter > [data-slot='focus-divider']:focus-visible");
    expect(globalFocusCss).toContain("[data-slot='focus-sidebar-divider']:focus-visible");
  });

  it('holds the initial loading skeleton until both bridges finish loading even with persisted projects, then keeps content visible during manual refresh', () => {
    useWorkbenchWorkspaceStore.getState().addProject('/Users/dev/untitled folder');
    const ungroupedSession = makeSummary({
      id: 'focus-project-general-init',
      title: 'A Simple Greeting',
    });
    const projectSession = makeSummary({
      id: 'focus-project-folder-init',
      title: 'Initial project task',
      workspaceRoot: '/Users/dev/untitled folder',
    });

    // Before lazy controllers mount (bridges still null), show skeleton instead of flashing a bare persisted folder.
    const { rerender } = render(
      <TooltipProvider>
        <FocusSidebar projectBridge={null} terminalBridge={null} />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="focus-sidebar-loading"]')).not.toBeNull();
    expect(screen.queryByText('untitled folder')).toBeNull();

    // While controllers are mounted but initial session fetch has not settled, keep skeleton visible.
    rerender(
      <TooltipProvider>
        <FocusSidebar
          projectBridge={makeBridge({ loading: false, sessionsLoaded: false })}
          terminalBridge={makeBridge({ loading: true, sessionsLoaded: false })}
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="focus-sidebar-loading"]')).not.toBeNull();
    expect(screen.queryByText('untitled folder')).toBeNull();

    // Once both bridges settle, render all groups and sessions together.
    rerender(
      <TooltipProvider>
        <FocusSidebar
          projectBridge={makeBridge({
            sessions: [ungroupedSession, projectSession],
            loading: false,
            sessionsLoaded: true,
          })}
          terminalBridge={makeBridge({
            loading: false,
            sessionsLoaded: true,
          })}
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="focus-sidebar-loading"]')).toBeNull();
    expect(screen.getByText('A Simple Greeting')).toBeVisible();
    expect(screen.getByText('untitled folder')).toBeVisible();
    expect(screen.getByText('Initial project task')).toBeVisible();

    // Subsequent refreshes must not flash back to the initial loading skeleton.
    rerender(
      <TooltipProvider>
        <FocusSidebar
          projectBridge={makeBridge({
            sessions: [ungroupedSession, projectSession],
            loading: true,
            sessionsLoaded: true,
          })}
          terminalBridge={makeBridge({
            loading: true,
            sessionsLoaded: true,
          })}
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="focus-sidebar-loading"]')).toBeNull();
    expect(screen.getByText('A Simple Greeting')).toBeVisible();
    expect(screen.getByText('Initial project task')).toBeVisible();
  });

  it('hydrates both Focus lane sidebar bridges on initial load even while one lane is hidden', async () => {
    useAppStore.setState({ activeSection: 'terminal' });
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      hasExplicitLane: true,
      sidebarOpen: true,
      terminalOpen: true,
    });
    const onProjectBridge = vi.fn();
    const onTerminalBridge = vi.fn();

    render(
      <TooltipProvider>
        <FocusAgent
          onProjectBridge={onProjectBridge}
          onTerminalBridge={onTerminalBridge}
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(onProjectBridge).toHaveBeenCalled();
      expect(onTerminalBridge).toHaveBeenCalled();
    }, { timeout: 5_000 });

    const projectLane = document.querySelector('[data-slot="focus-lane-project"]');
    const terminalLane = document.querySelector('[data-slot="focus-lane-terminal"]');
    expect(projectLane).toHaveAttribute('hidden');
    expect(projectLane).toHaveAttribute('aria-hidden', 'true');
    expect(projectLane).toHaveAttribute('inert');
    expect(terminalLane).not.toHaveAttribute('hidden');
  });

  it('paginates large project session lists in steps, keeps active sessions surfaced, exposes hidden waiting count, and resets on collapse or show-less', async () => {
    const user = userEvent.setup();
    const sessions = Array.from({ length: 40 }, (_, index) => makeSummary({
      id: `focus-project-many-${index + 1}`,
      title: `Big Task #${index + 1}`,
      workspaceRoot: '/Users/dev/h86',
      status: index === 30 ? 'waiting' : 'idle',
      updatedAt: new Date(Date.UTC(2026, 11, 21, 10, 0, 0) - index * 60_000).toISOString(),
    }));
    const projectBridge = makeBridge({
      sessions,
      activeSessionId: 'focus-project-many-25',
    });

    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const projectGroup = document.querySelector('[data-project-path="/Users/dev/h86"]') as HTMLElement;
    // Top 5 + active out-of-slice session (#25) are shown; remaining 34 are folded.
    expect(within(projectGroup).getByText('Big Task #1')).toBeVisible();
    expect(within(projectGroup).getByText('Big Task #5')).toBeVisible();
    expect(within(projectGroup).getByText('Big Task #25')).toBeVisible();
    expect(within(projectGroup).queryByText('Big Task #6')).toBeNull();
    // Waiting session (#31) inside the folded tail surfaces its waiting badge on the overflow row.
    const overflowRow = projectGroup.querySelector('[data-slot="focus-sidebar-group-overflow"]') as HTMLElement;
    expect(overflowRow).toHaveClass('h-7');
    expect(overflowRow.querySelector('[data-slot="focus-group-waiting-badge"]')).toHaveTextContent('1');

    // First click loads the next batch (+15 => 20 base + active #25 = 21 shown, 19 remaining) and reveals Show less.
    await user.click(within(projectGroup).getByRole('button', { name: t('focus.sidebar.showMoreSessions', { count: 34 }) }));
    expect(within(projectGroup).getByText('Big Task #20')).toBeVisible();
    expect(within(projectGroup).queryByText('Big Task #21')).toBeNull();
    expect(within(projectGroup).getByRole('button', { name: t('focus.sidebar.showMoreSessions', { count: 19 }) })).toBeVisible();
    expect(within(projectGroup).getByRole('button', { name: t('focus.sidebar.showLessSessions') })).toBeVisible();

    // Clicking Show less folds cleanly back to the initial 5 (+ active #25).
    await user.click(within(projectGroup).getByRole('button', { name: t('focus.sidebar.showLessSessions') }));
    expect(within(projectGroup).queryByText('Big Task #20')).toBeNull();
    expect(within(projectGroup).getByRole('button', { name: t('focus.sidebar.showMoreSessions', { count: 34 }) })).toBeVisible();

    // Expanding once, then collapsing and re-expanding the folder resets the pagination back to 5.
    await user.click(within(projectGroup).getByRole('button', { name: t('focus.sidebar.showMoreSessions', { count: 34 }) }));
    expect(within(projectGroup).getByText('Big Task #20')).toBeVisible();
    await user.click(within(projectGroup).getByRole('button', { name: 'h86' }));
    expect(within(projectGroup).queryByText('Big Task #1')).toBeNull();
    await user.click(within(projectGroup).getByRole('button', { name: 'h86' }));
    expect(within(projectGroup).getByText('Big Task #5')).toBeVisible();
    expect(within(projectGroup).queryByText('Big Task #20')).toBeNull();

    // Recent flat view also paginates > 30 sessions cleanly.
    await user.click(document.querySelector('[data-slot="focus-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('focus.sidebar.viewMode.recent') }));
    const recentList = document.querySelector('[data-slot="focus-sidebar-recent-list"]') as HTMLElement;
    expect(within(recentList).getByText('Big Task #30')).toBeVisible();
    expect(within(recentList).queryByText('Big Task #31')).toBeNull();
    await user.click(within(recentList).getByRole('button', { name: t('focus.sidebar.showMoreSessions', { count: 10 }) }));
    expect(within(recentList).getByText('Big Task #40')).toBeVisible();
    await user.click(within(recentList).getByRole('button', { name: t('focus.sidebar.showLessSessions') }));
    expect(within(recentList).queryByText('Big Task #31')).toBeNull();
  });

  it('offers quick reopen/reconnect actions on offline terminal groups and aligns Focus when connected', async () => {
    const user = userEvent.setup();
    const openLocal = vi.fn(async (_profile, options?: { onAttemptStarted?: (id: string) => void }) => {
      options?.onAttemptStarted?.('attempt-sidebar-local');
      act(() => {
        useTerminalStore.setState({
          activeSessionId: 'term-sidebar-local',
          sessions: [{
            sessionId: 'term-sidebar-local',
            replacesSessionId: 'attempt-sidebar-local',
            title: 'zsh',
            host: 'local',
            port: 0,
            username: 'tester',
            status: 'connected',
          }],
        });
      });
    });
    const connect = vi.fn(async () => {});
    const connectSpy = vi.spyOn(connectSessionModule, 'useConnectSession').mockReturnValue({ connect, openLocal });
    const newTabListener = vi.fn();
    document.addEventListener('shellspan:new-terminal-tab', newTabListener);

    const savedProfile = {
      id: 'p-sidebar-1',
      name: 'prod-1',
      host: '10.0.0.10',
      port: 22,
      username: 'ops',
      authMethod: 'key' as const,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    };

    try {
      useProfileStore.setState({ profiles: [savedProfile] });
      useFocusStore.setState({
        enabled: true,
        hasOpened: true,
        activeLane: 'terminal',
        hasExplicitLane: true,
        targetSessionId: null,
        conversationSessionId: 'offline-local-1',
      });
      const localOffline = makeSummary({
        id: 'offline-local-1',
        title: 'Task 1 Overview',
        scopeKey: 'terminal-login:local',
        targetId: 'terminal-old-local',
        targetLabel: 'zsh',
      });
      const remoteSavedOffline = makeSummary({
        id: 'offline-remote-saved',
        title: 'Prod check',
        scopeKey: 'terminal-login:["ops","10.0.0.10",22]',
        targetId: 'terminal-old-saved',
        targetLabel: 'prod-1',
      });
      const remoteUnknownOffline = makeSummary({
        id: 'offline-remote-unknown',
        title: 'Temp host check',
        scopeKey: 'terminal-login:["root","10.0.0.99",22]',
        targetId: 'terminal-old-unknown',
        targetLabel: 'temp-99',
      });

      const { unmount } = render(
        <TooltipProvider>
          <FocusSidebar
            projectBridge={makeBridge()}
            terminalBridge={makeBridge({
              sessions: [localOffline, remoteSavedOffline, remoteUnknownOffline],
              activeSessionId: localOffline.id,
            })}
          />
        </TooltipProvider>,
      );

      const reopenLocalBtn = screen.getByRole('button', { name: t('focus.sidebar.reopenLocalTerminal') });
      expect(reopenLocalBtn).not.toHaveAttribute('title');
      expect(reopenLocalBtn.parentElement).toHaveClass('focus-sidebar-folder-actions', 'gap-0.5');
      const localOfflineGroup = reopenLocalBtn.closest('[data-slot="focus-terminal-group"]') as HTMLElement;
      expect(within(localOfflineGroup).getByText(t('focus.sidebar.offline'))).toHaveClass('mr-0.5');
      await user.click(reopenLocalBtn);
      expect(openLocal).toHaveBeenCalledTimes(1);
      await waitFor(() => {
        expect(useFocusStore.getState().targetSessionId).toBe('term-sidebar-local');
      });

      const reconnectRemoteBtn = screen.getByRole('button', {
        name: t('focus.sidebar.reconnectTerminal', { name: 'prod-1' }),
      });
      await user.click(reconnectRemoteBtn);
      expect(connect).toHaveBeenCalledWith(savedProfile, expect.objectContaining({
        onAttemptStarted: expect.any(Function),
      }));

      const connectUnknownBtn = screen.getByRole('button', { name: t('focus.sidebar.connectTerminal') });
      await user.click(connectUnknownBtn);
      expect(newTabListener).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      document.removeEventListener('shellspan:new-terminal-tab', newTabListener);
      connectSpy.mockRestore();
      useProfileStore.setState({ profiles: [] });
    }
  });

  it('places search inline in the h-10 header without a visible sidebar title and renders a Projects section header above ungrouped and project items', async () => {
    const user = userEvent.setup();
    useTerminalStore.setState({
      sessions: [
        {
          sessionId: 'term-only-1',
          title: 'prod-term',
          host: '10.0.0.10',
          port: 22,
          username: 'ops',
          status: 'connected',
        } as never,
      ],
      activeSessionId: 'term-only-1',
    });

    const projectBridge = makeBridge({
      sessions: [
        makeSummary({ id: 'focus-general-1', title: 'General task' }),
        makeSummary({ id: 'focus-proj-1', title: 'Repo task', workspaceRoot: '/Users/dev/ShellSpan' }),
      ],
    });
    const terminalBridge = makeBridge();

    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    const aside = document.querySelector('[data-slot="focus-sidebar"]') as HTMLElement;
    expect(aside).toHaveAttribute('aria-label', t('focus.sidebar.title'));

    const header = aside.querySelector('header') as HTMLElement;
    expect(header).toHaveClass('h-10');
    expect(within(header).queryByText(t('focus.sidebar.title'))).toBeNull();
    const searchGroup = header.querySelector('.focus-sidebar-search') as HTMLElement;
    expect(searchGroup).not.toBeNull();
    expect(searchGroup).toHaveClass('h-7', 'min-w-0', 'flex-1');
    expect(header.querySelector('[data-slot="focus-new-general-session"]')).toHaveClass('size-7', 'text-muted-foreground', 'hover:text-foreground');
    expect(header.querySelector('[data-slot="focus-sidebar-filter"]')).toHaveClass('size-7', 'text-muted-foreground', 'hover:text-foreground');
    expect(header.querySelector('[data-slot="focus-add-project"]')).toBeNull();

    const projectsSection = document.querySelector('[data-slot="focus-projects-section"]') as HTMLElement;
    expect(projectsSection).not.toBeNull();
    const projectsHeading = within(projectsSection).getByText(t('focus.sidebar.projectsTitle'));
    const addProjectBtn = projectsSection.querySelector('[data-slot="focus-add-project"]') as HTMLElement;
    expect(addProjectBtn).not.toBeNull();
    expect(addProjectBtn).toHaveAttribute('aria-label', t('focus.sidebar.addProject'));
    expect(projectsHeading.parentElement).toHaveClass('flex', 'h-7', 'items-center', 'justify-between', 'pr-1', 'pl-1.5');
    expect(projectsHeading.parentElement).toContainElement(addProjectBtn);

    const generalGroup = projectsSection.querySelector('[data-slot="focus-general-group"]') as HTMLElement;
    const projectGroup = projectsSection.querySelector('[data-slot="focus-project-group"]') as HTMLElement;
    expect(generalGroup).not.toBeNull();
    expect(projectGroup).not.toBeNull();
    expect(
      projectsHeading.compareDocumentPosition(generalGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      generalGroup.compareDocumentPosition(projectGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const terminalsSection = document.querySelector('[data-slot="focus-terminals-section"]') as HTMLElement;
    expect(terminalsSection).toHaveClass('border-t');
    const terminalsHeading = within(terminalsSection).getByText(t('focus.sidebar.terminalsTitle'));
    expect(terminalsHeading.parentElement).toHaveClass('flex', 'h-7', 'items-center', 'justify-between', 'pr-1', 'pl-1.5');

    // When search only matches a terminal, Projects section hides and Terminals drops its top divider.
    const search = screen.getByRole('searchbox', { name: t('focus.sidebar.searchPlaceholder') });
    await user.type(search, 'prod-term');
    expect(document.querySelector('[data-slot="focus-projects-section"]')).toBeNull();
    expect(document.querySelector('[data-slot="focus-terminals-section"]')).not.toHaveClass('border-t');
  });

  it('does not render an inline add-project row when no local projects exist and adds projects from the section header button', async () => {
    const user = userEvent.setup();
    const projectBridge = makeBridge({
      sessions: [
        makeSummary({
          id: 'general-only-1',
          title: 'General task',
          workspaceRoot: undefined,
        }),
      ],
    });
    const terminalBridge = makeBridge();
    const onPickFolder = vi.fn(async () => '/Users/dev/clean-repo');

    render(
      <TooltipProvider>
        <FocusSidebar
          projectBridge={projectBridge}
          terminalBridge={terminalBridge}
          onPickFolder={onPickFolder}
        />
      </TooltipProvider>,
    );

    const projectsSection = document.querySelector('[data-slot="focus-projects-section"]') as HTMLElement;
    expect(projectsSection).not.toBeNull();
    expect(projectsSection.querySelector('[data-slot="focus-projects-empty-action"]')).toBeNull();
    expect(within(projectsSection).queryByText(t('focus.sidebar.addProject'))).toBeNull();

    const addProjectBtn = projectsSection.querySelector('[data-slot="focus-add-project"]') as HTMLButtonElement;
    expect(addProjectBtn).not.toBeNull();
    await user.click(addProjectBtn);
    await waitFor(() => expect(onPickFolder).toHaveBeenCalledTimes(1));
    expect(screen.getByText('clean-repo')).toBeVisible();
  });

  it('renders session status dots at an even integer size centered inside the 14px status slot', () => {
    const projectBridge = makeBridge({
      sessions: [
        makeSummary({
          id: 'running-dot-1',
          title: 'Active task',
          status: 'running',
        }),
      ],
    });

    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const statusDot = document.querySelector('.ai-session-row-status[data-state="running"]') as HTMLElement;
    expect(statusDot).not.toBeNull();
    expect(statusDot).toHaveClass('size-1.5', 'shrink-0');
    expect(statusDot.parentElement).toHaveClass('size-3.5', 'items-center', 'justify-center');
  });

  it('keeps parent folder and terminal group rows hover-only without selected highlight styles', () => {
    useWorkbenchWorkspaceStore.getState().addProject('/Users/dev/hover-only-repo');
    useWorkbenchWorkspaceStore.getState().setSelectedRoot('/Users/dev/hover-only-repo');
    useTerminalStore.setState({
      sessions: [
        {
          sessionId: 'term-hover-1',
          title: 'prod-hover',
          host: '10.0.0.11',
          port: 22,
          username: 'ops',
          status: 'connected',
        } as never,
      ],
      activeSessionId: 'term-hover-1',
    });

    const projectBridge = makeBridge({
      sessions: [
        makeSummary({
          id: 'general-active-1',
          title: 'General active session',
          status: 'running',
        }),
      ],
      activeSessionId: 'general-active-1',
    });

    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const folderRows = document.querySelectorAll('.focus-sidebar-folder-row');
    expect(folderRows.length).toBeGreaterThanOrEqual(3);
    for (const row of folderRows) {
      expect(row).toHaveClass('hover:bg-accent');
      expect(row).not.toHaveClass('bg-app-tab-active');
      expect(row).not.toHaveClass('bg-app-tab-active/60');
      expect(row).not.toHaveClass('text-app-tab-accent');
      expect(row).not.toHaveClass('focus-within:bg-accent');
    }

    // Child session row still preserves active selected styling.
    const activeSessionRow = document.querySelector('[data-slot="focus-sidebar-session-row"][data-selected="true"]');
    expect(activeSessionRow).toHaveClass('bg-app-tab-active', 'text-app-tab-accent');
  });

  it('renders text-only grouped overflow menus with extended actions and pinned section support', async () => {
    const user = userEvent.setup();
    useWorkbenchWorkspaceStore.setState({
      projects: [{ path: '/Users/dev/infra-ops', pinned: false, collapsed: false, addedAt: 100 }],
      selectedRoot: '/Users/dev/infra-ops',
    });
    const session = makeSummary({
      id: 'focus-project-menu-check',
      title: 'Check menu items',
      workspaceRoot: '/Users/dev/infra-ops',
    });
    render(
      <TooltipProvider>
        <FocusSidebar projectBridge={makeBridge({ sessions: [session] })} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const sessionRow = document.querySelector('[data-slot="focus-sidebar-session-row"]') as HTMLElement;
    expect(sessionRow.querySelector('[data-slot="focus-session-quick-archive"]')).toBeNull();
    expect(document.querySelector('[data-slot="focus-pinned-section"]')).toBeNull();

    const sessionActionsButton = screen.getByRole('button', { name: t('ai.workspace.sessions.actions', { title: session.title }) });
    sessionActionsButton.focus();
    await user.keyboard('{Enter}');
    const sessionMenu = document.querySelector('[data-slot="dropdown-menu-content"]') as HTMLElement;
    expect(sessionMenu).toHaveAttribute('data-align', 'start');
    expect(sessionMenu).toHaveClass('rounded-lg');
    expect(sessionMenu).not.toHaveClass('rounded-xl');
    for (const item of await screen.findAllByRole('menuitem')) {
      expect(item.querySelector('svg')).toBeNull();
    }
    expect(sessionMenu.querySelector('[data-slot="dropdown-menu-separator"]')).not.toBeNull();
    expect(within(sessionMenu).getByRole('menuitem', { name: t('focus.sidebar.copyTitle') })).toBeVisible();
    expect(within(sessionMenu).getByRole('menuitem', { name: t('focus.sidebar.copySessionId') })).toBeVisible();

    // Pin the conversation directly from the session menu -> surfaces dedicated Pinned section
    // and places the pin indicator in the leading icon slot (not crowded next to trailing actions).
    await user.click(within(sessionMenu).getByRole('menuitem', { name: t('focus.sidebar.pinSession') }));
    const pinnedSection = document.querySelector('[data-slot="focus-pinned-section"]') as HTMLElement;
    expect(pinnedSection).not.toBeNull();
    expect(within(pinnedSection).getByText('Check menu items')).toBeVisible();
    const pinnedRow = pinnedSection.querySelector('[data-slot="focus-sidebar-session-row"]') as HTMLElement;
    const pinIndicator = pinnedRow.querySelector('[data-slot="focus-session-pin-indicator"]') as HTMLElement;
    expect(pinIndicator).not.toBeNull();
    expect(pinIndicator.parentElement).toHaveClass('size-3.5', 'items-center', 'justify-center');
    expect(pinnedRow.querySelector('button')?.firstElementChild).toBe(pinIndicator.parentElement);

    // Pin the entire project from the project overflow menu and verify text-only menu items.
    await user.click(screen.getByRole('button', { name: t('focus.sidebar.projectActions', { name: 'infra-ops' }) }));
    for (const item of await screen.findAllByRole('menuitem')) {
      expect(item.querySelector('svg')).toBeNull();
    }
    const projectMenu = document.querySelector('[data-slot="dropdown-menu-content"]') as HTMLElement;
    expect(projectMenu).toHaveAttribute('data-align', 'start');
    expect(projectMenu).toHaveClass('rounded-lg');
    expect(projectMenu).not.toHaveClass('rounded-xl');
    expect(projectMenu.querySelector('[data-slot="dropdown-menu-separator"]')).not.toBeNull();
    expect(within(projectMenu).getByRole('menuitem', { name: t('focus.sidebar.newSession') })).toBeVisible();
    expect(within(projectMenu).getByRole('menuitem', { name: t('focus.sidebar.copyPath') })).toBeVisible();
    await user.click(within(projectMenu).getByRole('menuitem', { name: t('focus.sidebar.pinProject') }));
    expect(pinnedSection.querySelector('[data-project-path="/Users/dev/infra-ops"]')).not.toBeNull();
  });

  it('turns the empty terminals placeholder into an actionable connect trigger', async () => {
    const user = userEvent.setup();
    const newTabSpy = vi.fn();
    document.addEventListener('shellspan:new-terminal-tab', newTabSpy);
    try {
      render(
        <TooltipProvider>
          <FocusSidebar projectBridge={makeBridge()} terminalBridge={makeBridge()} />
        </TooltipProvider>,
      );

      const emptyTerminalAction = document.querySelector<HTMLButtonElement>('[data-slot="focus-terminals-empty-action"]');
      expect(emptyTerminalAction).not.toBeNull();
      expect(emptyTerminalAction).toHaveTextContent(t('focus.sidebar.noTerminals'));
      await user.click(emptyTerminalAction!);
      expect(newTabSpy).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('shellspan:new-terminal-tab', newTabSpy);
    }
  });
});
