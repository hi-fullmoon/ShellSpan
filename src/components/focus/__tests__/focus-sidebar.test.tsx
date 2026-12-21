import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TooltipProvider } from '@/components/ui/tooltip';
import { FocusLayout } from '../focus-layout';
import { FocusSidebar } from '../focus-sidebar';
import type { AiSidebarBridge } from '@/components/ai/workspace/ai-workspace-controller';
import type { AiSessionSummary } from '@/lib/ai/session-adapter';
import { initI18n, t } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useFocusStore } from '@/stores/focusStore';
import { useTerminalStore } from '@/stores/terminalStore';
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
      busy: false,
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
    await user.click(screen.getByRole('button', { name: t('focus.sidebar.projectActions', { name: 'infra-ops' }) }));
    await user.click(await screen.findByRole('menuitem', { name: t('focus.sidebar.removeProject') }));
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
    expect(document.querySelector('.ai-session-search')).not.toBeNull();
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
    expect(folderRow).toHaveClass('pr-1');
    const sessionRow = projectGroup?.querySelector('[data-slot="focus-sidebar-session-row"]');
    expect(sessionRow).toHaveClass('pr-1');
    expect(sessionRow?.querySelector('.focus-sidebar-session-menu')).not.toHaveClass('mr-0.5');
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
});
