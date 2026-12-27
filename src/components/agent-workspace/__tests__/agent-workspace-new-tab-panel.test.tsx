import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { initI18n, t } from '@/locales';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  AGENT_WORKSPACE_CHANGES_TAB_ID,
  AGENT_WORKSPACE_LAUNCHER_TAB_ID,
  useAgentWorkspaceStore,
} from '@/stores/agentWorkspaceStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useWorkbenchWorkspaceStore } from '@/stores/workbenchWorkspaceStore';
import type { AiSidebarBridge } from '@/components/ai/workspace/ai-workspace-controller';
import { AgentWorkspaceNewTabPanel } from '../agent-workspace-new-tab-panel';

beforeAll(async () => {
  await initI18n('zh-CN');
});

afterEach(() => {
  useAgentWorkspaceStore.setState({
    enabled: false,
    hasOpened: false,
    activeLane: 'project',
    terminalOpen: false,
    terminalOpenByLane: { project: false, terminal: true },
    rightPaneMaximized: false,
    rightPaneTab: 'changes',
    rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
    companionTabs: [{ id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' }],
    activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
    rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID],
    recentFilePaths: [],
    changesTarget: null,
  });
  useTerminalStore.setState({
    sessions: [],
    activeSessionId: null,
  });
});

function createSidebarBridge(overrides: Partial<AiSidebarBridge> = {}): AiSidebarBridge {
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

describe('AgentWorkspaceNewTabPanel', () => {
  it('supports quick actions for file picking, new terminal, and review changes', async () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'launcher',
      companionTabs: [
        { id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' },
        { id: AGENT_WORKSPACE_LAUNCHER_TAB_ID, kind: 'launcher' },
      ],
      activeCompanionTabId: AGENT_WORKSPACE_LAUNCHER_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID, AGENT_WORKSPACE_LAUNCHER_TAB_ID],
    });

    const onPickLocalFiles = vi.fn(async () => ['/repo/src/lib.rs']);
    const newTerminalSpy = vi.fn();
    document.addEventListener('shellspan:new-terminal-tab', newTerminalSpy);

    try {
      render(
        <TooltipProvider>
          <AgentWorkspaceNewTabPanel onPickLocalFiles={onPickLocalFiles} />
        </TooltipProvider>,
      );

      fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.rightPane.addFilePreview') }));
      await waitFor(() => {
        expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('file');
      });
      // Opening a file from the launcher replaces the launcher tab cleanly.
      expect(useAgentWorkspaceStore.getState().companionTabs.some((tab) => tab.id === AGENT_WORKSPACE_LAUNCHER_TAB_ID)).toBe(false);
      expect(useAgentWorkspaceStore.getState().recentFilePaths).toContain('/repo/src/lib.rs');

      // Reopen launcher and request a new terminal: keeps launcher open until a connection actually starts.
      useAgentWorkspaceStore.getState().openLauncherTab();
      fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.rightPane.addTerminal') }));
      expect(newTerminalSpy).toHaveBeenCalledTimes(1);
      expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('launcher');
    } finally {
      document.removeEventListener('shellspan:new-terminal-tab', newTerminalSpy);
    }
  });

  it('searches workspace files with listFileReferences and opens the highlighted match on Enter', async () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'launcher',
      companionTabs: [{ id: AGENT_WORKSPACE_LAUNCHER_TAB_ID, kind: 'launcher' }],
      activeCompanionTabId: AGENT_WORKSPACE_LAUNCHER_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_LAUNCHER_TAB_ID],
    });

    const listFileReferences = vi.fn(async () => ({
      entries: [
        { path: 'src/locales/zh-CN.ts', kind: 'file' as const },
        { path: 'src/locales', kind: 'directory' as const },
      ],
      scope: null,
      status: 'ready' as const,
      code: null,
      excluded: 0,
    }));

    render(
      <TooltipProvider>
        <AgentWorkspaceNewTabPanel
          workspaceRoot="/repo/ShellSpan"
          listFileReferences={listFileReferences}
        />
      </TooltipProvider>,
    );

    const searchInput = screen.getByRole('searchbox', { name: t('agentWorkspace.launcher.searchLabel') });
    fireEvent.change(searchInput, { target: { value: 'zh-CN' } });

    await waitFor(() => {
      expect(listFileReferences).toHaveBeenCalled();
      expect(screen.getByText('zh-CN.ts')).toBeVisible();
    });

    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('file');
    expect(useAgentWorkspaceStore.getState().activeCompanionTabId).toBe('file:/repo/ShellSpan/src/locales/zh-CN.ts');
  });

  it('aggregates running AI tasks and open terminal sessions under Background tasks', () => {
    useTerminalStore.getState().addSession({
      sessionId: 'term-1',
      title: 'prod-web',
      host: '10.0.0.8',
      port: 22,
      username: 'deploy',
    });
    useTerminalStore.getState().setStatus('term-1', { sessionId: 'term-1', status: 'connected' });
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'launcher',
      companionTabs: [{ id: AGENT_WORKSPACE_LAUNCHER_TAB_ID, kind: 'launcher' }],
      activeCompanionTabId: AGENT_WORKSPACE_LAUNCHER_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_LAUNCHER_TAB_ID, 'terminal:term-1'],
    });

    const openSession = vi.fn();
    const projectBridge = createSidebarBridge({
      sessions: [
        {
          id: 'ai-run-1',
          title: 'Run frontend review checks',
          status: 'running',
          archived: false,
          createdAt: '2026-12-21T10:00:00.000Z',
          updatedAt: '2026-12-21T10:05:00.000Z',
          targetId: 'workbench',
          workspaceRoot: '/repo/ShellSpan',
        } as never,
      ],
      openSession,
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceNewTabPanel projectBridge={projectBridge} />
      </TooltipProvider>,
    );

    expect(screen.getByText(t('agentWorkspace.launcher.backgroundTasks'))).toBeVisible();
    expect(document.querySelector('[data-slot="agent-workspace-launcher-background-tasks"]')).toHaveClass('border-t', 'pt-3');
    expect(screen.getByText('Run frontend review checks')).toBeVisible();
    expect(document.querySelector('[data-slot="agent-workspace-launcher-cross-pane"]')).not.toBeNull();
    expect(screen.getByText('prod-web')).toBeVisible();
    expect(screen.getByPlaceholderText(t('agentWorkspace.launcher.searchPlaceholderNoWorkspace'))).toBeVisible();

    fireEvent.click(screen.getByText('Run frontend review checks'));
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(useAgentWorkspaceStore.getState().companionTabs.some((tab) => tab.id === AGENT_WORKSPACE_LAUNCHER_TAB_ID)).toBe(false);

    useAgentWorkspaceStore.getState().openLauncherTab();
    fireEvent.click(screen.getByText('prod-web'));
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');
    expect(useTerminalStore.getState().activeSessionId).toBe('term-1');
  });

  it('aligns terminal target, exits maximize, and closes launcher when selecting a running terminal AI task', () => {
    useTerminalStore.getState().addSession({
      sessionId: 'term-9',
      title: 'db-prod',
      host: '10.0.0.9',
      port: 22,
      username: 'ops',
    });
    useTerminalStore.getState().setStatus('term-9', { sessionId: 'term-9', status: 'connected' });
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneMaximized: true,
      rightPaneTab: 'launcher',
      companionTabs: [{ id: AGENT_WORKSPACE_LAUNCHER_TAB_ID, kind: 'launcher' }],
      activeCompanionTabId: AGENT_WORKSPACE_LAUNCHER_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_LAUNCHER_TAB_ID, 'terminal:term-9'],
      targetSessionId: null,
    });

    const openSession = vi.fn();
    const terminalBridge = createSidebarBridge({
      sessions: [
        {
          id: 'agent-workspace-agent-term-9-1',
          title: 'Inspect postgres locks',
          status: 'waiting',
          archived: false,
          createdAt: '2026-12-21T10:00:00.000Z',
          updatedAt: '2026-12-21T10:05:00.000Z',
          targetId: 'terminal-term-9',
          scopeKey: 'terminal-login:["ops","10.0.0.9",22]',
        } as never,
      ],
      openSession,
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceNewTabPanel terminalBridge={terminalBridge} />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByText('Inspect postgres locks'));

    const state = useAgentWorkspaceStore.getState();
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(state.activeLane).toBe('terminal');
    expect(state.targetSessionId).toBe('term-9');
    expect(state.rightPaneMaximized).toBe(false);
    expect(state.companionTabs.some((tab) => tab.id === AGENT_WORKSPACE_LAUNCHER_TAB_ID)).toBe(false);
  });

  it('preserves shared input-group slot and compact search framing to avoid nested focus outlines', () => {
    render(
      <TooltipProvider>
        <AgentWorkspaceNewTabPanel />
      </TooltipProvider>,
    );

    const searchInput = screen.getByRole('searchbox', { name: t('agentWorkspace.launcher.searchLabel') });
    const searchGroup = searchInput.closest('[data-slot="input-group"]');

    expect(searchGroup).not.toBeNull();
    expect(searchGroup).toHaveClass('agent-workspace-launcher-search', 'h-8', 'rounded-lg');
    expect(searchInput).toHaveAttribute('data-slot', 'input-group-control');
    expect(searchInput).toHaveClass('h-full', 'pl-1');

    const container = searchGroup?.parentElement;
    expect(container).toHaveAttribute('data-slot', 'scroll-area-content');
    expect(container).toHaveClass('gap-3', 'p-3');
    expect(document.querySelector('[data-slot="scroll-area-scrollbar"].w-1')).toBeNull();

    const items = document.querySelectorAll('[data-slot="agent-workspace-launcher-item"]');
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item).toHaveClass('h-7', 'px-2', 'text-xs');
      const leading = item.firstElementChild;
      expect(leading).toHaveClass('items-center', 'gap-1');
      expect(leading?.firstElementChild).toHaveClass('inline-flex', 'h-4', 'min-w-4', 'w-4', 'items-center', 'justify-center');
      expect(leading?.children[1]).toHaveClass('agent-workspace-launcher-text-trim');
    }
  });

  it('expands launcher icon slots to w-5 when file rows are present so wide badges stay aligned', () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      rightPaneTab: 'launcher',
      companionTabs: [{ id: AGENT_WORKSPACE_LAUNCHER_TAB_ID, kind: 'launcher' }],
      activeCompanionTabId: AGENT_WORKSPACE_LAUNCHER_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_LAUNCHER_TAB_ID],
      recentFilePaths: ['/repo/src/component.tsx'],
    });
    render(
      <TooltipProvider>
        <AgentWorkspaceNewTabPanel />
      </TooltipProvider>,
    );

    const items = document.querySelectorAll('[data-slot="agent-workspace-launcher-item"]');
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item.firstElementChild?.firstElementChild).toHaveClass('w-5');
    }
  });

  it('skips workspace file search when canPreviewFiles is false, ignores IME composition keys, and does not clobber selectedRoot when opening a background project task', async () => {
    useWorkbenchWorkspaceStore.getState().resetForTests();
    useWorkbenchWorkspaceStore.getState().setSelectedRoot('/repo/current');
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      terminalOpen: true,
      rightPaneTab: 'launcher',
      companionTabs: [{ id: AGENT_WORKSPACE_LAUNCHER_TAB_ID, kind: 'launcher' }],
      activeCompanionTabId: AGENT_WORKSPACE_LAUNCHER_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_LAUNCHER_TAB_ID],
    });

    const listFileReferences = vi.fn(async () => ({
      entries: [{ path: 'src/app.ts', kind: 'file' as const }],
      scope: null,
      status: 'ready' as const,
      code: null,
      excluded: 0,
    }));
    const openProjectSession = vi.fn();
    const projectBridge = createSidebarBridge({
      sessions: [
        {
          id: 'agent-workspace-project-bg-1',
          title: 'Build release notes',
          status: 'running',
          archived: false,
          createdAt: '2026-12-21T10:00:00.000Z',
          updatedAt: '2026-12-21T10:05:00.000Z',
          workspaceRoot: '/repo/other',
          scopeKey: 'workbench',
        } as never,
      ],
      openSession: openProjectSession,
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceNewTabPanel
          canPreviewFiles={false}
          listFileReferences={listFileReferences}
          projectBridge={projectBridge}
        />
      </TooltipProvider>,
    );

    const searchInput = screen.getByRole('searchbox', { name: t('agentWorkspace.launcher.searchLabel') });
    fireEvent.change(searchInput, { target: { value: 'app' } });
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(listFileReferences).not.toHaveBeenCalled();

    // IME composition Enter/Escape must not trigger launcher actions or clear query.
    fireEvent.keyDown(searchInput, { key: 'Escape', keyCode: 229 });
    expect((searchInput as HTMLInputElement).value).toBe('app');
    fireEvent.change(searchInput, { target: { value: '' } });
    fireEvent.keyDown(searchInput, { key: 'Enter', keyCode: 229 });
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('launcher');

    // Clicking a running background project task switches lane without mutating global selectedRoot.
    fireEvent.click(screen.getByText('Build release notes'));
    expect(openProjectSession).toHaveBeenCalledTimes(1);
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).toBe('/repo/current');
    useWorkbenchWorkspaceStore.getState().resetForTests();
  });
});
