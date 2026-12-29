import { readFileSync } from 'node:fs';
import { StrictMode, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TooltipProvider } from '@/components/ui/tooltip';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { AgentWorkspaceLayout } from '../agent-workspace-layout';
import { AgentWorkspaceSidebar } from '../agent-workspace-sidebar';
import { AgentWorkspaceAgent } from '../agent-workspace';
import type { AiSidebarBridge } from '@/components/ai/workspace/ai-workspace-controller';
import type { AiSessionSummary } from '@/lib/ai/session-adapter';
import { initI18n, t } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import * as connectSessionModule from '@/hooks/useConnectSession';
import { localProjectKey, useWorkbenchWorkspaceStore } from '@/stores/workbenchWorkspaceStore';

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

describe('AgentWorkspaceSidebar', () => {
  beforeEach(async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    useWorkbenchWorkspaceStore.getState().resetForTests();
    useTerminalStore.setState({ sessions: [], activeSessionId: null });
    useAgentWorkspaceStore.setState({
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
          id: 'agent-workspace-project-general-1',
          title: 'Multi-host check',
        }),
        makeSummary({
          id: 'agent-workspace-project-repo-1',
          title: 'Refactor sidebar',
          workspaceRoot: '/Users/dev/ShellSpan',
        }),
        makeSummary({
          id: 'agent-workspace-project-h21-1',
          title: 'Legacy deploy fix',
          workspaceRoot: '/Users/dev/h21',
          status: 'waiting',
        }),
      ],
    });
    const terminalBridge = makeBridge();

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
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
    expect(h21Group.querySelector('[data-slot="agent-workspace-group-waiting-badge"]')).toHaveTextContent('1');

    // Click + on ShellSpan to immediately select root and start a fresh project session.
    await user.click(screen.getByRole('button', { name: t('agentWorkspace.sidebar.newProjectSession', { name: 'ShellSpan' }) }));
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).toBe('/Users/dev/ShellSpan');
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
    expect(projectBridge.newSession).toHaveBeenCalledTimes(1);
  });

  it('adds a project folder, supports pinning and removing from list, and keeps search filtering reactive', async () => {
    const user = userEvent.setup();
    const projectBridge = makeBridge();
    const terminalBridge = makeBridge();
    const onPickFolder = vi.fn(async () => '/Users/dev/infra-ops');

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar
          projectBridge={projectBridge}
          terminalBridge={terminalBridge}
          onPickFolder={onPickFolder}
        />
      </TooltipProvider>,
    );

    await user.click(document.querySelector('[data-slot="agent-workspace-add-project"]')!);
    await user.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.addLocalProject') }));
    await waitFor(() => expect(onPickFolder).toHaveBeenCalledTimes(1));
    expect(screen.getByText('infra-ops')).toBeVisible();
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).toBe('/Users/dev/infra-ops');
    expect(projectBridge.newSession).toHaveBeenCalledTimes(1);

    // Search filters down projects.
    const search = screen.getByRole('searchbox', { name: t('agentWorkspace.sidebar.searchPlaceholder') });
    await user.type(search, 'non-existent-project');
    expect(screen.queryByText('infra-ops')).toBeNull();
    await user.clear(search);
    expect(screen.getByText('infra-ops')).toBeVisible();

    // Remove project requires confirmation before hiding it from the sidebar.
    const actionsButton = screen.getByRole('button', { name: t('agentWorkspace.sidebar.projectActions', { name: 'infra-ops' }) });
    expect(actionsButton).toHaveClass('data-popup-open:bg-foreground/10', 'data-popup-open:text-foreground');
    await user.click(actionsButton);
    const removeMenuItem = await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.removeProject') });
    expect(actionsButton).toHaveAttribute('data-popup-open');
    await user.click(removeMenuItem);
    expect(await screen.findByText(t('agentWorkspace.sidebar.removeProjectConfirmTitle'))).toBeVisible();
    // Canceling keeps the project in the sidebar.
    await user.click(screen.getByRole('button', { name: t('common.cancel') }));
    expect(screen.getByText('infra-ops')).toBeVisible();

    // Confirming removes the project from the sidebar.
    await user.click(screen.getByRole('button', { name: t('agentWorkspace.sidebar.projectActions', { name: 'infra-ops' }) }));
    await user.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.removeProject') }));
    await user.click(await screen.findByRole('button', { name: t('agentWorkspace.sidebar.removeProject') }));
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
      id: 'agent-workspace-agent-term-prod-1-abc',
      title: 'Inspect systemd unit',
      targetId: 'terminal-term-prod-1',
      targetLabel: 'prod-api',
      scopeKey: 'ssh:ops@10.0.0.10:22',
    });
    const projectBridge = makeBridge();
    const terminalBridge = makeBridge({ sessions: [terminalSession] });

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    expect(screen.getByText('prod-api')).toBeVisible();
    expect(screen.getByText('Inspect systemd unit')).toBeVisible();

    await user.click(screen.getByText('Inspect systemd unit').closest('button')!);
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('terminal');
    expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(true);
    expect(useAgentWorkspaceStore.getState().targetSessionId).toBe('term-prod-1');
    expect(terminalBridge.openSession).toHaveBeenCalledWith(terminalSession);
  });

  it('collapses long project session lists after 5 items and switches to recent flat view', async () => {
    const user = userEvent.setup();
    const sessions = Array.from({ length: 7 }, (_, index) => makeSummary({
      id: `agent-workspace-project-s-${index + 1}`,
      title: `Task #${index + 1}`,
      workspaceRoot: '/Users/dev/big-repo',
      updatedAt: `2026-12-21T0${index}:00:00Z`,
    }));
    const projectBridge = makeBridge({ sessions });
    const terminalBridge = makeBridge();

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    expect(screen.getByText('Task #1')).toBeVisible();
    expect(screen.queryByText('Task #7')).toBeNull();
    await user.click(screen.getByRole('button', { name: t('agentWorkspace.sidebar.showMoreSessions', { count: 2 }) }));
    expect(screen.getByText('Task #7')).toBeVisible();

    // Switch layout to recent flat list via options menu.
    await user.click(document.querySelector('[data-slot="agent-workspace-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('agentWorkspace.sidebar.viewMode.recent') }));
    expect(document.querySelector('[data-slot="agent-workspace-sidebar-recent-list"]')).not.toBeNull();
    expect(screen.getByText('Task #7')).toBeVisible();
  });

  it('aligns sidebar visual tokens, shared Badge, status dot, search input, and independent three-pane column layout', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    const projectBridge = makeBridge({
      sessions: [
        makeSummary({
          id: 'agent-workspace-project-waiting-1',
          title: 'Wait approval task',
          workspaceRoot: '/Users/dev/ShellSpan',
          status: 'waiting',
        }),
      ],
    });
    useWorkbenchWorkspaceStore.getState().setProjectCollapsed('/Users/dev/ShellSpan', true);

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const aside = document.querySelector('[data-slot="agent-workspace-sidebar"]');
    expect(aside).toHaveClass('ai-panel-shell', 'bg-muted/35');
    const searchGroup = document.querySelector('.ai-session-search');
    expect(searchGroup).not.toBeNull();
    expect(searchGroup).toHaveClass('agent-workspace-sidebar-search', 'h-7', 'rounded-lg', 'has-[>[data-align=inline-start]]:[&>input]:pl-1');
    expect(searchGroup?.querySelector('input')).toHaveClass('text-xs');
    expect(document.querySelector('.ai-session-browser-scroll')).not.toBeNull();

    const waitingBadge = document.querySelector('[data-slot="agent-workspace-group-waiting-badge"]');
    expect(waitingBadge).not.toBeNull();
    expect(waitingBadge).toHaveTextContent('1');

    // Expand and verify shared ai-session-row-status + gap-1 spacing.
    useWorkbenchWorkspaceStore.getState().setProjectCollapsed('/Users/dev/ShellSpan', false);
    cleanup();

    render(
      <TooltipProvider>
        <AgentWorkspaceLayout>
          <div data-testid="terminal-child" />
        </AgentWorkspaceLayout>
      </TooltipProvider>,
    );

    const sidebarPane = document.querySelector('[data-slot="agent-workspace-sidebar-pane"]');
    const splitLayout = document.querySelector('[data-slot="agent-workspace-layout"]');
    expect(sidebarPane).not.toBeNull();
    expect(splitLayout).not.toBeNull();
    // Sidebar must live outside the split pane so AgentWorkspaceDivider only divides middle agent and right terminal.
    expect(splitLayout!.contains(sidebarPane)).toBe(false);
    // Both dividers (left sidebar divider + right agent/terminal divider) are rendered and keyboard-resizable.
    const sidebarDivider = document.querySelector<HTMLElement>('[data-slot="agent-workspace-sidebar-divider"]');
    const rightDivider = document.querySelector<HTMLElement>('[data-slot="agent-workspace-divider"]');
    expect(sidebarDivider).not.toBeNull();
    expect(rightDivider).not.toBeNull();
    expect(splitLayout!.contains(sidebarDivider)).toBe(false);
    const initialWidth = useAgentWorkspaceStore.getState().sidebarWidth;
    act(() => {
      sidebarDivider!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(useAgentWorkspaceStore.getState().sidebarWidth).toBe(initialWidth + 16);
  });

  it('opens the view/filter dropdown menu inside full AgentWorkspaceLayout under React StrictMode without crashing', async () => {
    const user = userEvent.setup();
    useAppStore.setState({ activeSection: 'terminal' });
    render(
      <StrictMode>
        <TooltipProvider>
          <AgentWorkspaceLayout>
            <div data-testid="terminal-child" />
          </AgentWorkspaceLayout>
        </TooltipProvider>
      </StrictMode>,
    );

    const trigger = await waitFor(() => {
      const node = document.querySelector('[data-slot="agent-workspace-sidebar-filter"]');
      expect(node).not.toBeNull();
      return node!;
    });
    await user.click(trigger);
    const groupedItem = await screen.findByRole('menuitemradio', { name: t('agentWorkspace.sidebar.viewMode.grouped') });
    expect(groupedItem).toBeVisible();
    expect(groupedItem).toHaveClass('text-xs');
    expect(screen.getByRole('menuitemradio', { name: t('agentWorkspace.sidebar.sort.name') })).toBeVisible();
    const refreshItem = screen.getByRole('menuitem', { name: t('common.refresh') });
    expect(refreshItem).toHaveClass('text-xs');
    expect(refreshItem.querySelector('svg')).toBeNull();
  });

  it('does not reorder projects or re-open when clicking project sessions or the already-active session', async () => {
    const user = userEvent.setup();
    const sessionA = makeSummary({
      id: 'agent-workspace-project-a',
      title: 'Session A',
      workspaceRoot: '/Users/dev/for-you',
      updatedAt: '2026-12-21T03:00:00Z',
    });
    const sessionB = makeSummary({
      id: 'agent-workspace-project-b',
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
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    // Clicking the already active session is a no-op.
    await user.click(screen.getByText('Session A').closest('button')!);
    expect(projectBridge.openSession).not.toHaveBeenCalled();

    // Clicking another project's session opens it without mutating persisted projects order.
    await user.click(screen.getByText('Session B').closest('button')!);
    expect(projectBridge.openSession).toHaveBeenCalledWith(sessionB);
    expect(useWorkbenchWorkspaceStore.getState().projects).toEqual([]);
    const projectPaths = Array.from(document.querySelectorAll('[data-slot="agent-workspace-project-group"]'))
      .map((node) => node.getAttribute('data-project-path'));
    expect(projectPaths).toEqual(['/Users/dev/for-you', '/Users/dev/untitled-folder']);
  });

  it('supports manual project reordering and preserves the custom order in the sidebar', () => {
    const projectBridge = makeBridge({
      sessions: [
        makeSummary({
          id: 'agent-workspace-project-a',
          title: 'Session A',
          workspaceRoot: '/Users/dev/for-you',
          updatedAt: '2026-12-21T03:00:00Z',
        }),
        makeSummary({
          id: 'agent-workspace-project-b',
          title: 'Session B',
          workspaceRoot: '/Users/dev/untitled-folder',
          updatedAt: '2026-12-21T02:00:00Z',
        }),
      ],
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const getPaths = () => Array.from(document.querySelectorAll('[data-slot="agent-workspace-project-group"]'))
      .map((node) => node.getAttribute('data-project-path'));

    expect(getPaths()).toEqual(['/Users/dev/for-you', '/Users/dev/untitled-folder']);
    const projectGroup = document.querySelector('[data-project-path="/Users/dev/for-you"]');
    expect(projectGroup).toHaveAttribute('data-draggable', 'true');
    expect(projectGroup?.querySelector('button')?.className).not.toContain('active:cursor-grabbing');
    expect(projectGroup?.querySelector('[data-slot="agent-workspace-project-folder-icon"]')).toHaveAttribute('data-state', 'expanded');
    const folderRow = projectGroup?.querySelector('.agent-workspace-sidebar-folder-row');
    expect(folderRow).toHaveClass('h-7', 'pr-1');
    expect(projectGroup?.querySelector('button')).toHaveClass('h-full', 'pl-1.5');
    const sessionRow = projectGroup?.querySelector('[data-slot="agent-workspace-sidebar-session-row"]');
    expect(sessionRow).toHaveClass('pr-1');
    expect(sessionRow?.querySelector('button')).toHaveClass('min-h-7');
    const sessionMenuBtn = sessionRow?.querySelector('.agent-workspace-sidebar-session-menu') as HTMLElement | null;
    expect(sessionMenuBtn).toHaveClass('size-5', 'rounded-md');
    expect(sessionMenuBtn).not.toHaveClass('rounded-full');
    expect(sessionMenuBtn).not.toHaveClass('mr-0.5');
    expect(sessionMenuBtn?.querySelector('svg')).toHaveClass('size-3');
    act(() => {
      useWorkbenchWorkspaceStore.getState().setProjectCollapsed('/Users/dev/for-you', true);
    });
    expect(projectGroup?.querySelector('[data-slot="agent-workspace-project-folder-icon"]')).toHaveAttribute('data-state', 'collapsed');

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

  it('locks agent-workspace-terminal-inner width while collapsing so terminal content does not squish', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    useAgentWorkspaceStore.setState({ enabled: true, hasOpened: true, activeLane: 'terminal', terminalOpen: true, split: 0.6 });
    const originalGetAnimations = HTMLElement.prototype.getAnimations;
    Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
      configurable: true,
      value: () => [],
    });

    try {
      render(
        <TooltipProvider>
          <AgentWorkspaceLayout>
            <div data-testid="terminal-child" />
          </AgentWorkspaceLayout>
        </TooltipProvider>,
      );

      const frame = document.querySelector<HTMLElement>('[data-slot="agent-workspace-layout"]')!;
      const terminalPane = document.querySelector<HTMLElement>('[data-slot="agent-workspace-terminal"]')!;
      expect(terminalPane.querySelector('[data-slot="agent-workspace-terminal-inner"]')).not.toBeNull();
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
        useAgentWorkspaceStore.getState().setTerminalOpen(false);
      });

      expect(terminalPane).toHaveAttribute('data-pane-transition', 'closing');
      expect(terminalPane.style.getPropertyValue('--agent-workspace-terminal-lock-width')).toBe('399px');
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
        configurable: true,
        value: originalGetAnimations,
      });
    }
  });

  it('applies --agent-workspace-terminal-lock-width before child useLayoutEffect runs when expanding the terminal pane', () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      terminalOpen: false,
      split: 0.6,
    });
    const originalGetAnimations = HTMLElement.prototype.getAnimations;
    Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
      configurable: true,
      value: () => [],
    });

    const observedLockWidths: string[] = [];
    function ChildLayoutProbe() {
      const open = useAgentWorkspaceStore((s) => s.terminalOpen);
      useLayoutEffect(() => {
        if (!open) return;
        const pane = document.querySelector<HTMLElement>('[data-slot="agent-workspace-terminal"]');
        observedLockWidths.push(pane?.style.getPropertyValue('--agent-workspace-terminal-lock-width') ?? '');
      }, [open]);
      return <div data-testid="terminal-child-probe" />;
    }

    try {
      render(
        <TooltipProvider>
          <AgentWorkspaceLayout>
            <ChildLayoutProbe />
          </AgentWorkspaceLayout>
        </TooltipProvider>,
      );

      const frame = document.querySelector<HTMLElement>('[data-slot="agent-workspace-layout"]')!;
      const terminalPane = document.querySelector<HTMLElement>('[data-slot="agent-workspace-terminal"]')!;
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
        useAgentWorkspaceStore.getState().setTerminalOpen(true);
      });

      expect(terminalPane).toHaveAttribute('data-pane-transition', 'opening-start');
      expect(observedLockWidths).toEqual(['399px']);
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
    useAgentWorkspaceStore.setState({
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
          <AgentWorkspaceLayout>
            <div data-testid="terminal-child" />
          </AgentWorkspaceLayout>
        </TooltipProvider>,
      );

      const terminalPane = document.querySelector<HTMLElement>('[data-slot="agent-workspace-terminal"]')!;
      expect(terminalPane).toHaveClass('hidden');

      act(() => {
        useAgentWorkspaceStore.getState().enterForTerminal('term-snap', 'term-session-1');
      });

      expect(terminalPane).not.toHaveClass('hidden');
      expect(terminalPane).not.toHaveAttribute('data-pane-transition');

      act(() => {
        useAgentWorkspaceStore.getState().enterForProject(undefined, 'proj-session-1');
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
        <AgentWorkspaceSidebar
          projectBridge={makeBridge({ loading: true })}
          terminalBridge={makeBridge({ loading: true })}
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="agent-workspace-sidebar-loading"]')).not.toBeNull();

    // Error notice renders inline when session fetch fails.
    rerender(
      <TooltipProvider>
        <AgentWorkspaceSidebar
          projectBridge={makeBridge({ error: 'Failed to load sessions' })}
          terminalBridge={makeBridge()}
        />
      </TooltipProvider>,
    );
    expect(screen.getByText('Failed to load sessions')).toBeVisible();

    // Grouped search with zero matches renders a single unified empty state (no orphan terminal section).
    rerender(
      <TooltipProvider>
        <AgentWorkspaceSidebar
          projectBridge={makeBridge({
            sessions: [
              makeSummary({ id: 's-1', title: 'Alpha task', workspaceRoot: '/Users/dev/alpha' }),
            ],
          })}
          terminalBridge={makeBridge()}
        />
      </TooltipProvider>,
    );
    const search = screen.getByRole('searchbox', { name: t('agentWorkspace.sidebar.searchPlaceholder') });
    await user.type(search, 'zzzz-no-match');
    expect(document.querySelector('[data-slot="agent-workspace-sidebar-empty"]')).toHaveTextContent(t('common.noSearchResults'));
    expect(document.querySelector('[data-slot="agent-workspace-terminals-section"]')).toBeNull();

    // Clear search button resets query immediately.
    await user.click(document.querySelector('[data-slot="agent-workspace-sidebar-search-clear"]')!);
    expect(search).toHaveValue('');
    expect(screen.getByText('Alpha task')).toBeVisible();

    // Selecting "Running" filter surfaces active indicator + filter chip and allows one-click reset.
    const filterButton = document.querySelector('[data-slot="agent-workspace-sidebar-filter"]') as HTMLElement;
    expect(filterButton).toHaveClass('text-muted-foreground', 'hover:text-foreground');
    await user.click(filterButton);
    expect(document.querySelector('[data-slot="dropdown-menu-content"]')).toHaveAttribute('data-align', 'start');
    await user.click(await screen.findByRole('menuitemradio', { name: t('ai.workspace.sessions.filter.running') }));
    expect(filterButton).toHaveClass('text-primary', 'hover:text-primary', 'data-popup-open:text-primary');
    expect(filterButton).not.toHaveClass('text-muted-foreground');
    expect(document.querySelector('[data-slot="agent-workspace-sidebar-filter-dot"]')).not.toBeNull();
    const filterChip = document.querySelector('[data-slot="agent-workspace-sidebar-active-filter"]') as HTMLElement;
    expect(filterChip).not.toBeNull();
    expect(document.querySelector('[data-slot="agent-workspace-sidebar-empty"]')).toHaveTextContent(t('agentWorkspace.sidebar.emptyFiltered'));

    await user.click(within(filterChip).getByRole('button', { name: t('agentWorkspace.sidebar.clearFilter') }));
    expect(document.querySelector('[data-slot="agent-workspace-sidebar-active-filter"]')).toBeNull();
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
        <AgentWorkspaceSidebar
          projectBridge={projectBridge}
          terminalBridge={terminalBridge}
        />
      </TooltipProvider>,
    );

    // Pinned project renders in dedicated Pinned section above Projects.
    const pinnedSection = document.querySelector('[data-slot="agent-workspace-pinned-section"]') as HTMLElement;
    expect(pinnedSection).not.toBeNull();
    expect(within(pinnedSection).getByText(t('agentWorkspace.sidebar.pinnedTitle'))).toBeVisible();
    const pinnedGroup = pinnedSection.querySelector('[data-project-path="/Users/dev/pinned-repo"]') as HTMLElement;
    expect(pinnedGroup).not.toBeNull();
    expect(pinnedGroup).toHaveAttribute('data-has-active-session', 'true');
    const pinnedToggle = within(pinnedGroup).getByRole('button', { name: 'pinned-repo' });
    expect(pinnedToggle).toHaveAttribute('aria-expanded', 'false');

    // Empty unpinned project stays in Projects section and supports expand/collapse toggle without starting a session on click.
    const projectsSection = document.querySelector('[data-slot="agent-workspace-projects-section"]') as HTMLElement;
    const emptyGroup = projectsSection.querySelector('[data-project-path="/Users/dev/empty-repo"]') as HTMLElement;
    const emptyLabel = within(emptyGroup).getByText('empty-repo');
    expect(emptyLabel).toHaveClass('agent-workspace-sidebar-text-trim');
    expect(emptyLabel.parentElement).toHaveClass('h-full');
    const emptyToggle = within(emptyGroup).getByRole('button', { name: 'empty-repo' });
    expect(emptyToggle).toHaveAttribute('aria-expanded', 'true');
    expect(emptyGroup.querySelector('[data-slot="agent-workspace-group-chevron"]')).toBeNull();
    expect(emptyGroup.querySelector('[data-slot="agent-workspace-project-folder-icon"]')).toHaveAttribute('data-state', 'expanded');
    await user.click(emptyToggle);
    expect(emptyToggle).toHaveAttribute('aria-expanded', 'false');
    expect(emptyGroup.querySelector('[data-slot="agent-workspace-project-folder-icon"]')).toHaveAttribute('data-state', 'collapsed');
    expect(projectBridge.newSession).not.toHaveBeenCalled();
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).not.toBe('/Users/dev/empty-repo');
    await user.click(emptyToggle);
    expect(emptyToggle).toHaveAttribute('aria-expanded', 'true');
    expect(emptyGroup.querySelector('[data-slot="agent-workspace-project-folder-icon"]')).toHaveAttribute('data-state', 'expanded');

    // Offline terminal renders readable endpoint + Offline badge instead of raw terminal-login JSON.
    const offlineGroup = document.querySelector('[data-terminal-offline="true"]') as HTMLElement;
    expect(offlineGroup).not.toBeNull();
    expect(within(offlineGroup).getByText('ops@10.0.0.42:22')).toBeVisible();
    expect(within(offlineGroup).getByText(t('agentWorkspace.sidebar.offline'))).toBeVisible();
    expect(offlineGroup.textContent).not.toContain('terminal-login:');

    // Switch to recent flat mode and confirm readable subtitle without raw scopeKey.
    await user.click(document.querySelector('[data-slot="agent-workspace-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('agentWorkspace.sidebar.viewMode.recent') }));
    const recentList = document.querySelector('[data-slot="agent-workspace-sidebar-recent-list"]') as HTMLElement;
    expect(within(recentList).getByText('ops@10.0.0.42:22')).toBeVisible();
    expect(recentList.textContent).not.toContain('terminal-login:');
  });

  it('resets sidebar width and split ratio on divider double-click', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    useAgentWorkspaceStore.setState({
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
        <AgentWorkspaceLayout>
          <div data-testid="terminal-child" />
        </AgentWorkspaceLayout>
      </TooltipProvider>,
    );

    const sidebarDivider = document.querySelector<HTMLElement>('[data-slot="agent-workspace-sidebar-divider"]')!;
    const rightDivider = document.querySelector<HTMLElement>('[data-slot="agent-workspace-divider"]')!;

    act(() => {
      sidebarDivider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      rightDivider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });

    expect(useAgentWorkspaceStore.getState().sidebarWidth).toBe(256);
    expect(useAgentWorkspaceStore.getState().split).toBe(0.6);
  });

  it('opens the new terminal dialog from the sidebar plus button without switching away from the active project lane', async () => {
    const user = userEvent.setup();
    useAgentWorkspaceStore.setState({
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
          <AgentWorkspaceSidebar
            projectBridge={makeBridge()}
            terminalBridge={makeBridge()}
          />
        </TooltipProvider>,
      );

      await user.click(screen.getByRole('button', { name: t('agentWorkspace.connect') }));

      expect(newTabListener).toHaveBeenCalledTimes(1);
      expect((newTabListener.mock.calls[0][0] as CustomEvent<{ mode?: string }>).detail).toEqual({
        mode: 'open',
      });
      expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);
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
    useAgentWorkspaceStore.setState({
      enabled: false,
      hasOpened: false,
      activeLane: 'terminal',
      hasExplicitLane: false,
      targetSessionId: null,
      terminalOpenByLane: { project: false, terminal: true },
    });

    // From workbench, cold-start opens the project lane even if a background terminal exists.
    useAppStore.setState({ activeSection: 'workbench' });
    useAgentWorkspaceStore.getState().enter();
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
    expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);

    // From terminal with no connected terminals, cold-start also opens the project lane.
    useTerminalStore.setState({ sessions: [], activeSessionId: null });
    useAgentWorkspaceStore.setState({
      enabled: false,
      hasOpened: false,
      activeLane: 'terminal',
      hasExplicitLane: false,
      targetSessionId: null,
    });
    useAppStore.setState({ activeSection: 'terminal' });
    useAgentWorkspaceStore.getState().enter();
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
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
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: false,
      targetSessionId: 'term-online',
      conversationSessionId: null,
    });

    const offlineSession = makeSummary({
      id: 'agent-workspace-agent-offline-1',
      title: 'Offline incident review',
      scopeKey: 'terminal-login:["ops","10.0.0.99",22]',
      targetId: 'terminal-gone',
      targetLabel: 'prod-offline',
    });
    const terminalBridge = makeBridge({ sessions: [offlineSession] });

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={makeBridge()} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    await user.click(screen.getByText('Offline incident review'));

    expect(terminalBridge.openSession).toHaveBeenCalledWith(offlineSession);
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('terminal');
    expect(useAgentWorkspaceStore.getState().targetSessionId).toBeNull();
    expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);
  });

  it('rebinds an already-opened offline session when clicked again after the same host reconnects', async () => {
    const user = userEvent.setup();
    const session = makeSummary({
      id: 'agent-workspace-agent-reconnected-1',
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
    useAgentWorkspaceStore.setState({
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
        <AgentWorkspaceSidebar projectBridge={makeBridge()} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    await user.click(screen.getByText('Recovered incident'));

    expect(useAgentWorkspaceStore.getState().targetSessionId).toBe('term-99-new');
    expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(true);
    expect(terminalBridge.openSession).toHaveBeenCalledWith(session);
  });

  it('hides the ungrouped group when empty and supports custom renaming when populated', async () => {
    const user = userEvent.setup();
    const repoSession = makeSummary({
      id: 'agent-workspace-project-repo-only',
      title: 'Repo work',
      workspaceRoot: '/Users/dev/ShellSpan',
    });
    const ungroupedSession = makeSummary({
      id: 'agent-workspace-project-ungrouped-1',
      title: 'Cross-host audit',
    });
    const projectBridge = makeBridge({
      sessions: [repoSession],
      activeSessionId: repoSession.id,
    });
    const terminalBridge = makeBridge();

    const { rerender } = render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    // Hidden when there are no ungrouped sessions.
    expect(document.querySelector('[data-slot="agent-workspace-general-group"]')).toBeNull();
    expect(screen.queryByText(t('agentWorkspace.sidebar.general'))).toBeNull();

    // When an ungrouped session exists, the group is shown and can be renamed via its actions menu.
    rerender(
      <TooltipProvider>
        <AgentWorkspaceSidebar
          projectBridge={makeBridge({ sessions: [repoSession, ungroupedSession] })}
          terminalBridge={terminalBridge}
        />
      </TooltipProvider>,
    );
    const activeGeneralGroup = document.querySelector('[data-slot="agent-workspace-general-group"]') as HTMLElement;
    expect(activeGeneralGroup).not.toBeNull();
    expect(activeGeneralGroup.querySelector('[data-slot="agent-workspace-general-folder-icon"]')).toHaveAttribute('data-state', 'expanded');
    await user.click(within(activeGeneralGroup).getByRole('button', {
      name: t('agentWorkspace.sidebar.generalActions', { name: t('agentWorkspace.sidebar.general') }),
    }));
    await user.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.renameGeneral') }));

    const input = await screen.findByLabelText(t('agentWorkspace.sidebar.renameGeneralLabel'));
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
    const search = screen.getByRole('searchbox', { name: t('agentWorkspace.sidebar.searchPlaceholder') });
    await user.type(search, 'Ops Inbox');
    expect(screen.getByText('Cross-host audit')).toBeVisible();
    await user.clear(search);

    await user.click(document.querySelector('[data-slot="agent-workspace-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('agentWorkspace.sidebar.viewMode.recent') }));
    const recentList = document.querySelector('[data-slot="agent-workspace-sidebar-recent-list"]') as HTMLElement;
    expect(within(recentList).getByText('Ops Inbox')).toBeVisible();

    // Switch back to grouped view and clear name to restore default label.
    await user.click(document.querySelector('[data-slot="agent-workspace-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('agentWorkspace.sidebar.viewMode.grouped') }));
    await user.click(screen.getByRole('button', {
      name: t('agentWorkspace.sidebar.generalActions', { name: 'Ops Inbox' }),
    }));
    await user.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.renameGeneral') }));
    const resetInput = await screen.findByLabelText(t('agentWorkspace.sidebar.renameGeneralLabel'));
    await user.clear(resetInput);
    await user.click(screen.getByRole('button', { name: t('common.save') }));

    expect(useWorkbenchWorkspaceStore.getState().generalGroupName).toBeNull();
    expect(screen.getByText(t('agentWorkspace.sidebar.general'))).toBeVisible();
  });

  it('backs Focus gutters with card surface and keeps resting dividers a single physical pixel on HiDPI displays', () => {
    const focusCss = readFileSync('src/components/agent-workspace/agent-workspace.css', 'utf8');
    const globalFocusCss = readFileSync('src/styles/focus.css', 'utf8');

    expect(focusCss).toMatch(/\.agent-workspace-frame\[data-agent-workspace\]\s*>\s*\.agent-workspace-gutter\s*\{[^}]*background-color:\s*var\(--card\);/);
    expect(focusCss).not.toMatch(/\.agent-workspace-frame\[data-agent-workspace\]\s*>\s*\.agent-workspace-gutter\s*\{[^}]*display:\s*flex;/);
    expect(focusCss).toMatch(/\.agent-workspace-sidebar-gutter\s*\{[^}]*background-color:\s*var\(--card\);/);
    expect(focusCss).not.toMatch(/\.agent-workspace-sidebar-gutter\[data-right-maximized\]/);
    expect(focusCss).toContain("[data-slot='agent-workspace-file-explorer-divider']:focus-visible");
    expect(focusCss).toContain('@media (forced-colors: none) and (min-resolution: 1.25dppx)');
    expect(focusCss).toContain('--agent-workspace-divider-stop: calc(100% / 1.25);');
    expect(focusCss).toContain('@media (forced-colors: none) and (min-resolution: 1.5dppx)');
    expect(focusCss).toContain('--agent-workspace-divider-stop: calc(100% / 1.5);');
    expect(focusCss).toContain('@media (forced-colors: none) and (min-resolution: 1.75dppx)');
    expect(focusCss).toContain('--agent-workspace-divider-stop: calc(100% / 1.75);');
    expect(focusCss).toContain('@media (forced-colors: none) and (min-resolution: 2dppx)');
    expect(focusCss).toContain('--agent-workspace-divider-stop: 50%;');
    expect(focusCss).toContain('@media (forced-colors: none) and (min-resolution: 3dppx)');
    expect(focusCss).toContain('--agent-workspace-divider-stop: calc(100% / 3);');
    expect(focusCss).toMatch(
      /linear-gradient\(\s*to right,\s*var\(--app-resize-divider\)\s+0\s+var\(--agent-workspace-divider-stop\),\s*transparent\s+var\(--agent-workspace-divider-stop\)\s*\)/,
    );
    expect(focusCss).toMatch(
      /linear-gradient\(\s*to left,\s*var\(--app-resize-divider\)\s+0\s+var\(--agent-workspace-divider-stop\),\s*transparent\s+var\(--agent-workspace-divider-stop\)\s*\)/,
    );
    expect(focusCss).toContain(".agent-workspace-sidebar-gutter > [data-slot='agent-workspace-sidebar-divider']:focus-visible");
    expect(focusCss).toContain(".agent-workspace-gutter > [data-slot='agent-workspace-divider']:focus-visible");
    expect(globalFocusCss).toContain("[data-slot='agent-workspace-sidebar-divider']:focus-visible");
  });

  it('holds the initial loading skeleton until both bridges finish loading even with persisted projects, then keeps content visible during manual refresh', () => {
    useWorkbenchWorkspaceStore.getState().addProject('/Users/dev/untitled folder');
    const ungroupedSession = makeSummary({
      id: 'agent-workspace-project-general-init',
      title: 'A Simple Greeting',
    });
    const projectSession = makeSummary({
      id: 'agent-workspace-project-folder-init',
      title: 'Initial project task',
      workspaceRoot: '/Users/dev/untitled folder',
    });

    // Before lazy controllers mount (bridges still null), show skeleton instead of flashing a bare persisted folder.
    const { rerender } = render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={null} terminalBridge={null} />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="agent-workspace-sidebar-loading"]')).not.toBeNull();
    const loadingSkeletons = document.querySelectorAll('[data-slot="agent-workspace-sidebar-loading"] [data-slot="skeleton"]');
    expect(loadingSkeletons.length).toBeGreaterThanOrEqual(5);
    for (const skeleton of loadingSkeletons) {
      expect(skeleton.className).toContain('bg-foreground/[0.08]');
    }
    expect(screen.queryByText('untitled folder')).toBeNull();

    // While controllers are mounted but initial session fetch has not settled, keep skeleton visible.
    rerender(
      <TooltipProvider>
        <AgentWorkspaceSidebar
          projectBridge={makeBridge({ loading: false, sessionsLoaded: false })}
          terminalBridge={makeBridge({ loading: true, sessionsLoaded: false })}
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="agent-workspace-sidebar-loading"]')).not.toBeNull();
    expect(screen.queryByText('untitled folder')).toBeNull();

    // Once both bridges settle, render all groups and sessions together.
    rerender(
      <TooltipProvider>
        <AgentWorkspaceSidebar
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
    expect(document.querySelector('[data-slot="agent-workspace-sidebar-loading"]')).toBeNull();
    expect(screen.getByText('A Simple Greeting')).toBeVisible();
    expect(screen.getByText('untitled folder')).toBeVisible();
    expect(screen.getByText('Initial project task')).toBeVisible();

    // Subsequent refreshes must not flash back to the initial loading skeleton.
    rerender(
      <TooltipProvider>
        <AgentWorkspaceSidebar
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
    expect(document.querySelector('[data-slot="agent-workspace-sidebar-loading"]')).toBeNull();
    expect(screen.getByText('A Simple Greeting')).toBeVisible();
    expect(screen.getByText('Initial project task')).toBeVisible();
  });

  it('hydrates both Focus lane sidebar bridges on initial load even while one lane is hidden', async () => {
    useAppStore.setState({ activeSection: 'terminal' });
    useAgentWorkspaceStore.setState({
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
        <AgentWorkspaceAgent
          onProjectBridge={onProjectBridge}
          onTerminalBridge={onTerminalBridge}
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(onProjectBridge).toHaveBeenCalled();
      expect(onTerminalBridge).toHaveBeenCalled();
    }, { timeout: 5_000 });

    const projectLane = document.querySelector('[data-slot="agent-workspace-lane-project"]');
    const terminalLane = document.querySelector('[data-slot="agent-workspace-lane-terminal"]');
    expect(projectLane).toHaveAttribute('hidden');
    expect(projectLane).toHaveAttribute('aria-hidden', 'true');
    expect(projectLane).toHaveAttribute('inert');
    expect(terminalLane).not.toHaveAttribute('hidden');
  });

  it('paginates large project session lists in steps, keeps active sessions surfaced, exposes hidden waiting count, and resets on collapse or show-less', async () => {
    const user = userEvent.setup();
    const sessions = Array.from({ length: 40 }, (_, index) => makeSummary({
      id: `agent-workspace-project-many-${index + 1}`,
      title: `Big Task #${index + 1}`,
      workspaceRoot: '/Users/dev/h86',
      status: index === 30 ? 'waiting' : 'idle',
      updatedAt: new Date(Date.UTC(2026, 11, 21, 10, 0, 0) - index * 60_000).toISOString(),
    }));
    const projectBridge = makeBridge({
      sessions,
      activeSessionId: 'agent-workspace-project-many-25',
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const projectGroup = document.querySelector('[data-project-path="/Users/dev/h86"]') as HTMLElement;
    // Top 5 + active out-of-slice session (#25) are shown; remaining 34 are folded.
    expect(within(projectGroup).getByText('Big Task #1')).toBeVisible();
    expect(within(projectGroup).getByText('Big Task #5')).toBeVisible();
    expect(within(projectGroup).getByText('Big Task #25')).toBeVisible();
    expect(within(projectGroup).queryByText('Big Task #6')).toBeNull();
    // Waiting session (#31) inside the folded tail surfaces its waiting badge on the overflow row.
    const overflowRow = projectGroup.querySelector('[data-slot="agent-workspace-sidebar-group-overflow"]') as HTMLElement;
    expect(overflowRow).toHaveClass('h-7');
    expect(overflowRow.querySelector('[data-slot="agent-workspace-group-waiting-badge"]')).toHaveTextContent('1');

    // First click loads the next batch (+15 => 20 base + active #25 = 21 shown, 19 remaining) and reveals Show less.
    await user.click(within(projectGroup).getByRole('button', { name: t('agentWorkspace.sidebar.showMoreSessions', { count: 34 }) }));
    expect(within(projectGroup).getByText('Big Task #20')).toBeVisible();
    expect(within(projectGroup).queryByText('Big Task #21')).toBeNull();
    expect(within(projectGroup).getByRole('button', { name: t('agentWorkspace.sidebar.showMoreSessions', { count: 19 }) })).toBeVisible();
    expect(within(projectGroup).getByRole('button', { name: t('agentWorkspace.sidebar.showLessSessions') })).toBeVisible();

    // Clicking Show less folds cleanly back to the initial 5 (+ active #25).
    await user.click(within(projectGroup).getByRole('button', { name: t('agentWorkspace.sidebar.showLessSessions') }));
    expect(within(projectGroup).queryByText('Big Task #20')).toBeNull();
    expect(within(projectGroup).getByRole('button', { name: t('agentWorkspace.sidebar.showMoreSessions', { count: 34 }) })).toBeVisible();

    // Expanding once, then collapsing and re-expanding the folder resets the pagination back to 5.
    await user.click(within(projectGroup).getByRole('button', { name: t('agentWorkspace.sidebar.showMoreSessions', { count: 34 }) }));
    expect(within(projectGroup).getByText('Big Task #20')).toBeVisible();
    await user.click(within(projectGroup).getByRole('button', { name: 'h86' }));
    expect(within(projectGroup).queryByText('Big Task #1')).toBeNull();
    await user.click(within(projectGroup).getByRole('button', { name: 'h86' }));
    expect(within(projectGroup).getByText('Big Task #5')).toBeVisible();
    expect(within(projectGroup).queryByText('Big Task #20')).toBeNull();

    // Recent flat view also paginates > 30 sessions cleanly.
    await user.click(document.querySelector('[data-slot="agent-workspace-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('agentWorkspace.sidebar.viewMode.recent') }));
    const recentList = document.querySelector('[data-slot="agent-workspace-sidebar-recent-list"]') as HTMLElement;
    expect(within(recentList).getByText('Big Task #30')).toBeVisible();
    expect(within(recentList).queryByText('Big Task #31')).toBeNull();
    await user.click(within(recentList).getByRole('button', { name: t('agentWorkspace.sidebar.showMoreSessions', { count: 10 }) }));
    expect(within(recentList).getByText('Big Task #40')).toBeVisible();
    await user.click(within(recentList).getByRole('button', { name: t('agentWorkspace.sidebar.showLessSessions') }));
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
      useAgentWorkspaceStore.setState({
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
          <AgentWorkspaceSidebar
            projectBridge={makeBridge()}
            terminalBridge={makeBridge({
              sessions: [localOffline, remoteSavedOffline, remoteUnknownOffline],
              activeSessionId: localOffline.id,
            })}
          />
        </TooltipProvider>,
      );

      const reopenLocalBtn = screen.getByRole('button', { name: t('agentWorkspace.sidebar.reopenLocalTerminal') });
      expect(reopenLocalBtn).not.toHaveAttribute('title');
      expect(reopenLocalBtn.parentElement).toHaveClass('agent-workspace-sidebar-folder-actions', 'gap-0.5');
      const localOfflineGroup = reopenLocalBtn.closest('[data-slot="agent-workspace-terminal-group"]') as HTMLElement;
      expect(within(localOfflineGroup).getByText(t('agentWorkspace.sidebar.offline'))).toHaveClass('mr-0.5');
      await user.click(reopenLocalBtn);
      expect(openLocal).toHaveBeenCalledTimes(1);
      await waitFor(() => {
        expect(useAgentWorkspaceStore.getState().targetSessionId).toBe('term-sidebar-local');
      });

      const reconnectRemoteBtn = screen.getByRole('button', {
        name: t('agentWorkspace.sidebar.reconnectTerminal', { name: 'prod-1' }),
      });
      await user.click(reconnectRemoteBtn);
      expect(connect).toHaveBeenCalledWith(savedProfile, expect.objectContaining({
        onAttemptStarted: expect.any(Function),
      }));

      const connectUnknownBtn = screen.getByRole('button', { name: t('agentWorkspace.sidebar.connectTerminal') });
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
        makeSummary({ id: 'agent-workspace-general-1', title: 'General task' }),
        makeSummary({ id: 'focus-proj-1', title: 'Repo task', workspaceRoot: '/Users/dev/ShellSpan' }),
      ],
    });
    const terminalBridge = makeBridge();

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    const aside = document.querySelector('[data-slot="agent-workspace-sidebar"]') as HTMLElement;
    expect(aside).toHaveAttribute('aria-label', t('agentWorkspace.sidebar.title'));

    const header = aside.querySelector('header') as HTMLElement;
    expect(header).toHaveClass('h-10');
    expect(within(header).queryByText(t('agentWorkspace.sidebar.title'))).toBeNull();
    const searchGroup = header.querySelector('.agent-workspace-sidebar-search') as HTMLElement;
    expect(searchGroup).not.toBeNull();
    expect(searchGroup).toHaveClass('h-7', 'min-w-0', 'flex-1');
    expect(header.querySelector('[data-slot="agent-workspace-new-general-session"]')).toBeNull();
    expect(header.querySelector('[data-slot="agent-workspace-sidebar-filter"]')).toHaveClass('size-7', 'text-muted-foreground', 'hover:text-foreground');
    expect(header.querySelector('[data-slot="agent-workspace-add-project"]')).toBeNull();

    const projectsSection = document.querySelector('[data-slot="agent-workspace-projects-section"]') as HTMLElement;
    expect(projectsSection).not.toBeNull();
    const projectsHeading = within(projectsSection).getByText(t('agentWorkspace.sidebar.projectsTitle'));
    const addProjectBtn = projectsSection.querySelector('[data-slot="agent-workspace-add-project"]') as HTMLElement;
    expect(addProjectBtn).not.toBeNull();
    expect(addProjectBtn).toHaveAttribute('aria-label', t('agentWorkspace.sidebar.addProject'));
    expect(projectsHeading.parentElement).toHaveClass('flex', 'h-7', 'items-center', 'justify-between', 'pr-1', 'pl-1.5');
    expect(projectsHeading.parentElement).toContainElement(addProjectBtn);
    expect(addProjectBtn.querySelector('svg')).toHaveClass('size-3.5');

    const generalGroup = projectsSection.querySelector('[data-slot="agent-workspace-general-group"]') as HTMLElement;
    const projectGroup = projectsSection.querySelector('[data-slot="agent-workspace-project-group"]') as HTMLElement;
    expect(generalGroup).not.toBeNull();
    expect(projectGroup).not.toBeNull();
    expect(
      projectsHeading.compareDocumentPosition(generalGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      generalGroup.compareDocumentPosition(projectGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const terminalsSection = document.querySelector('[data-slot="agent-workspace-terminals-section"]') as HTMLElement;
    expect(terminalsSection).toHaveClass('border-t');
    const terminalsHeading = within(terminalsSection).getByText(t('agentWorkspace.sidebar.terminalsTitle'));
    expect(terminalsHeading.parentElement).toHaveClass('flex', 'h-7', 'items-center', 'justify-between', 'pr-1', 'pl-1.5');
    const connectTerminalBtn = within(terminalsSection).getByRole('button', { name: t('agentWorkspace.connect') });
    expect(connectTerminalBtn.querySelector('svg')).toHaveClass('size-3.5');

    // When search only matches a terminal, Projects section hides and Terminals drops its top divider.
    const search = screen.getByRole('searchbox', { name: t('agentWorkspace.sidebar.searchPlaceholder') });
    await user.type(search, 'prod-term');
    expect(document.querySelector('[data-slot="agent-workspace-projects-section"]')).toBeNull();
    expect(document.querySelector('[data-slot="agent-workspace-terminals-section"]')).not.toHaveClass('border-t');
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
        <AgentWorkspaceSidebar
          projectBridge={projectBridge}
          terminalBridge={terminalBridge}
          onPickFolder={onPickFolder}
        />
      </TooltipProvider>,
    );

    const projectsSection = document.querySelector('[data-slot="agent-workspace-projects-section"]') as HTMLElement;
    expect(projectsSection).not.toBeNull();
    expect(projectsSection.querySelector('[data-slot="agent-workspace-projects-empty-action"]')).toBeNull();
    expect(within(projectsSection).queryByText(t('agentWorkspace.sidebar.addProject'))).toBeNull();

    const addProjectBtn = projectsSection.querySelector('[data-slot="agent-workspace-add-project"]') as HTMLButtonElement;
    expect(addProjectBtn).not.toBeNull();
    await user.click(addProjectBtn);
    const localProjectItem = await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.addLocalProject') });
    expect(localProjectItem.closest('[data-slot="dropdown-menu-content"]')).toHaveAttribute('data-align', 'start');
    await user.click(localProjectItem);
    await waitFor(() => expect(onPickFolder).toHaveBeenCalledTimes(1));
    expect(screen.getByText('clean-repo')).toBeVisible();
  });

  it('shows an actionable empty projects hint only when both projects and general sessions are absent', async () => {
    const user = userEvent.setup();
    const onPickFolder = vi.fn(async () => '/Users/dev/new-repo');

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar
          projectBridge={makeBridge()}
          terminalBridge={makeBridge()}
          onPickFolder={onPickFolder}
        />
      </TooltipProvider>,
    );

    const projectsSection = document.querySelector('[data-slot="agent-workspace-projects-section"]') as HTMLElement;
    expect(projectsSection).not.toBeNull();
    const emptyProjectAction = projectsSection.querySelector<HTMLButtonElement>('[data-slot="agent-workspace-projects-empty-action"]');
    expect(emptyProjectAction).not.toBeNull();
    expect(emptyProjectAction).toHaveTextContent(t('agentWorkspace.sidebar.noProjects'));
    expect(emptyProjectAction).toHaveClass('h-7', 'gap-1');
    expect(emptyProjectAction).toBeEnabled();

    await user.click(emptyProjectAction!);
    await waitFor(() => expect(onPickFolder).toHaveBeenCalledTimes(1));
    expect(screen.getByText('new-repo')).toBeVisible();
    expect(projectsSection.querySelector('[data-slot="agent-workspace-projects-empty-action"]')).toBeNull();

    // Pinning the only project moves it to Pinned without showing a false "No local projects" hint.
    act(() => {
      useWorkbenchWorkspaceStore.getState().togglePinProject('/Users/dev/new-repo');
    });
    expect(projectsSection.querySelector('[data-slot="agent-workspace-projects-empty-action"]')).toBeNull();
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
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const statusDot = document.querySelector('.ai-session-row-status[data-state="running"]') as HTMLElement;
    expect(statusDot).not.toBeNull();
    expect(statusDot).toHaveClass('size-1.5', 'shrink-0');
    expect(statusDot.parentElement).toHaveClass('size-3.5', 'items-center', 'justify-center');
    expect(statusDot.closest('button')).toHaveClass('gap-0');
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
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const folderRows = document.querySelectorAll('.agent-workspace-sidebar-folder-row');
    expect(folderRows.length).toBeGreaterThanOrEqual(3);
    for (const row of folderRows) {
      expect(row).toHaveClass('hover:bg-accent');
      expect(row).not.toHaveClass('bg-app-tab-active');
      expect(row).not.toHaveClass('bg-app-tab-active/60');
      expect(row).not.toHaveClass('text-app-tab-accent');
      expect(row).not.toHaveClass('focus-within:bg-accent');
    }

    // Child session row still preserves active selected styling.
    const activeSessionRow = document.querySelector('[data-slot="agent-workspace-sidebar-session-row"][data-selected="true"]');
    expect(activeSessionRow).toHaveClass('bg-app-tab-active', 'text-app-tab-accent');
  });

  it('renders text-only grouped overflow menus with extended actions and pinned section support', async () => {
    const user = userEvent.setup();
    useWorkbenchWorkspaceStore.setState({
      projects: [{
        key: 'local:/Users/dev/infra-ops',
        location: { kind: 'local', path: '/Users/dev/infra-ops' },
        path: '/Users/dev/infra-ops',
        pinned: false,
        collapsed: false,
        addedAt: 100,
      }],
      selectedRoot: '/Users/dev/infra-ops',
      selectedProjectKey: 'local:/Users/dev/infra-ops',
    });
    const session = makeSummary({
      id: 'agent-workspace-project-menu-check',
      title: 'Check menu items',
      workspaceRoot: '/Users/dev/infra-ops',
    });
    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={makeBridge({ sessions: [session] })} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const sessionRow = document.querySelector('[data-slot="agent-workspace-sidebar-session-row"]') as HTMLElement;
    expect(sessionRow.querySelector('[data-slot="agent-workspace-session-quick-archive"]')).toBeNull();
    expect(document.querySelector('[data-slot="agent-workspace-pinned-section"]')).toBeNull();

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
    expect(within(sessionMenu).getByRole('menuitem', { name: t('agentWorkspace.sidebar.copyTitle') })).toBeVisible();
    expect(within(sessionMenu).getByRole('menuitem', { name: t('agentWorkspace.sidebar.copySessionId') })).toBeVisible();

    // Pin the conversation directly from the session menu -> surfaces dedicated Pinned section
    // with single-line h-7 height and a chat icon (no pin icon) in the leading slot.
    await user.click(within(sessionMenu).getByRole('menuitem', { name: t('agentWorkspace.sidebar.pinSession') }));
    const pinnedSection = document.querySelector('[data-slot="agent-workspace-pinned-section"]') as HTMLElement;
    expect(pinnedSection).not.toBeNull();
    expect(within(pinnedSection).getByText('Check menu items')).toBeVisible();
    const pinnedRow = pinnedSection.querySelector('[data-slot="agent-workspace-sidebar-session-row"]') as HTMLElement;
    expect(pinnedRow.querySelector('[data-slot="agent-workspace-session-pin-indicator"]')).toBeNull();
    const sessionIcon = pinnedRow.querySelector('[data-slot="agent-workspace-session-icon"]') as HTMLElement;
    expect(sessionIcon).not.toBeNull();
    expect(sessionIcon).toHaveClass('size-3');
    expect(sessionIcon.parentElement).toHaveClass('size-3.5', 'items-center', 'justify-center');
    const pinnedRowButton = pinnedRow.querySelector('button') as HTMLButtonElement;
    expect(pinnedRowButton).toHaveClass('h-7');
    expect(pinnedRowButton.firstElementChild).toBe(sessionIcon.parentElement);

    // Pin the entire project from the project overflow menu and verify text-only menu items.
    await user.click(screen.getByRole('button', { name: t('agentWorkspace.sidebar.projectActions', { name: 'infra-ops' }) }));
    for (const item of await screen.findAllByRole('menuitem')) {
      expect(item.querySelector('svg')).toBeNull();
    }
    const projectMenu = document.querySelector('[data-slot="dropdown-menu-content"]') as HTMLElement;
    expect(projectMenu).toHaveAttribute('data-align', 'start');
    expect(projectMenu).toHaveClass('rounded-lg');
    expect(projectMenu).not.toHaveClass('rounded-xl');
    expect(projectMenu.querySelector('[data-slot="dropdown-menu-separator"]')).not.toBeNull();
    expect(within(projectMenu).getByRole('menuitem', { name: t('agentWorkspace.sidebar.newSession') })).toBeVisible();
    expect(within(projectMenu).getByRole('menuitem', { name: t('agentWorkspace.sidebar.copyPath') })).toBeVisible();
    await user.click(within(projectMenu).getByRole('menuitem', { name: t('agentWorkspace.sidebar.pinProject') }));
    expect(pinnedSection.querySelector('[data-project-path="/Users/dev/infra-ops"]')).not.toBeNull();
  });

  it('turns the empty terminals placeholder into an actionable connect trigger', async () => {
    const user = userEvent.setup();
    const newTabSpy = vi.fn();
    document.addEventListener('shellspan:new-terminal-tab', newTabSpy);
    try {
      render(
        <TooltipProvider>
          <AgentWorkspaceSidebar projectBridge={makeBridge()} terminalBridge={makeBridge()} />
        </TooltipProvider>,
      );

      const emptyTerminalAction = document.querySelector<HTMLButtonElement>('[data-slot="agent-workspace-terminals-empty-action"]');
      expect(emptyTerminalAction).not.toBeNull();
      expect(emptyTerminalAction).toHaveTextContent(t('agentWorkspace.sidebar.noTerminals'));
      await user.click(emptyTerminalAction!);
      expect(newTabSpy).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('shellspan:new-terminal-tab', newTabSpy);
    }
  });

  it('shows a collapsed active session dot, avoids scrollbar overlap, deduplicates pinned sessions, and scrolls newly selected sessions into view', () => {
    useWorkbenchWorkspaceStore.getState().addProject('/Users/dev/collapsed-active');
    useWorkbenchWorkspaceStore.getState().setProjectCollapsed('/Users/dev/collapsed-active', true);
    useWorkbenchWorkspaceStore.getState().addProject('/Users/dev/pinned-dedup');
    useWorkbenchWorkspaceStore.getState().togglePinSession('sess-pinned-1');

    const collapsedActive = makeSummary({
      id: 'sess-collapsed-active',
      title: 'Hidden active session',
      workspaceRoot: '/Users/dev/collapsed-active',
      status: 'idle',
    });
    const pinnedSession = makeSummary({
      id: 'sess-pinned-1',
      title: 'Pinned conversation',
      workspaceRoot: '/Users/dev/pinned-dedup',
      status: 'idle',
    });
    const unpinnedSession = makeSummary({
      id: 'sess-unpinned-2',
      title: 'Regular conversation',
      workspaceRoot: '/Users/dev/pinned-dedup',
      status: 'idle',
    });

    const scrollSpy = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollSpy;
    try {
      const { rerender } = render(
        <TooltipProvider>
          <AgentWorkspaceSidebar
            projectBridge={makeBridge({
              sessions: [collapsedActive, pinnedSession, unpinnedSession],
              activeSessionId: collapsedActive.id,
            })}
            terminalBridge={makeBridge()}
          />
        </TooltipProvider>,
      );

      // Collapsed group with active idle session surfaces an active indicator dot.
      const collapsedGroup = document.querySelector('[data-project-path="/Users/dev/collapsed-active"]') as HTMLElement;
      expect(collapsedGroup).toHaveAttribute('data-has-active-session', 'true');
      expect(collapsedGroup.querySelector('[data-slot="agent-workspace-group-active-dot"]')).not.toBeNull();

      // ScrollAreaContent reserves right padding when vertical overflow is present.
      const scrollContent = document.querySelector('[data-slot="scroll-area-content"]');
      expect(scrollContent).toHaveClass('group-data-[has-overflow-y]/scroll-area:pr-4');

      // Pinned session appears only once (in Pinned section, not duplicated inside its project group).
      const pinnedSection = document.querySelector('[data-slot="agent-workspace-pinned-section"]') as HTMLElement;
      const dedupGroup = document.querySelector('[data-project-path="/Users/dev/pinned-dedup"]') as HTMLElement;
      expect(within(pinnedSection).getByText('Pinned conversation')).toBeVisible();
      expect(within(dedupGroup).queryByText('Pinned conversation')).toBeNull();
      expect(within(dedupGroup).getByText('Regular conversation')).toBeVisible();

      // Selecting the pinned session highlights only one row and scrolls it into view.
      scrollSpy.mockClear();
      rerender(
        <TooltipProvider>
          <AgentWorkspaceSidebar
            projectBridge={makeBridge({
              sessions: [collapsedActive, pinnedSession, unpinnedSession],
              activeSessionId: pinnedSession.id,
            })}
            terminalBridge={makeBridge()}
          />
        </TooltipProvider>,
      );
      const selectedRows = document.querySelectorAll('[data-slot="agent-workspace-sidebar-session-row"][data-selected="true"]');
      expect(selectedRows).toHaveLength(1);
      expect(selectedRows[0].querySelector('span.truncate')).toHaveClass('font-normal');
      expect(selectedRows[0].querySelector('span.truncate')).not.toHaveClass('font-medium');
      expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' });
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('supports context menus on projects and sessions, terminal overflow actions, offline hiding, and persisted group collapse state', async () => {
    const user = userEvent.setup();
    useWorkbenchWorkspaceStore.getState().addProject('/Users/dev/ctx-repo');
    useTerminalStore.setState({
      sessions: [
        {
          sessionId: 'term-live-1',
          title: 'prod-box',
          host: '10.0.0.88',
          port: 22,
          username: 'deploy',
          status: 'connected',
        } as never,
      ],
      activeSessionId: null,
    });
    useAgentWorkspaceStore.setState({ enabled: true, activeLane: 'project', terminalOpen: false });

    const projectSession = makeSummary({
      id: 'ctx-sess-1',
      title: 'Context session',
      workspaceRoot: '/Users/dev/ctx-repo',
    });
    const generalSession = makeSummary({
      id: 'ctx-general-1',
      title: 'General item',
      workspaceRoot: undefined,
    });
    const offlineTerminalSession = makeSummary({
      id: 'ctx-offline-1',
      title: 'Old bastion session',
      scopeKey: 'terminal-login:["ops","10.0.0.99",22]',
      targetLabel: 'bastion-old',
    });
    const projectBridge = makeBridge({ sessions: [projectSession, generalSession] });
    const terminalBridge = makeBridge({ sessions: [offlineTerminalSession] });

    const { unmount } = render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    // Right-click a session row to open context menu and pin it.
    const sessionRow = screen.getByText('Context session').closest('[data-slot="agent-workspace-sidebar-session-row"]') as HTMLElement;
    fireEvent.contextMenu(sessionRow);
    await user.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.pinSession') }));
    expect(useWorkbenchWorkspaceStore.getState().pinnedSessionIds).toContain('ctx-sess-1');

    // Live terminal overflow menu opens the terminal in the right pane without changing active lane.
    const liveTerminalActions = screen.getByRole('button', {
      name: t('agentWorkspace.sidebar.terminalActions', { name: 'prod-box' }),
    });
    await user.click(liveTerminalActions);
    await user.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.openTerminalInPane') }));
    expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(true);
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');
    expect(useTerminalStore.getState().activeSessionId).toBe('term-live-1');

    // Offline terminal overflow menu hides the offline terminal group from default view,
    // while search can still surface it.
    const offlineActions = screen.getByRole('button', {
      name: t('agentWorkspace.sidebar.terminalActions', { name: 'bastion-old' }),
    });
    await user.click(offlineActions);
    await user.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.hideOfflineTerminal') }));
    expect(document.querySelector('[data-terminal-offline="true"]')).toBeNull();

    const searchInput = screen.getByPlaceholderText(t('agentWorkspace.sidebar.searchPlaceholder'));
    await user.type(searchInput, 'bastion-old');
    expect(document.querySelector('[data-terminal-offline="true"]')).not.toBeNull();
    await user.clear(searchInput);

    // Persisted collapse state for General and Terminal groups survives unmount/remount.
    await user.click(screen.getByRole('button', { name: t('agentWorkspace.sidebar.general') }));
    await user.click(screen.getByRole('button', { name: 'prod-box' }));
    expect(useWorkbenchWorkspaceStore.getState().generalCollapsed).toBe(true);
    expect(useWorkbenchWorkspaceStore.getState().collapsedTerminalKeys).toContain('live:term-live-1');

    unmount();
    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );
    expect(screen.getByRole('button', { name: t('agentWorkspace.sidebar.general') })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: 'prod-box' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps pinned sessions single-line without a pin icon, hides empty ungrouped folders, supports terminal drag ordering, and disables hover action transitions', () => {
    useWorkbenchWorkspaceStore.getState().togglePinSession('pinned-general-1');
    useTerminalStore.setState({
      sessions: [
        {
          sessionId: 'term-a',
          title: 'alpha-box',
          host: '10.0.0.11',
          port: 22,
          username: 'ops',
          status: 'connected',
        } as never,
        {
          sessionId: 'term-b',
          title: 'beta-box',
          host: '10.0.0.12',
          port: 22,
          username: 'ops',
          status: 'connected',
        } as never,
      ],
      activeSessionId: null,
    });

    const generalOnly = makeSummary({
      id: 'pinned-general-1',
      title: 'Pinned general thread',
      workspaceRoot: undefined,
      status: 'idle',
    });
    const offlineTerminalSession = makeSummary({
      id: 'term-offline-1',
      title: 'Offline thread',
      scopeKey: 'terminal-login:["ops","10.0.0.13",22]',
      targetLabel: 'gamma-box',
    });

    const { rerender } = render(
      <TooltipProvider>
        <AgentWorkspaceSidebar
          projectBridge={makeBridge({ sessions: [generalOnly] })}
          terminalBridge={makeBridge({ sessions: [offlineTerminalSession] })}
        />
      </TooltipProvider>,
    );

    // Pinned general session renders single-line h-7 with chat icon and no pin icon,
    // and does not leave an empty Ungrouped folder under Projects.
    const pinnedSection = document.querySelector('[data-slot="agent-workspace-pinned-section"]') as HTMLElement;
    const pinnedRow = pinnedSection.querySelector('[data-slot="agent-workspace-sidebar-session-row"]') as HTMLElement;
    expect(pinnedRow.querySelector('[data-slot="agent-workspace-session-pin-indicator"]')).toBeNull();
    expect(pinnedRow.querySelector('[data-slot="agent-workspace-session-icon"]')).not.toBeNull();
    expect(pinnedRow.querySelector('button')).toHaveClass('h-7');
    expect(document.querySelector('[data-slot="agent-workspace-general-group"]')).toBeNull();

    // Terminal groups expose draggable attributes when multiple terminals exist and respect persisted order.
    const getTerminalScopes = () => Array.from(
      document.querySelectorAll<HTMLElement>('[data-slot="agent-workspace-terminal-group"]'),
    ).map((node) => node.dataset.terminalScope);
    const initialGroups = document.querySelectorAll<HTMLElement>('[data-slot="agent-workspace-terminal-group"]');
    expect(initialGroups).toHaveLength(3);
    for (const node of initialGroups) {
      expect(node).toHaveAttribute('data-draggable', 'true');
    }
    expect(getTerminalScopes()).toEqual([
      'terminal-login:["ops","10.0.0.11",22]',
      'terminal-login:["ops","10.0.0.12",22]',
      'terminal-login:["ops","10.0.0.13",22]',
    ]);

    act(() => {
      useWorkbenchWorkspaceStore.getState().reorderTerminals([
        'terminal-login:["ops","10.0.0.13",22]',
        'terminal-login:["ops","10.0.0.11",22]',
        'terminal-login:["ops","10.0.0.12",22]',
      ]);
    });
    rerender(
      <TooltipProvider>
        <AgentWorkspaceSidebar
          projectBridge={makeBridge({ sessions: [generalOnly] })}
          terminalBridge={makeBridge({ sessions: [offlineTerminalSession] })}
        />
      </TooltipProvider>,
    );
    expect(getTerminalScopes()).toEqual([
      'terminal-login:["ops","10.0.0.13",22]',
      'terminal-login:["ops","10.0.0.11",22]',
      'terminal-login:["ops","10.0.0.12",22]',
    ]);

    // Hover-revealed action containers must not declare CSS transitions, and
    // group rows swap their single leading icon with the chevron on hover/focus-visible.
    const cssText = readFileSync('src/components/agent-workspace/agent-workspace.css', 'utf8');
    const folderActionsBlock = cssText.match(/\.agent-workspace-sidebar-folder-actions\s*\{[^}]*\}/)?.[0] ?? '';
    const sessionActionsBlock = cssText.match(/\.agent-workspace-sidebar-session-actions\s*\{[^}]*\}/)?.[0] ?? '';
    expect(folderActionsBlock).not.toBe('');
    expect(sessionActionsBlock).not.toBe('');
    expect(folderActionsBlock).not.toContain('transition');
    expect(sessionActionsBlock).not.toContain('transition');
    expect(folderActionsBlock).toContain('position: absolute');
    expect(sessionActionsBlock).toContain('position: absolute');
    expect(cssText).toContain('mask-image: linear-gradient(to right, #000 0, #000 calc(100% - 66px)');
    expect(cssText).toContain('mask-image: linear-gradient(to right, #000 0, #000 calc(100% - 44px)');
    expect(cssText).toContain('.agent-workspace-sidebar-folder-actions [data-popup-open]');
    expect(cssText).toContain('.agent-workspace-sidebar-session-actions [data-popup-open]');
    const firstTerminalGroup = document.querySelector<HTMLElement>('[data-slot="agent-workspace-terminal-group"]');
    const leadingSlot = firstTerminalGroup?.querySelector('[data-slot="agent-workspace-group-leading-icon"]');
    expect(leadingSlot).not.toBeNull();
    expect(leadingSlot?.querySelector('[data-slot="agent-workspace-group-chevron"]')).toBeNull();
  });

  it('shows a right-side hover preview bubble on session nodes only, not on parent group nodes', async () => {
    const user = userEvent.setup();
    useWorkbenchWorkspaceStore.getState().addProject('/Users/dev/ShellSpan');
    const session = makeSummary({
      id: 'preview-sess-1',
      title: 'Agent workspace sidebar review',
      workspaceRoot: '/Users/dev/ShellSpan',
      updatedAt: '2026-12-23T08:46:00.000Z',
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar
          projectBridge={makeBridge({ sessions: [session] })}
          terminalBridge={makeBridge()}
        />
      </TooltipProvider>,
    );

    const sessionTrigger = screen.getByText('Agent workspace sidebar review').closest('button') as HTMLButtonElement;
    await user.hover(sessionTrigger);
    await waitFor(() => {
      const preview = document.querySelector('[data-slot="agent-workspace-node-preview"]');
      expect(preview).not.toBeNull();
      expect(preview).toHaveTextContent('Agent workspace sidebar review');
      expect(preview).toHaveTextContent('ShellSpan');
      expect(preview).toHaveTextContent(/Updated|更新于/);
    });
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();

    // Scrolling the actual ScrollArea viewport closes the hover preview bubble.
    const viewport = document.querySelector<HTMLElement>('[data-slot="agent-workspace-sidebar"] [data-slot="scroll-area-viewport"]')!;
    fireEvent.scroll(viewport);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="agent-workspace-node-preview"]')).toBeNull();
    });

    // Hovering parent group rows does not open a preview bubble.
    const projectTrigger = document.querySelector('[data-project-path="/Users/dev/ShellSpan"] button') as HTMLButtonElement;
    await user.hover(projectTrigger);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(document.querySelector('[data-slot="agent-workspace-node-preview"]')).toBeNull();
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
  });

  it('allows collapsing groups while status filter is active without mutating persisted collapse state, and guards search Escape during IME composition', async () => {
    const user = userEvent.setup();
    useWorkbenchWorkspaceStore.getState().addProject('/Users/dev/Alpha');
    const archivedSession = makeSummary({
      id: 'archived-sess-1',
      title: 'Archived deployment',
      workspaceRoot: '/Users/dev/Alpha',
      archived: true,
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar
          projectBridge={makeBridge({ sessions: [archivedSession] })}
          terminalBridge={makeBridge()}
        />
      </TooltipProvider>,
    );

    // Switch filter to Archived.
    await user.click(document.querySelector('[data-slot="agent-workspace-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('ai.workspace.sessions.filter.archived') }));
    expect(screen.getByText('Archived deployment')).toBeVisible();

    // Clicking the project folder row collapses it even while status filter is active, without mutating store.
    const projectButton = document.querySelector('[data-project-path="/Users/dev/Alpha"] button') as HTMLButtonElement;
    await user.click(projectButton);
    expect(screen.queryByText('Archived deployment')).toBeNull();
    expect(useWorkbenchWorkspaceStore.getState().projects.find((p) => p.path === '/Users/dev/Alpha')?.collapsed).toBe(false);

    // Clicking again expands it.
    await user.click(projectButton);
    expect(screen.getByText('Archived deployment')).toBeVisible();

    // Escape during IME composition must not clear search input.
    const searchInput = screen.getByRole('searchbox', { name: t('agentWorkspace.sidebar.searchPlaceholder') }) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: '部署' } });
    fireEvent.keyDown(searchInput, { key: 'Escape', keyCode: 229 });
    expect(searchInput.value).toBe('部署');
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(searchInput.value).toBe('');
  });

  it('drags sidebar and split dividers via rAF DOM updates without re-rendering AgentWorkspaceLayout children', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      terminalOpen: true,
      sidebarOpen: true,
      sidebarWidth: 256,
      split: 0.6,
    });

    let childRenderCount = 0;
    function RenderCounterChild() {
      childRenderCount += 1;
      return <div data-testid="terminal-child" />;
    }

    const queuedFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextFrameId++;
      queuedFrames.set(id, callback);
      return id;
    });
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      queuedFrames.delete(id);
    });
    const flushFrames = () => {
      const callbacks = [...queuedFrames.values()];
      queuedFrames.clear();
      for (const callback of callbacks) callback(16);
    };

    try {
      render(
        <TooltipProvider>
          <AgentWorkspaceLayout>
            <RenderCounterChild />
          </AgentWorkspaceLayout>
        </TooltipProvider>,
      );

      const layout = document.querySelector<HTMLElement>('.agent-workspace-layout')!;
      const sidebarPane = document.querySelector<HTMLElement>('[data-slot="agent-workspace-sidebar-pane"]')!;
      const frame = document.querySelector<HTMLElement>('[data-slot="agent-workspace-layout"]')!;
      const agentPane = document.querySelector<HTMLElement>('[data-slot="agent-workspace-agent"]')!;
      const terminalPane = document.querySelector<HTMLElement>('[data-slot="agent-workspace-terminal"]')!;
      const sidebarDivider = document.querySelector<HTMLElement>('[data-slot="agent-workspace-sidebar-divider"]')!;
      const splitDivider = document.querySelector<HTMLElement>('[data-slot="agent-workspace-divider"]')!;

      // Attach a wide ai-workspace container inside the agent pane to verify dragging never tears down
      // its `@container/ai-workspace` context (which would break `@min-*` header gaps and badges mid-drag).
      const workspaceRootProbe = document.createElement('div');
      workspaceRootProbe.setAttribute('data-slot', 'ai-workspace-root');
      Object.defineProperty(workspaceRootProbe, 'clientWidth', { configurable: true, value: 640 });
      agentPane.appendChild(workspaceRootProbe);

      // Width variables live on the leaf panes (never on root ancestors) so updates do not trigger subtree style recalc.
      expect(sidebarPane.style.getPropertyValue('--agent-workspace-sidebar-width')).toBe('256px');
      expect(terminalPane.style.getPropertyValue('--agent-workspace-split')).toBe('0.6');
      expect(layout.style.getPropertyValue('--agent-workspace-sidebar-width')).toBe('');
      expect(frame.style.getPropertyValue('--agent-workspace-split')).toBe('');

      const layoutRectSpy = vi.spyOn(layout, 'getBoundingClientRect').mockReturnValue({
        width: 1200,
        height: 800,
        top: 0,
        left: 0,
        right: 1200,
        bottom: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      const frameRectSpy = vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
        width: 1000,
        height: 800,
        top: 0,
        left: 200,
        right: 1200,
        bottom: 800,
        x: 200,
        y: 0,
        toJSON: () => ({}),
      });

      const attachCaptureMock = (node: HTMLElement) => {
        let captured: number | null = null;
        Object.defineProperty(node, 'setPointerCapture', {
          configurable: true,
          value: (id: number) => { captured = id; },
        });
        Object.defineProperty(node, 'hasPointerCapture', {
          configurable: true,
          value: (id: number) => captured === id,
        });
        Object.defineProperty(node, 'releasePointerCapture', {
          configurable: true,
          value: () => { captured = null; },
        });
      };
      attachCaptureMock(sidebarDivider);
      attachCaptureMock(splitDivider);

      const rendersBeforeDrag = childRenderCount;
      const releaseDefer = vi.fn();
      const deferPtyResizeSpy = vi.spyOn(terminalRegistry, 'deferPtyResize').mockReturnValue(releaseDefer);

      try {
        // Drag left sidebar divider with multiple pointermove events in the same frame.
        fireEvent.pointerDown(sidebarDivider, { button: 0, pointerId: 1, clientX: 256 });
        expect(deferPtyResizeSpy).toHaveBeenCalledTimes(1);
        expect(releaseDefer).not.toHaveBeenCalled();
        expect(layout).toHaveAttribute('data-sidebar-resizing', 'row');
        expect(workspaceRootProbe).not.toHaveAttribute('data-drag-freeze-container');
        fireEvent.pointerMove(sidebarDivider, { pointerId: 1, clientX: 280 });
        fireEvent.pointerMove(sidebarDivider, { pointerId: 1, clientX: 310 });
        fireEvent.pointerMove(sidebarDivider, { pointerId: 1, clientX: 340 });
        // Coalesced into a single animation frame, zero store commits or child re-renders yet.
        expect(queuedFrames.size).toBe(1);
        expect(layoutRectSpy).toHaveBeenCalledTimes(1);
        expect(useAgentWorkspaceStore.getState().sidebarWidth).toBe(256);

        flushFrames();
        expect(sidebarPane.style.width).toBe('340px');
        expect(layout.style.getPropertyValue('--agent-workspace-sidebar-width')).toBe('');
        expect(sidebarDivider).toHaveAttribute('aria-valuenow', '340');
        expect(useAgentWorkspaceStore.getState().sidebarWidth).toBe(256);
        expect(childRenderCount).toBe(rendersBeforeDrag);

        fireEvent.pointerUp(sidebarDivider, { pointerId: 1, clientX: 340 });
        expect(releaseDefer).toHaveBeenCalledTimes(1);
        expect(layout).not.toHaveAttribute('data-sidebar-resizing');
        expect(sidebarPane.style.width).toBe('');
        expect(sidebarPane.style.getPropertyValue('--agent-workspace-sidebar-width')).toBe('340px');
        expect(useAgentWorkspaceStore.getState().sidebarWidth).toBe(340);
        expect(childRenderCount).toBe(rendersBeforeDrag);

        // Drag right split divider with multiple pointermove events in the same frame.
        frameRectSpy.mockClear();
        fireEvent.pointerDown(splitDivider, { button: 0, pointerId: 2, clientX: 800 });
        expect(deferPtyResizeSpy).toHaveBeenCalledTimes(2);
        expect(frame).toHaveAttribute('data-resizing', 'true');
        expect(workspaceRootProbe).not.toHaveAttribute('data-drag-freeze-container');
        fireEvent.pointerMove(splitDivider, { pointerId: 2, clientX: 720 });
        fireEvent.pointerMove(splitDivider, { pointerId: 2, clientX: 650 });
        expect(queuedFrames.size).toBe(1);
        expect(frameRectSpy).toHaveBeenCalledTimes(1);
        expect(useAgentWorkspaceStore.getState().split).toBe(0.6);

        flushFrames();
        expect(terminalPane.style.width).toBe('549px');
        expect(frame.style.getPropertyValue('--agent-workspace-split')).toBe('');
        expect(splitDivider).toHaveAttribute('aria-valuenow', '45');
        expect(useAgentWorkspaceStore.getState().split).toBe(0.6);
        expect(childRenderCount).toBe(rendersBeforeDrag);

        fireEvent.pointerUp(splitDivider, { pointerId: 2, clientX: 650 });
        expect(releaseDefer).toHaveBeenCalledTimes(2);
        expect(frame).not.toHaveAttribute('data-resizing');
        expect(terminalPane.style.width).toBe('');
        expect(terminalPane.style.getPropertyValue('--agent-workspace-split')).toBe('0.45');
        expect(useAgentWorkspaceStore.getState().split).toBe(0.45);
        expect(childRenderCount).toBe(rendersBeforeDrag);
      } finally {
        deferPtyResizeSpy.mockRestore();
      }

      // Double-click reset still updates leaf pane variables synchronously without re-rendering layout children.
      fireEvent.doubleClick(sidebarDivider);
      fireEvent.doubleClick(splitDivider);
      expect(sidebarPane.style.getPropertyValue('--agent-workspace-sidebar-width')).toBe('256px');
      expect(terminalPane.style.getPropertyValue('--agent-workspace-split')).toBe('0.6');
      expect(childRenderCount).toBe(rendersBeforeDrag);

      const cssText = readFileSync('src/components/agent-workspace/agent-workspace.css', 'utf8');
      expect(cssText).toContain(".agent-workspace-layout[data-sidebar-resizing] .agent-workspace-sidebar-pane");
      expect(cssText).toContain(".agent-workspace-layout[data-sidebar-resizing='row'] .agent-workspace-frame");
      expect(cssText).not.toContain('data-drag-freeze-container');
      expect(cssText).toContain("@property --agent-workspace-split");
      expect(cssText).toContain('pointer-events: none;');
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it('clicking a live terminal or its active session in the left sidebar reveals its tab in the right pane', async () => {
    const user = userEvent.setup();
    useTerminalStore.setState({
      sessions: [
        {
          sessionId: 'term-ssh-1',
          title: '175.178.66.45',
          host: '175.178.66.45',
          port: 22,
          username: 'root',
          status: 'connected',
        } as never,
        {
          sessionId: 'term-local-zsh',
          title: 'zsh',
          host: 'local',
          port: 0,
          username: 'user',
          status: 'connected',
        } as never,
      ],
      activeSessionId: 'term-ssh-1',
    });
    const zshSession = makeSummary({
      id: 'term-sess-zsh',
      title: 'Inspect local repo',
      scopeKey: 'terminal-login:local',
      targetId: 'terminal-term-local-zsh',
      targetLabel: 'zsh',
    });
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'changes',
      rightPaneTabRevealNonce: 0,
      targetSessionId: null,
    });

    const projectBridge = makeBridge({ sessions: [] });
    const terminalBridge = makeBridge({
      sessions: [zshSession],
      activeSessionId: 'term-sess-zsh',
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    // Clicking zsh in the left sidebar switches the right pane to the zsh tab and bumps reveal nonce
    // without switching away from the active project lane.
    await user.click(screen.getByRole('button', { name: 'zsh' }));
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
    expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(true);
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');
    expect(useTerminalStore.getState().activeSessionId).toBe('term-local-zsh');
    const nonceAfterFirstClick = useAgentWorkspaceStore.getState().rightPaneTabRevealNonce;
    expect(nonceAfterFirstClick).toBeGreaterThan(0);

    // Clicking zsh again while it is already active still bumps reveal nonce to bring a scrolled tab back into view.
    await user.click(screen.getByRole('button', { name: 'zsh' }));
    expect(useAgentWorkspaceStore.getState().rightPaneTabRevealNonce).toBeGreaterThan(nonceAfterFirstClick);

    // Clicking an already-active terminal session row also reveals its live terminal tab in the right pane.
    useAgentWorkspaceStore.setState({
      activeLane: 'terminal',
      targetSessionId: 'term-local-zsh',
      rightPaneTab: 'changes',
    });
    const nonceBeforeSessionClick = useAgentWorkspaceStore.getState().rightPaneTabRevealNonce;
    await user.click(screen.getByText('Inspect local repo').closest('button')!);
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');
    expect(useTerminalStore.getState().activeSessionId).toBe('term-local-zsh');
    expect(useAgentWorkspaceStore.getState().rightPaneTabRevealNonce).toBeGreaterThan(nonceBeforeSessionClick);
  });

  it('places sidebar top header tooltips consistently below the header bar', async () => {
    const user = userEvent.setup();
    render(
      <TooltipProvider delay={0}>
        <AgentWorkspaceSidebar
          projectBridge={makeBridge({ sessions: [] })}
          terminalBridge={makeBridge({ sessions: [] })}
        />
      </TooltipProvider>,
    );

    const searchInput = screen.getByRole('searchbox', {
      name: t('agentWorkspace.sidebar.searchPlaceholder'),
    });
    await user.type(searchInput, 'alpha');

    const headerButtons: Array<[HTMLElement, string]> = [
      [
        screen.getByRole('button', { name: t('agentWorkspace.sidebar.clearSearch') }),
        t('agentWorkspace.sidebar.clearSearch'),
      ],
      [
        screen.getByRole('button', { name: t('agentWorkspace.sidebar.viewOptions') }),
        t('agentWorkspace.sidebar.viewOptions'),
      ],
    ];

    for (const [button, expectedText] of headerButtons) {
      fireEvent.mouseEnter(button);
      fireEvent.mouseMove(button);
      const tooltip = await screen.findByText(expectedText, {
        selector: '[data-slot="tooltip-content"]',
      });
      expect(tooltip).toHaveAttribute('data-side', 'bottom');
      fireEvent.mouseLeave(button);
      await waitFor(() => {
        expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
      });
    }
  });

  it('renders same-path remote projects separately and flags missing SSH profiles with rebind action', async () => {
    const user = userEvent.setup();
    useProfileStore.setState({
      profiles: [
        {
          id: 'prof-live',
          name: 'edge-01',
          host: '175.178.66.45',
          port: 22,
          username: 'root',
          authMethod: 'key',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    useWorkbenchWorkspaceStore.getState().addRemoteProject({
      profileId: 'prof-live',
      path: '/srv/api-gateway',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      alias: 'edge-01',
    });
    useWorkbenchWorkspaceStore.getState().addRemoteProject({
      profileId: 'prof-deleted',
      path: '/srv/api-gateway',
      host: '10.0.12.8',
      port: 22,
      username: 'ops',
      alias: 'legacy-01',
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={makeBridge()} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const groups = document.querySelectorAll('[data-slot="agent-workspace-project-group"][data-project-kind="remote"]');
    expect(groups).toHaveLength(2);
    expect(screen.getByText('edge-01')).toBeVisible();
    expect(screen.getByText(t('agentWorkspace.sidebar.profileMissing'))).toBeVisible();

    const missingGroup = document.querySelector('[data-project-key="remote:prof-deleted:/srv/api-gateway"]') as HTMLElement;
    expect(missingGroup).not.toBeNull();
    const actionsBtn = within(missingGroup).getByRole('button', {
      name: t('agentWorkspace.sidebar.projectActions', { name: 'api-gateway' }),
    });
    await user.click(actionsBtn);
    expect(await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.rebindProject') })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: t('agentWorkspace.sidebar.revealProject') })).toBeNull();
  });

  it('adds a connected remote terminal currentDirectory to Projects from its actions menu', async () => {
    const user = userEvent.setup();
    const projectBridge = makeBridge();
    useProfileStore.setState({
      profiles: [
        {
          id: 'prof-175',
          name: 'prod-175',
          host: '175.178.66.45',
          port: 22,
          username: 'root',
          authMethod: 'key',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    useTerminalStore.setState({
      sessions: [
        {
          sessionId: 'term-ssh-1',
          profileId: 'prof-175',
          title: 'prod-175',
          host: '175.178.66.45',
          port: 22,
          username: 'root',
          status: 'connected',
          currentDirectory: '/srv/bijie-report',
          workspace: 'agentWorkspace',
          activePaneId: 'pane-1',
          panes: [],
        } as unknown as TerminalSession,
      ],
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const terminalGroup = document.querySelector('[data-slot="agent-workspace-terminal-group"]') as HTMLElement;
    expect(terminalGroup).not.toBeNull();
    await user.click(within(terminalGroup).getByRole('button', {
      name: t('agentWorkspace.sidebar.terminalActions', { name: 'prod-175' }),
    }));
    await user.click(await screen.findByRole('menuitem', {
      name: t('agentWorkspace.sidebar.pinCurrentDirToProjects'),
    }));

    expect(useWorkbenchWorkspaceStore.getState().projects.some(
      (entry) => entry.key === 'remote:prof-175:/srv/bijie-report',
    )).toBe(true);
    expect(useWorkbenchWorkspaceStore.getState().selectedProjectKey).toBe('remote:prof-175:/srv/bijie-report');
    expect(projectBridge.newSession).toHaveBeenCalledTimes(1);
  });

  it('pins the owning remote project by key without creating a ghost local entry', async () => {
    const user = userEvent.setup();
    useProfileStore.setState({
      profiles: [
        {
          id: 'prof-175',
          name: 'prod-175',
          host: '175.178.66.45',
          port: 22,
          username: 'root',
          authMethod: 'key',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    useWorkbenchWorkspaceStore.getState().addRemoteProject({
      profileId: 'prof-175',
      path: '/srv/api-gateway',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      alias: 'prod-175',
    });
    const remoteSession = makeSummary({
      id: 'agent-workspace-project-remote-pin-test',
      title: 'Check gateway timeout',
      workspaceRoot: '/srv/api-gateway',
      projectKey: 'remote:prof-175:/srv/api-gateway',
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar
          projectBridge={makeBridge({ sessions: [remoteSession] })}
          terminalBridge={makeBridge()}
        />
      </TooltipProvider>,
    );

    const sessionRow = document.querySelector('[data-slot="agent-workspace-sidebar-session-row"]') as HTMLElement;
    expect(sessionRow).not.toBeNull();
    fireEvent.click(within(sessionRow).getByRole('button', {
      name: t('ai.workspace.sessions.actions', { title: 'Check gateway timeout' }),
    }));
    await user.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.pinProject') }));

    const { projects } = useWorkbenchWorkspaceStore.getState();
    expect(projects).toHaveLength(1);
    expect(projects[0]?.key).toBe('remote:prof-175:/srv/api-gateway');
    expect(projects[0]?.pinned).toBe(true);
  });

  it('does not leave an empty General draft visible when switching to a remote project', async () => {
    const user = userEvent.setup();
    useProfileStore.setState({
      profiles: [
        {
          id: 'prof-175',
          name: 'prod-175',
          host: '175.178.66.45',
          port: 22,
          username: 'root',
          authMethod: 'key',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    const remoteKey = useWorkbenchWorkspaceStore.getState().addRemoteProject({
      profileId: 'prof-175',
      path: '/srv/api-gateway',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      alias: 'prod-175',
    })!;

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={makeBridge()} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const remoteGroup = document.querySelector(`[data-project-key="${remoteKey}"]`) as HTMLElement;
    await user.click(within(remoteGroup).getByRole('button', {
      name: t('agentWorkspace.sidebar.newProjectSession', { name: 'api-gateway' }),
    }));
    expect(document.querySelector('[data-slot="agent-workspace-general-group"]')).toBeNull();
  });

  it('renames a project display name, preserves original folder info, supports search and restore', async () => {
    const user = userEvent.setup();
    const projectPath = '/Users/dev/bijie-report';
    const projectKey = localProjectKey(projectPath);
    useWorkbenchWorkspaceStore.getState().addProject(projectPath);
    const bridge = makeBridge({
      sessions: [
        makeSummary({
          id: 'proj-rename-1',
          title: 'Analyze report query',
          workspaceRoot: projectPath,
          projectKey,
        }),
      ],
    });

    render(
      <TooltipProvider delay={0}>
        <AgentWorkspaceSidebar projectBridge={bridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    const group = document.querySelector(`[data-project-key="${projectKey}"]`) as HTMLElement;
    expect(group).not.toBeNull();

    await user.click(within(group).getByRole('button', {
      name: t('agentWorkspace.sidebar.projectActions', { name: 'bijie-report' }),
    }));
    await user.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.renameProject') }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(t('agentWorkspace.sidebar.renameProjectDescription', { folder: 'bijie-report' }))).toBeVisible();
    expect(within(dialog).getByText(`${t('agentWorkspace.sidebar.renameProjectOriginalPath')}: ${projectPath}`)).toBeVisible();
    const input = within(dialog).getByLabelText(t('agentWorkspace.sidebar.renameProjectLabel'));
    const cancelButton = within(dialog).getByRole('button', { name: t('common.cancel') });
    const saveButton = within(dialog).getByRole('button', { name: t('common.save') });
    expect(cancelButton).toHaveClass('h-8', 'text-xs');
    expect(saveButton).toHaveClass('h-8', 'text-xs');
    await user.type(input, 'BI 报表');
    await user.click(saveButton);

    expect(useWorkbenchWorkspaceStore.getState().projects.find((item) => item.key === projectKey)?.displayName).toBe('BI 报表');
    expect(within(group).getByText('BI 报表')).toBeVisible();

    // Hovering the renamed project label reveals the original folder name and full path.
    await user.hover(within(group).getByText('BI 报表'));
    const tooltipText = await screen.findByText(
      t('agentWorkspace.sidebar.projectOriginalFolderTooltip', { folder: 'bijie-report' }),
    );
    const tooltip = tooltipText.closest('[data-slot="tooltip-content"]') as HTMLElement;
    expect(tooltip).not.toBeNull();
    expect(within(tooltip).getByText(projectPath)).toBeVisible();
    await user.unhover(within(group).getByText('BI 报表'));

    // Hovering a session under the renamed project shows both the alias and original folder name.
    await user.hover(within(group).getByText('Analyze report query'));
    await waitFor(() => {
      const preview = document.querySelector('[data-slot="agent-workspace-node-preview"]') as HTMLElement | null;
      expect(preview).not.toBeNull();
      expect(preview?.textContent).toContain('BI 报表 (bijie-report)');
    });
    await user.unhover(within(group).getByText('Analyze report query'));

    // Both the custom alias and the original folder name remain searchable.
    const search = screen.getByRole('searchbox', { name: t('agentWorkspace.sidebar.searchPlaceholder') });
    await user.type(search, 'bijie-report');
    expect(screen.getByText('Analyze report query')).toBeVisible();
    await user.clear(search);
    await user.type(search, 'BI 报表');
    expect(screen.getByText('Analyze report query')).toBeVisible();
    await user.clear(search);

    // Recent view uses the custom display name as subtitle.
    await user.click(document.querySelector('[data-slot="agent-workspace-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('agentWorkspace.sidebar.viewMode.recent') }));
    const recentList = document.querySelector('[data-slot="agent-workspace-sidebar-recent-list"]') as HTMLElement;
    expect(within(recentList).getByText('BI 报表')).toBeVisible();

    // Remove confirmation dialog includes the original path when renamed.
    await user.click(document.querySelector('[data-slot="agent-workspace-sidebar-filter"]')!);
    await user.click(await screen.findByRole('menuitemradio', { name: t('agentWorkspace.sidebar.viewMode.grouped') }));
    const refreshedGroup = document.querySelector(`[data-project-key="${projectKey}"]`) as HTMLElement;
    await user.click(within(refreshedGroup).getByRole('button', {
      name: t('agentWorkspace.sidebar.projectActions', { name: 'BI 报表' }),
    }));
    await user.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.removeProject') }));
    const removeDialog = await screen.findByRole('alertdialog');
    expect(within(removeDialog).getByText(t('agentWorkspace.sidebar.removeProjectConfirmDescriptionWithPath', {
      name: 'BI 报表',
      path: projectPath,
    }))).toBeVisible();
    await user.click(within(removeDialog).getByRole('button', { name: t('common.cancel') }));

    // Clearing the input restores the default folder name.
    await user.click(within(refreshedGroup).getByRole('button', {
      name: t('agentWorkspace.sidebar.projectActions', { name: 'BI 报表' }),
    }));
    await user.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.sidebar.renameProject') }));
    const resetInput = await screen.findByLabelText(t('agentWorkspace.sidebar.renameProjectLabel'));
    await user.clear(resetInput);
    await user.click(screen.getByRole('button', { name: t('common.save') }));

    expect(useWorkbenchWorkspaceStore.getState().projects.find((item) => item.key === projectKey)?.displayName).toBeUndefined();
    expect(within(refreshedGroup).getByText('bijie-report')).toBeVisible();
  });

  it('materializes auto-discovered remote projects with matching profiles and prompts rebind for orphaned ones', async () => {
    const user = userEvent.setup();
    const projectBridge = makeBridge({
      sessions: [
        makeSummary({
          id: 'agent-workspace-project-auto-live',
          title: 'Live remote history',
          workspaceRoot: '/srv/live-app',
          projectKey: 'remote:prof-live:/srv/live-app',
        }),
        makeSummary({
          id: 'agent-workspace-project-auto-orphan',
          title: 'Orphan remote history',
          workspaceRoot: '/srv/orphan-app',
          projectKey: 'remote:ops@10.0.0.9:22:/srv/orphan-app',
        }),
      ],
    });
    useProfileStore.setState({
      profiles: [
        {
          id: 'prof-live',
          name: 'prod-live',
          host: '175.178.66.45',
          port: 22,
          username: 'root',
          authMethod: 'key',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceSidebar projectBridge={projectBridge} terminalBridge={makeBridge()} />
      </TooltipProvider>,
    );

    // Fallback host:port key extracts the folder name cleanly (not "22:/srv/orphan-app").
    const orphanGroup = document.querySelector('[data-project-key="remote:ops@10.0.0.9:22:/srv/orphan-app"]') as HTMLElement;
    expect(orphanGroup).not.toBeNull();
    expect(within(orphanGroup).getByText('orphan-app')).toBeVisible();
    expect(within(orphanGroup).getByText(t('agentWorkspace.sidebar.profileMissing'))).toBeVisible();

    // Clicking New Session on an orphaned remote project opens Rebind instead of starting a local session.
    await user.click(within(orphanGroup).getByRole('button', {
      name: t('agentWorkspace.sidebar.newProjectSession', { name: 'orphan-app' }),
    }));
    expect(await screen.findByRole('dialog')).toBeVisible();
    expect(screen.getByText(t('agentWorkspace.remoteProject.rebindTitle'))).toBeVisible();
    expect(projectBridge.newSession).not.toHaveBeenCalled();

    // Close the rebind dialog and verify the live auto-discovered remote project materializes on New Session.
    await user.click(screen.getByRole('button', { name: t('common.cancel') }));
    const liveGroup = document.querySelector('[data-project-key="remote:prof-live:/srv/live-app"]') as HTMLElement;
    expect(liveGroup).not.toBeNull();
    await user.click(within(liveGroup).getByRole('button', {
      name: t('agentWorkspace.sidebar.newProjectSession', { name: 'live-app' }),
    }));
    expect(useWorkbenchWorkspaceStore.getState().projects.some(
      (entry) => entry.key === 'remote:prof-live:/srv/live-app',
    )).toBe(true);
    expect(projectBridge.newSession).toHaveBeenCalledTimes(1);
  });

  it('shows a calm "Just now" label under 60s instead of ticking seconds on session switches, and refreshes on interval', () => {
    vi.useFakeTimers();
    try {
      const baseNow = Date.UTC(2026, 11, 29, 10, 0, 20);
      vi.setSystemTime(baseNow);

      useWorkbenchWorkspaceStore.getState().addProject('/Users/demo/bijie-report');
      const sessionA = makeSummary({
        id: 'agent-workspace-project-a',
        title: 'Optimization Analysis',
        workspaceRoot: '/Users/demo/bijie-report',
        updatedAt: new Date(baseNow - 10_000).toISOString(),
      });
      const sessionB = makeSummary({
        id: 'agent-workspace-project-b',
        title: 'Project Structure',
        workspaceRoot: '/Users/demo/bijie-report',
        updatedAt: new Date(baseNow - 20_000).toISOString(),
      });

      const { rerender } = render(
        <TooltipProvider>
          <AgentWorkspaceSidebar
            projectBridge={makeBridge({
              sessions: [sessionA, sessionB],
              activeSessionId: sessionA.id,
            })}
            terminalBridge={makeBridge()}
          />
        </TooltipProvider>,
      );

      const justNow = t('ai.workspace.sessions.justNow');
      const rowB = screen.getByText('Project Structure').closest('[data-slot="agent-workspace-sidebar-session-row"]') as HTMLElement;
      expect(rowB.querySelector('.agent-workspace-sidebar-session-time')).toHaveTextContent(justNow);

      // Switching sessions 15s later (still < 60s) must not jump to a seconds counter.
      vi.setSystemTime(baseNow + 15_000);
      rerender(
        <TooltipProvider>
          <AgentWorkspaceSidebar
            projectBridge={makeBridge({
              sessions: [sessionA, sessionB],
              activeSessionId: sessionB.id,
            })}
            terminalBridge={makeBridge()}
          />
        </TooltipProvider>,
      );
      const rowA = screen.getByText('Optimization Analysis').closest('[data-slot="agent-workspace-sidebar-session-row"]') as HTMLElement;
      expect(rowA.querySelector('.agent-workspace-sidebar-session-time')).toHaveTextContent(justNow);

      // Once 60s have elapsed and the periodic tick fires, the timestamp advances to 1 minute ago.
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      const expectedMinute = new Intl.RelativeTimeFormat('en-US', { numeric: 'auto', style: 'narrow' }).format(-1, 'minute');
      expect(rowA.querySelector('.agent-workspace-sidebar-session-time')).toHaveTextContent(expectedMinute);
    } finally {
      vi.useRealTimers();
    }
  });
});
