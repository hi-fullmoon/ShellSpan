import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { initI18n, t } from '@/locales';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useAppStore } from '@/stores/appStore';
import { AGENT_WORKSPACE_CHANGES_TAB_ID, useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useTerminalStore } from '@/stores/terminalStore';
import type { AiConversationNode, AiConversationNodeOf } from '@/lib/ai/conversation-node';
import {
  AiTurnChangesExternalContext,
  AiTurnChangesSummary,
  AiTurnRollbackContext,
  summarizeSessionFileChanges,
} from '@/components/ai/workspace/ai-turn-changes-summary';
import { AgentWorkspaceChangesPanel } from '../agent-workspace-changes-panel';
import { AgentWorkspaceLayout } from '../agent-workspace-layout';

vi.mock('../agent-workspace', () => ({
  AgentWorkspaceAgent: () => <div data-testid="mock-agent-workspace-agent" />,
  AgentWorkspaceDivider: () => <div data-slot="agent-workspace-divider" />,
  AgentWorkspaceSidebarDivider: () => <div data-slot="agent-workspace-sidebar-divider" />,
}));

vi.mock('../agent-workspace-sidebar', () => ({
  AgentWorkspaceSidebar: () => <div data-testid="mock-agent-workspace-sidebar" />,
}));

beforeAll(async () => {
  await initI18n('zh-CN');
});

afterEach(() => {
  useAppStore.setState({ activeSection: 'workbench' });
  useAgentWorkspaceStore.setState({
    enabled: false,
    hasOpened: false,
    activeLane: 'project',
    sidebarOpen: true,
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
    targetSessionId: null,
    conversationSessionId: null,
  });
  useTerminalStore.setState({
    sessions: [],
    activeSessionId: null,
  });
});

function makeBaseTool(key: string): AiConversationNodeOf<'tool'> {
  return {
    kind: 'tool',
    key,
    sourceKind: 'agent',
    sessionId: 'session-1',
    turnId: 'turn-1',
    stepId: `step-${key}`,
    firstSeq: 1,
    lastSeq: 2,
    timestamp: '2026-12-21T09:00:00.000Z',
    callId: `call-${key}`,
    name: 'write_file',
    nativeName: 'write_file',
    title: null,
    summary: '',
    state: 'succeeded',
    effect: 'stateChange',
    durationMs: 12,
    detailRef: { kind: 'agentTool', sessionId: 'session-1', callId: `call-${key}`, turnId: 'turn-1', stepId: `step-${key}` },
    evidenceRefs: [],
    input: {},
    output: null,
    error: null,
    target: null,
    idempotency: 'no',
    approval: null,
  };
}

function makeWriteTool(
  key: string,
  path: string,
  content: string,
): AiConversationNodeOf<'tool'> {
  return {
    ...makeBaseTool(key),
    name: 'write_file',
    nativeName: 'write_file',
    summary: `write ${path}`,
    input: { path, content },
    output: { path, lineCount: content.split('\n').length },
  };
}

function makeEditTool(
  key: string,
  path: string,
  oldString: string,
  newString: string,
): AiConversationNodeOf<'tool'> {
  return {
    ...makeBaseTool(key),
    firstSeq: 2,
    lastSeq: 3,
    name: 'edit_file',
    nativeName: 'edit_file',
    summary: `edit ${path}`,
    input: { path, old_string: oldString, new_string: newString },
    output: { path },
    durationMs: 8,
  };
}

function makeTurnProcess(
  key: string,
  children: readonly AiConversationNodeOf<'tool'>[],
): AiConversationNodeOf<'turnProcess'> {
  return {
    kind: 'turnProcess',
    key,
    sourceKind: 'agent',
    sessionId: 'session-1',
    turnId: key,
    stepId: null,
    firstSeq: 1,
    lastSeq: 10,
    timestamp: '2026-12-21T09:00:00.000Z',
    status: 'completed',
    answerGeneration: `gen-${key}`,
    hasStartBoundary: true,
    hasEndBoundary: true,
    childKeys: children.map((child) => child.key),
    children,
  };
}

