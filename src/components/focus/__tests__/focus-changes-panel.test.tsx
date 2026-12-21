import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { initI18n, t } from '@/locales';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useAppStore } from '@/stores/appStore';
import { useFocusStore } from '@/stores/focusStore';
import type { AiConversationNode, AiConversationNodeOf } from '@/lib/ai/conversation-node';
import {
  AiTurnChangesExternalContext,
  AiTurnChangesSummary,
  AiTurnRollbackContext,
  summarizeSessionFileChanges,
} from '@/components/ai/workspace/ai-turn-changes-summary';
import { FocusChangesPanel } from '../focus-changes-panel';
import { FocusLayout } from '../focus-layout';

vi.mock('../focus-workspace', () => ({
  FocusAgent: () => <div data-testid="mock-focus-agent" />,
  FocusDivider: () => <div data-slot="focus-divider" />,
  FocusSidebarDivider: () => <div data-slot="focus-sidebar-divider" />,
}));

vi.mock('../focus-sidebar', () => ({
  FocusSidebar: () => <div data-testid="mock-focus-sidebar" />,
}));

beforeAll(async () => {
  await initI18n('zh-CN');
});

afterEach(() => {
  useAppStore.setState({ activeSection: 'workbench' });
  useFocusStore.setState({
    enabled: false,
    hasOpened: false,
    activeLane: 'project',
    sidebarOpen: true,
    terminalOpen: false,
    terminalOpenByLane: { project: false, terminal: true },
    rightPaneTab: 'changes',
    rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
    changesTarget: null,
    targetSessionId: null,
    conversationSessionId: null,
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

describe('FocusChangesPanel & Focus mode diff integration', () => {
  it('renders an empty state when the active session has no modified files', () => {
    render(
      <TooltipProvider>
        <FocusChangesPanel bridge={{ sessionId: 's-empty', sessionTitle: 'Empty', changes: { all: null, turns: [] } }} />
      </TooltipProvider>,
    );

    expect(screen.getByText(t('focus.changes.emptyTitle'))).toBeVisible();
    expect(screen.getByText(t('focus.changes.emptyDescription'))).toBeVisible();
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
        <FocusChangesPanel
          bridge={{
            sessionId: 'session-1',
            sessionTitle: 'Todo App',
            changes,
            onOpenRollback,
          }}
        />
      </TooltipProvider>,
    );

    const scopeTrigger = screen.getByRole('combobox', { name: t('focus.changes.scopeLabel') });
    expect(scopeTrigger).toHaveTextContent(t('focus.changes.scopeAll', { count: 3 }));
    expect(scopeTrigger).not.toHaveTextContent('all');

    const indexList = document.querySelector('[data-slot="focus-changes-index-list"]');
    expect(indexList).not.toBeNull();
    expect(within(indexList as HTMLElement).getAllByRole('button')).toHaveLength(3);

    fireEvent.click(screen.getByTestId('focus-changes-rollback-trigger'));
    expect(onOpenRollback).toHaveBeenCalledWith([
      'todo-api/package.json',
      'todo-api/src/app.js',
      'todo-api/server.js',
    ]);

    const perFileRollbacks = screen.getAllByTestId('turn-changes-file-rollback');
    expect(perFileRollbacks).toHaveLength(3);
    fireEvent.click(perFileRollbacks[1]);
    expect(onOpenRollback).toHaveBeenLastCalledWith(['todo-api/src/app.js']);

    // Programmatic focus from clicking a turn summary in chat switches to that turn.
    act(() => {
      useFocusStore.getState().openChangesPane({
        sessionId: 'session-1',
        turnKey: 'turn-2',
        filePath: 'todo-api/server.js',
      });
    });

    expect(scopeTrigger).toHaveTextContent(t('focus.changes.scopeTurn', { index: 2, count: 2 }));
    const activeIndexButton = document.querySelector('[data-slot="focus-changes-index-item"][data-active="true"]');
    expect(activeIndexButton).not.toBeNull();
    expect(activeIndexButton?.textContent).toContain('server.js');
    // Consuming the target clears it so switching tabs and returning never replays stale scope.
    expect(useFocusStore.getState().changesTarget).toBeNull();
  });

  it('renders AiTurnChangesSummary as a compact single-line bar in Focus Mode and delegates click to the right pane', () => {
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

    const compactRoot = document.querySelector('[data-ai-turn-changes-compact="true"]');
    expect(compactRoot).not.toBeNull();
    expect(screen.queryByText('package.json')).toBeNull();

    fireEvent.click(screen.getByTestId('turn-changes-compact-trigger'));
    expect(onOpenTurnChanges).toHaveBeenCalledWith('turn-focus');

    fireEvent.click(screen.getByTestId('turn-changes-rollback-trigger'));
    expect(onOpenRollback).toHaveBeenCalledWith(['todo-api/package.json', 'todo-api/server.js']);
  });

  it('keeps terminal children mounted in FocusLayout when switching between Changes and Terminal tabs', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      terminalOpenByLane: { project: true, terminal: true },
      rightPaneTab: 'changes',
      rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
    });

    render(
      <TooltipProvider>
        <FocusLayout>
          <div data-testid="live-terminal-child">pty-instance</div>
        </FocusLayout>
      </TooltipProvider>,
    );

    const terminalContent = document.querySelector('[data-slot="focus-terminal-content"]');
    expect(screen.getByTestId('live-terminal-child')).toBeInTheDocument();
    expect(terminalContent).toHaveClass('hidden');
    expect(document.querySelector('[data-slot="focus-changes-panel"]')).not.toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: /终端/ }));
    expect(useFocusStore.getState().rightPaneTab).toBe('terminal');
    expect(terminalContent).not.toHaveClass('hidden');
    expect(document.querySelector('[data-slot="focus-changes-panel"]')).toBeNull();
    expect(screen.getByTestId('live-terminal-child')).toBeInTheDocument();
  });
});
