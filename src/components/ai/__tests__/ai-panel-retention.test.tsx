import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AiPanelShell } from '../ai-panel';
import { TerminalAgentController, WorkbenchAskController } from '../workspace/ai-workspace-controller';
import type { AiSessionControllerAdapter } from '../workspace/use-ai-session-controller';
import type { AiSessionView } from '@/lib/ai/session-adapter';
import { initI18n } from '@/locales';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useTerminalTaskNavigation } from '@/components/terminal/agent-terminal-task-navigation';
import userEvent from '@/tests/composer-editor-user';

const initialAiPanelState = useAiPanelStore.getState();
const initialTerminalState = useTerminalStore.getState();
const initialTaskNavState = useTerminalTaskNavigation.getState();

beforeEach(async () => {
  await initI18n('en-US');
  useAiPanelStore.setState(initialAiPanelState, true);
  useTerminalStore.setState(initialTerminalState, true);
  useTerminalTaskNavigation.setState(initialTaskNavState, true);
});
afterEach(cleanup);

it('lazily mounts the workbench and retains its controller and draft across closes', async () => {
  const panel = (open: boolean) => (
    <AiPanelShell open={open} visible panelTitle="AI" scope="workbench" onOpenChange={() => {}}>
      <WorkbenchAskController active={open} />
    </AiPanelShell>
  );
  const { container, rerender } = render(panel(false));
  expect(container.querySelector('[data-slot="ai-workspace-root"]')).toBeNull();
  rerender(panel(true));
  const workspace = container.querySelector('[data-slot="ai-workspace-root"]');
  const editor = screen.getByRole('textbox');
  await userEvent.setup().type(editor, 'Keep this draft');
  for (let visit = 0; visit < 3; visit += 1) {
    rerender(panel(false));
    expect(container.querySelector('[data-slot="ai-workspace-root"]')).toBe(workspace);
    expect(container.querySelector('[data-slot="ai-panel"]')).toHaveAttribute('hidden');
    expect(screen.queryByRole('textbox')).toBeNull();
    rerender(panel(true));
    expect(screen.getByRole('textbox')).toBe(editor);
    expect(editor).toHaveTextContent('Keep this draft');
  }
});

it('lazily mounts the terminal agent, retains its controller across closes, and clears active session visibility while closed', async () => {
  useTerminalStore.setState({
    activeSessionId: 'term-1',
    sessions: [{ sessionId: 'term-1', title: 'Remote', host: 'example.invalid', port: 22, username: 'root', status: 'connected' }],
  });
  const sessionView: AiSessionView = {
    summary: {
      id: 'agent-term-1',
      kind: 'agent',
      title: 'Inspect logs',
      updatedAt: '2026-12-09T00:00:00.000Z',
      status: 'completed',
      scopeKey: 'terminal-term-1',
      targetId: 'terminal-term-1',
      archived: false,
    },
    snapshot: {
      kind: 'agent',
      value: {
        header: {
          sessionId: 'agent-term-1',
          taskId: 'task-1',
          goal: 'Inspect logs',
          executionSurface: 'direct',
          createdAtUnixMs: 1,
          target: { kind: 'remote', targetId: 'terminal-term-1', sessionId: 'term-1' },
        },
        status: 'completed',
        ended: false,
        archived: false,
        eventCount: 0,
        surface: { generation: 0, messages: [] },
        inbox: { nextTurn: [], nextStep: [] },
        task: { evidence: [] },
        recovery: { kind: 'idle', status: 'none', summary: '', lastCommittedSeq: 0 },
      },
    },
    nodes: [],
    activityNodes: [],
    inbox: [],
    pendingApproval: null,
    status: 'completed',
    error: null,
    throughSeq: 1,
    canLoadOlder: false,
  };
  const adapter: AiSessionControllerAdapter = {
    kind: 'agent',
    list: vi.fn(async () => ({ sessions: [sessionView.summary] })),
    create: vi.fn(async () => sessionView),
    open: vi.fn(async () => sessionView),
    subscribe: vi.fn(() => () => undefined),
    submit: vi.fn(async (sessionId, input) => ({ sessionId: sessionId!, clientOperationId: input.clientOperationId, mode: input.mode })),
    stop: vi.fn(async () => {}),
    approve: vi.fn(async () => {}),
    reject: vi.fn(async () => {}),
    answerQuestion: vi.fn(async () => {}),
    archive: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    mutateInbox: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    refresh: vi.fn(async () => sessionView),
    loadOlder: vi.fn(async () => []),
    loadArtifact: vi.fn(async () => { throw new Error('unused'); }),
    dispose: vi.fn(),
  };

  const panel = (open: boolean) => (
    <AiPanelShell open={open} visible panelTitle="AI" scope="terminal" onOpenChange={() => {}}>
      <TerminalAgentController active={open} adapter={adapter} />
    </AiPanelShell>
  );
  const { container, rerender } = render(panel(false));
  expect(container.querySelector('[data-slot="ai-workspace-root"]')).toBeNull();

  rerender(panel(true));
  const workspace = container.querySelector('[data-slot="ai-workspace-root"]');
  await waitFor(() => {
    expect(useAiPanelStore.getState().activeSessionByScope.terminal).toBe('agent-term-1');
    expect(useTerminalTaskNavigation.getState().displayedSessionByWorkspace.terminal).toBe('agent-term-1');
  });
  expect(adapter.open).toHaveBeenCalledTimes(1);

  const editor = screen.getByRole('textbox');
  await userEvent.setup().type(editor, 'Keep terminal draft');

  for (let visit = 0; visit < 3; visit += 1) {
    rerender(panel(false));
    expect(container.querySelector('[data-slot="ai-workspace-root"]')).toBe(workspace);
    expect(container.querySelector('[data-slot="ai-panel"]')).toHaveAttribute('hidden');
    expect(useAiPanelStore.getState().activeSessionByScope.terminal).toBeNull();
    expect(useTerminalTaskNavigation.getState().displayedSessionByWorkspace.terminal).toBeNull();

    rerender(panel(true));
    expect(screen.getByRole('textbox')).toBe(editor);
    expect(editor).toHaveTextContent('Keep terminal draft');
    expect(useAiPanelStore.getState().activeSessionByScope.terminal).toBe('agent-term-1');
    expect(useTerminalTaskNavigation.getState().displayedSessionByWorkspace.terminal).toBe('agent-term-1');
  }

  // Reopening never re-fetches or remounts the retained session.
  expect(adapter.open).toHaveBeenCalledTimes(1);
});