describe('AgentWorkspaceChangesPanel & Focus mode diff integration', () => {
  it('renders an empty state when the active session has no modified files', () => {
    render(
      <TooltipProvider>
        <AgentWorkspaceChangesPanel bridge={{ sessionId: 's-empty', sessionTitle: 'Empty', changes: { all: null, turns: [] } }} />
      </TooltipProvider>,
    );

    expect(screen.getByText(t('agentWorkspace.changes.emptyTitle'))).toBeVisible();
    expect(screen.getByText(t('agentWorkspace.changes.emptyDescription'))).toBeVisible();
  });

  it('aggregates changes across turns, supports switching to a specific turn, and wires toolbar & per-file rollback', () => {
    const turn1 = makeTurnProcess('turn-1', [
      makeWriteTool('t1-1', 'todo-api/package.json', '{\n  "name": "todo-api"\n}'),
      makeWriteTool('t1-2', 'todo-api/src/app.js', 'const port = 3000;\nconsole.log(port);'),
    ]);
    const turn2 = makeTurnProcess('turn-2', [
      makeEditTool('t2-1', 'todo-api/src/app.js', 'const port = 3000;', 'const port = 8080;'),
      makeWriteTool('t2-2', 'todo-api/server.js', 'export const ok = true;'),
    ]);
    const nodes: AiConversationNode[] = [turn1, turn2];
    const changes = summarizeSessionFileChanges(nodes);
    expect(changes.turns).toHaveLength(2);
    expect(changes.all?.files.map((file) => file.path)).toEqual([
      'todo-api/package.json',
      'todo-api/src/app.js',
      'todo-api/server.js',
    ]);

    const onOpenRollback = vi.fn();

    render(
      <TooltipProvider>
        <AgentWorkspaceChangesPanel
          bridge={{
            sessionId: 'session-1',
            sessionTitle: 'Todo App',
            changes,
            onOpenRollback,
          }}
        />
      </TooltipProvider>,
    );

    const scopeTrigger = screen.getByRole('combobox', { name: t('agentWorkspace.changes.scopeLabel') });
    expect(scopeTrigger).toHaveTextContent(t('agentWorkspace.changes.scopeAll', { count: 3 }));
    expect(scopeTrigger).not.toHaveTextContent('all');
    expect(scopeTrigger).toHaveClass('data-[size=sm]:h-6', '-ml-1.5', '[&_svg]:size-3.5');
    expect(document.querySelector('[data-slot="agent-workspace-changes-index-toggle"]')).toBeNull();
    expect(document.querySelectorAll('[data-ai-turn-changes-review-file]')).toHaveLength(3);

    const rollbackButton = screen.getByTestId('agent-workspace-changes-rollback-trigger');
    expect(rollbackButton).toHaveClass('size-6', 'text-muted-foreground', '[&_svg]:size-3.5');
    expect(rollbackButton.textContent).toBe('');
    expect(rollbackButton.querySelector('svg')).not.toBeNull();
    expect(screen.getByTestId('agent-workspace-changes-toggle-all')).toHaveClass('size-6', 'text-muted-foreground', '[&_svg]:size-3.5');
    fireEvent.click(rollbackButton);
    expect(onOpenRollback).toHaveBeenCalledWith([
      'todo-api/package.json',
      'todo-api/src/app.js',
      'todo-api/server.js',
    ]);

    const perFileRollbacks = screen.getAllByTestId('turn-changes-file-rollback');
    expect(perFileRollbacks).toHaveLength(3);
    for (const button of perFileRollbacks) {
      expect(button).toHaveClass('size-6', 'text-muted-foreground');
      expect(button.textContent).toBe('');
      expect(button.querySelector('svg')).not.toBeNull();
    }
    fireEvent.click(perFileRollbacks[1]);
    expect(onOpenRollback).toHaveBeenLastCalledWith(['todo-api/src/app.js']);

    // Programmatic focus from clicking a turn summary in chat switches to that turn.
    act(() => {
      useAgentWorkspaceStore.getState().openChangesPane({
        sessionId: 'session-1',
        turnKey: 'turn-2',
        filePath: 'todo-api/server.js',
      });
    });

    expect(scopeTrigger).toHaveTextContent(t('agentWorkspace.changes.scopeTurn', { index: 2, count: 2 }));
    expect(document.querySelectorAll('[data-ai-turn-changes-review-file]')).toHaveLength(2);
    expect(document.querySelector('[data-ai-turn-changes-review-file="todo-api/server.js"]')).not.toBeNull();
    // Consuming the target clears it so switching tabs and returning never replays stale scope.
    expect(useAgentWorkspaceStore.getState().changesTarget).toBeNull();
  });

  it('allows expanding the file list in Focus Mode and delegates file clicks and view button to the right pane without opening an overlay', () => {
    const turn = makeTurnProcess('turn-focus', [
      makeWriteTool('t1', 'todo-api/package.json', '{"name":"demo"}'),
      makeWriteTool('t2', 'todo-api/server.js', 'console.log(1);'),
    ]);
    const onOpenTurnChanges = vi.fn();
    const onOpenRollback = vi.fn();

    render(
      <TooltipProvider>
        <AiTurnRollbackContext.Provider value={onOpenRollback}>
          <AiTurnChangesExternalContext.Provider value={{ onOpenTurnChanges }}>
            <AiTurnChangesSummary process={turn} />
          </AiTurnChangesExternalContext.Provider>
        </AiTurnRollbackContext.Provider>
      </TooltipProvider>,
    );

    // Collapsed by default; expanding reveals the changed files inline.
    expect(screen.queryByText('package.json')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /工具修改了 2 个文件/ }));
    expect(screen.getByText('package.json')).toBeVisible();
    expect(screen.getByText('server.js')).toBeVisible();

    // Clicking a specific file delegates to the right sidebar with turnKey + filePath, without opening a covering dialog.
    fireEvent.click(screen.getByRole('button', { name: t('ai.workspace.turnChanges.openDiff', { path: 'todo-api/server.js' }) }));
    expect(onOpenTurnChanges).toHaveBeenCalledWith('turn-focus', 'todo-api/server.js');
    expect(screen.queryByRole('dialog')).toBeNull();

    // Header "查看变更" opens the right sidebar for the turn.
    fireEvent.click(screen.getByTestId('turn-changes-open-panel-trigger'));
    expect(onOpenTurnChanges).toHaveBeenLastCalledWith('turn-focus');

    fireEvent.click(screen.getByTestId('turn-changes-rollback-trigger'));
    expect(onOpenRollback).toHaveBeenCalledWith(['todo-api/package.json', 'todo-api/server.js']);
  });

  it('keeps terminal children mounted in AgentWorkspaceLayout when switching between Changes, File preview, and Terminal tabs', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    useTerminalStore.getState().addSession({
      sessionId: 'term-1',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'user',
    });
    useTerminalStore.getState().setActiveSession('term-1');
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      terminalOpenByLane: { project: true, terminal: true },
      rightPaneTab: 'changes',
      rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
      companionTabs: [{ id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' }],
      activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID, 'terminal:term-1'],
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceLayout>
          <div data-testid="live-terminal-child">pty-instance</div>
        </AgentWorkspaceLayout>
      </TooltipProvider>,
    );

    const terminalContent = document.querySelector('[data-slot="agent-workspace-terminal-content"]');
    expect(screen.getByTestId('live-terminal-child')).toBeInTheDocument();
    expect(terminalContent).toHaveClass('hidden');
    expect(document.querySelector('[data-slot="agent-workspace-changes-panel"]')).not.toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'zsh' }));
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');
    expect(terminalContent).not.toHaveClass('hidden');
    expect(document.querySelector('[data-slot="agent-workspace-changes-panel"]')).toBeNull();
    expect(screen.getByTestId('live-terminal-child')).toBeInTheDocument();

    // Maximizing the right pane sets data-right-maximized and hides agent-workspace-agent + agent-workspace-gutter without unmounting terminals.
    const focusGutter = document.querySelector('[data-slot="agent-workspace-gutter"]');
    const sidebarGutter = document.querySelector('[data-slot="agent-workspace-sidebar-gutter"]');
    expect(focusGutter).toHaveClass('flex');
    expect(focusGutter).not.toHaveClass('hidden');
    expect(sidebarGutter).not.toHaveAttribute('data-right-maximized');
    const rightSurface = document.querySelector('[data-slot="agent-workspace-right-surface"]');
    expect(rightSurface).toHaveClass('bg-card');
    expect(rightSurface).not.toHaveClass('mx-2', 'mb-2', 'rounded-lg', 'border');

    fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.maximizeRightPane') }));
    expect(document.querySelector('[data-slot="agent-workspace-layout"]')).toHaveAttribute('data-right-maximized', 'true');
    expect(document.querySelector('[data-slot="agent-workspace-agent"]')).toHaveClass('hidden');
    expect(focusGutter).toHaveClass('hidden');
    expect(focusGutter).not.toHaveClass('flex');
    expect(focusGutter).toHaveAttribute('hidden');
    expect(sidebarGutter).toHaveAttribute('data-right-maximized', 'true');
    expect(screen.getByTestId('live-terminal-child')).toBeInTheDocument();
  });

  it('opens a full file preview tab directly from a modified file row in AgentWorkspaceChangesPanel', () => {
    const turn = makeTurnProcess('turn-preview', [
      makeWriteTool('t-1', 'src/app.ts', 'export const version = 1;'),
    ]);
    const changes = summarizeSessionFileChanges([turn]);

    render(
      <TooltipProvider>
        <AgentWorkspaceChangesPanel
          workspaceRoot="/repo/ShellSpan"
          bridge={{
            sessionId: 'session-1',
            sessionTitle: 'Preview link',
            changes,
          }}
        />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByTestId('turn-changes-file-preview'));
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('file');
    expect(useAgentWorkspaceStore.getState().activeCompanionTabId).toBe('file:/repo/ShellSpan/src/app.ts');
    expect(document.querySelector('[data-slot="agent-workspace-changes-list"]')).not.toHaveClass('group-data-[has-overflow-y]/scroll-area:pr-4');
  });
});
