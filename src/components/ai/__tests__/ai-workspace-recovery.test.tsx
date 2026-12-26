vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('@/tests/llm-resolver-fixture')).fixtureResolve }));
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@/tests/composer-editor-user';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AiPanelShell } from '../ai-panel';
import { AiWorkspaceController } from '../workspace/ai-workspace-controller';
import { useAiSessionController, type AiSessionControllerAdapter } from '../workspace/use-ai-session-controller';
import type { AiSessionView } from '@/lib/ai/session-adapter';
import { initI18n } from '@/locales';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useAppStore } from '@/stores/appStore';
import { useLlmRoutesStore } from '@/stores/llmRoutesStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { AiSubmissionQueue } from '@/lib/ai/submission-queue';
import type { AiSubmitInput } from '@/lib/ai/session-adapter';
import { readFile } from 'node:fs/promises';
import type { ModelDefinition } from '@/lib/ai/provider-contract';

const storage = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('@/lib/ai/image-drafts', () => ({ readImageDraft: storage.read, writeImageDraft: storage.write }));
const modelDefinition = {
  contextWindow: 8192, maxOutputTokens: 1024, toolCalling: 'supported', textInput: 'supported', imageInput: 'supported', reasoning: [],
  compat: {
    protocol: 'openAiCompatible', cumulativeStream: false, supportsStreamUsage: true,
    nativeReasoning: false, splitReasoning: false, replayReasoningContent: false,
    thinkTagFallback: false, parallelToolCalls: true, strictSchema: true,
    preservesReasoningAcrossTurns: false, reasoningEncoding: 'none',
    clearThinking: false, defaultThinking: false,
  },
} satisfies ModelDefinition;
const providerA = { id: 'provider-a', preset: 'custom' as const, profile: 'generic' as const, name: 'Provider A', kind: 'openAiCompatible' as const, baseUrl: 'https://a.invalid', model: 'model-a', requiresApiKey: false, modelDefinition };
const providerB = { ...providerA, id: 'provider-b', name: 'Provider B', baseUrl: 'https://b.invalid', model: 'model-b' };
function view(id = 'session-a'): AiSessionView {
  return {
    summary: { id, kind: 'agent', title: id, updatedAt: '2026-09-03T00:00:00.000Z', status: 'running', scopeKey: 'terminal-terminal-1', targetId: 'terminal-terminal-1', archived: false },
    snapshot: { kind: 'agent', value: {
      header: { sessionId: id, taskId: 'task', goal: id, executionSurface: 'direct', createdAtUnixMs: 1, target: { kind: 'remote', targetId: 'terminal-terminal-1', sessionId: 'terminal-1' } },
      status: 'running', ended: false, archived: false, eventCount: 0,
      surface: { generation: 0, messages: [] }, inbox: { nextTurn: [], nextStep: [] }, task: { evidence: [] }, recovery: { kind: 'idle', status: 'none', summary: '', lastCommittedSeq: 0 },
    } },
    nodes: [], activityNodes: [], inbox: [], pendingApproval: null, status: 'running', error: null, throughSeq: 10, canLoadOlder: false,
  };
}
function adapter(changes: Partial<AiSessionControllerAdapter> = {}): AiSessionControllerAdapter {
  return {
    kind: 'agent', list: vi.fn(async () => ({ sessions: [] })), create: vi.fn(async () => view()), open: vi.fn(async () => view()),
    subscribe: vi.fn(() => () => undefined), submit: vi.fn(async (sessionId, input) => ({ sessionId: sessionId!, clientOperationId: input.clientOperationId, mode: input.mode })),
    stop: vi.fn(async () => {}), approve: vi.fn(async () => {}), reject: vi.fn(async () => {}), answerQuestion: vi.fn(async () => {}),
    archive: vi.fn(async () => {}), delete: vi.fn(async () => {}), mutateInbox: vi.fn(async () => {}), rename: vi.fn(async () => {}), refresh: vi.fn(async () => view()),
    loadOlder: vi.fn(async () => []), loadArtifact: vi.fn(async () => { throw Error('unused'); }), dispose: vi.fn(), ...changes,
  };
}
beforeEach(async () => {
  await initI18n('en-US');
  useAppStore.setState({ locale: 'en-US' });
  useAiSettingsStore.setState({ providers: [providerA, providerB], defaultProviderId: providerA.id });
  useLlmRoutesStore.setState({ snapshot: undefined, status: 'idle', modelsByRoute: {} });
  useTerminalStore.setState({ activeSessionId: 'terminal-1', sessions: [{ sessionId: 'terminal-1', title: 'Remote', host: 'a.invalid', port: 22, username: 'tester', status: 'connected' }] });
  storage.read.mockReset().mockResolvedValue(null); storage.write.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('indexedDB', {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('preserves a plain-text draft when closing and reopening the panel', async () => {
  const agent = adapter();
  const user = userEvent.setup();
  const panel = (open: boolean) => (
    <AiPanelShell open={open} panelTitle="AI" scope="terminal" onOpenChange={() => {}}>
      <AiWorkspaceController scope="terminal" adapter={agent} />
    </AiPanelShell>
  );
  const { rerender } = render(panel(true));
  await user.type(screen.getByRole('textbox'), 'unsent work that must survive closing');
  expect(screen.getByRole('textbox')).toHaveTextContent('unsent work that must survive closing');
  rerender(panel(false));
  rerender(panel(true));
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveTextContent('unsent work that must survive closing'));
});

it('shows model-change failures in the rendered panel', async () => {
  const current = view();
  const user = userEvent.setup();
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [current.summary] })),
    open: vi.fn(async () => current),
    selectModel: vi.fn(async () => { throw new Error('Provider unavailable'); }),
  });
  render(<AiWorkspaceController scope="terminal" adapter={agent} />);
  await waitFor(() => expect(agent.open).toHaveBeenCalled());
  await user.click(screen.getByRole('button', { name: /model-a/ }));
  await user.click(await screen.findByRole('menuitem', { name: /Model.*model-a/ }));
  await user.click(screen.getByRole('menuitemradio', { name: 'model-b' }));
  await waitFor(() => expect(agent.selectModel).toHaveBeenCalled());
  expect(await screen.findByText('Provider unavailable')).toBeVisible();
  expect(screen.getByRole('alert')).toHaveTextContent('Action failed');
  expect(document.body.textContent).not.toContain('ai.workspace.announce.Provider unavailable');
  await user.click(screen.getByRole('button', { name: 'Dismiss error' }));
  expect(screen.queryByText('Provider unavailable')).toBeNull();
});

it('keeps a captured image submission provider while admission waits and settings change', async () => {
  const png = await readFile('src-tauri/icons/32x32.png');
  const captured: AiSubmitInput = { clientOperationId: 'image-operation', content: 'inspect attachment',
    mode: 'nextTurn', provider: providerA, images: [{ name: '32x32.png', mediaType: 'image/png', data: png.toString('base64') }] };
  let finishPreparation!: () => void;
  const preparation = new Promise<void>(resolve => { finishPreparation = resolve; });
  const received: AiSubmitInput[] = [];
  const queue = new AiSubmissionQueue('session-a', async (sessionId, input) => {
    received.push(input);
    return { sessionId: sessionId!, clientOperationId: input.clientOperationId, mode: input.mode };
  });
  const submitted = queue.enqueue(captured.clientOperationId, async () => { await preparation; return captured; });
  useAiSettingsStore.setState({ defaultProviderId: providerB.id });
  finishPreparation();
  await submitted;
  expect(received).toHaveLength(1);
  expect(received[0].provider).toBe(providerA);
  expect(received[0].clientOperationId).toBe('image-operation');
  expect(received[0].images).toEqual(captured.images);
});

it('loads all history pages, including an empty filtered page', async () => {
  const firstPage = Array.from({ length: 200 }, (_, i) => view(`ask-workbench-old-${i}`).summary);
  const newest = { ...view('ask-workbench-newest').summary, updatedAt: '2026-09-05T00:00:00.000Z' };
  const agent = adapter({ list: vi.fn(async input => input.cursor === 'page-3'
    ? { sessions: [newest] }
    : input.cursor === 'page-2' ? { sessions: [], nextCursor: 'page-3' }
    : { sessions: firstPage, nextCursor: 'page-2' }) });
  const { result } = renderHook(() => useAiSessionController({ scope: 'workbench', adapter: agent }));
  act(() => result.current.openSessions());
  await waitFor(() => expect(result.current.sessionsLoading).toBe(false));
  expect(result.current.sessions).toHaveLength(201);
  expect(result.current.sessions[0].id).toBe('ask-workbench-newest');
});

it('restores the latest conversation from the runtime ascending session list', async () => {
  const oldest = view('oldest');
  const newest = { ...view('newest'), summary: { ...view('newest').summary, updatedAt: '2026-09-05T00:00:00.000Z' } };
  const agent = adapter({
    list: vi.fn(async input => input.cursor
      ? { sessions: [newest.summary] }
      : { sessions: [oldest.summary], nextCursor: 'page-2' }),
    open: vi.fn(async id => id === 'newest' ? newest : oldest),
  });
  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  await waitFor(() => expect(result.current.view).not.toBeNull());
  expect(result.current.view?.summary.id).toBe('newest');
});

it('does not auto-restore a subagent as a top-level conversation', async () => {
  const parent = view('parent');
  const childSummary = {
    ...parent.summary,
    id: 'child',
    title: 'Delegated inspection',
    updatedAt: '2026-09-06T00:00:00.000Z',
    parentSessionId: parent.summary.id,
    subagent: {
      descriptorId: 'descriptor-child',
      role: 'explorer',
      continuable: false,
      depth: 1,
    },
  };
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [parent.summary, childSummary] })),
    open: vi.fn(async () => parent),
  });

  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));

  await waitFor(() => expect(result.current.view?.summary.id).toBe(parent.summary.id));
  expect(agent.open).toHaveBeenCalledWith(parent.summary.id);
  expect(agent.open).not.toHaveBeenCalledWith(childSummary.id);
});

it('auto-restores an orphaned subagent when its parent no longer exists', async () => {
  const child = view('orphan-child');
  const orphan = {
    ...child,
    summary: {
      ...child.summary,
      parentSessionId: 'agent-terminal-1-deleted-parent',
      subagent: {
        descriptorId: 'descriptor-orphan',
        role: 'explorer',
        continuable: false,
        depth: 1,
      },
    },
  };
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [orphan.summary] })),
    open: vi.fn(async () => orphan),
  });

  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));

  await waitFor(() => expect(result.current.view?.summary.id).toBe(orphan.summary.id));
});

it('allows human follow-up only for a continuable subagent', async () => {
  const childBase = view('continuable-child');
  const child: AiSessionView = {
    ...childBase,
    summary: {
      ...childBase.summary,
      parentSessionId: 'agent-terminal-1-parent-session',
      subagent: {
        descriptorId: 'descriptor-child',
        role: 'explorer',
        continuable: true,
        depth: 1,
      },
    },
    snapshot: {
      kind: 'agent',
      value: {
        ...childBase.snapshot.value,
        header: {
          ...childBase.snapshot.value.header,
          createdAtUnixMs: Date.now(),
          parentSessionId: 'agent-terminal-1-parent-session',
          subagent: {
            descriptorId: 'descriptor-child',
            parentTaskId: 'parent-task',
            role: 'explorer',
            continuable: true,
            depth: 1,
            inheritance: { mode: 'blank' },
            capabilityScope: { toolNames: ['read_file'], effects: ['readOnly'], targetIds: [] },
            targetScope: [],
            budget: {
              maxStepsPerTurn: 8,
              maxTurns: 4,
              maxToolCalls: 16,
              maxTokens: 8_192,
              timeoutMs: 60_000,
            },
            provider: { routeId: providerA.id, modelId: providerA.model },
          },
        },
      },
    },
  };
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [child.summary] })),
    open: vi.fn(async () => child),
    subscribe: vi.fn((_id, listener) => { listener(child); return () => undefined; }),
  });
  const continuation = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));

  await waitFor(() => expect(continuation.result.current.view?.summary.id).toBe(child.summary.id));
  expect(continuation.result.current.readOnlySession).toBe(false);
  expect(continuation.result.current.composer.terminal).toBe(false);
  act(() => {
    continuation.result.current.setDraft('Continue the inspection.');
    continuation.result.current.submit('primary');
  });
  await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(
    child.summary.id,
    expect.objectContaining({ content: 'Continue the inspection.' }),
  ));
  continuation.unmount();

  const oneShot: AiSessionView = {
    ...child,
    summary: {
      ...child.summary,
      subagent: { ...child.summary.subagent!, continuable: false },
    },
    snapshot: {
      kind: 'agent',
      value: {
        ...child.snapshot.value,
        header: {
          ...child.snapshot.value.header,
          subagent: { ...child.snapshot.value.header.subagent!, continuable: false },
        },
      },
    },
  };
  const oneShotAgent = adapter({
    list: vi.fn(async () => ({ sessions: [oneShot.summary] })),
    open: vi.fn(async () => oneShot),
    subscribe: vi.fn((_id, listener) => { listener(oneShot); return () => undefined; }),
  });
  const record = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: oneShotAgent }));
  await waitFor(() => expect(record.result.current.view?.summary.id).toBe(oneShot.summary.id));
  expect(record.result.current.readOnlySession).toBe(true);
  expect(record.result.current.historicalTargetUnavailable).toBe(false);
  expect(record.result.current.composer.terminal).toBe(true);
  expect(record.result.current.agentUnavailableReason).toBe(
    'This is a one-shot subagent execution record and cannot accept follow-up messages.',
  );
});

it('restores existing session drafts independently after panel unmounts on different terminals', async () => {
  const first = view('session-a');
  const second = { ...view('session-b'),
    summary: { ...view('session-b').summary, scopeKey: 'terminal-terminal-2', targetId: 'terminal-terminal-2' },
    snapshot: { kind: 'agent' as const, value: { ...view('session-b').snapshot.value,
      header: { ...view('session-b').snapshot.value.header,
        target: { kind: 'remote' as const, targetId: 'terminal-terminal-2', sessionId: 'terminal-2' } } } } };
  const agent = adapter({
    list: vi.fn(async input => ({ sessions: [input.targetId === first.summary.targetId ? first.summary : second.summary] })),
    open: vi.fn(async id => id === first.summary.id ? first : second),
  });
  const terminalA = useTerminalStore.getState().sessions[0];
  useTerminalStore.setState({ sessions: [terminalA, { ...terminalA, sessionId: 'terminal-2' }] });
  const firstMount = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  await waitFor(() => expect(firstMount.result.current.view?.summary.id).toBe('session-a'));
  act(() => firstMount.result.current.setDraft('draft for A'));
  firstMount.unmount();

  useTerminalStore.setState({ activeSessionId: 'terminal-2' });
  const secondMount = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  await waitFor(() => expect(secondMount.result.current.view?.summary.id).toBe('session-b'));
  expect(secondMount.result.current.composer.draft).toBe('');
  act(() => secondMount.result.current.setDraft('draft for B'));
  secondMount.unmount();

  useTerminalStore.setState({ activeSessionId: 'terminal-1' });
  const restored = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  await waitFor(() => expect(restored.result.current.composer.draft).toBe('draft for A'));
  act(() => useTerminalStore.setState({ activeSessionId: 'terminal-2' }));
  await waitFor(() => expect(restored.result.current.composer.draft).toBe('draft for B'));
});

it.each(['model', 'permission'] as const)('ignores late %s failures after leaving and revisiting a session', async setting => {
  const current = view();
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((_resolve, rejectPromise) => { reject = rejectPromise; });
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [current.summary] })),
    open: vi.fn(async () => current),
    selectModel: vi.fn(() => pending), setPermission: vi.fn(() => pending),
  });
  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  await waitFor(() => expect(result.current.view).not.toBeNull());
  let changing!: Promise<void>;
  act(() => { changing = setting === 'model' ? result.current.selectModel(providerB) : result.current.selectPermission('fullAccess'); });
  act(() => result.current.newSession());
  act(() => result.current.openSession(current.summary));
  await waitFor(() => expect(result.current.view).not.toBeNull());
  await act(async () => { reject(Error('earlier settings error')); await changing; });
  expect(result.current.composer.lastError).toBeNull();
  expect(result.current.settingsBusy).toBe(false);
});

it('restores a persisted Agent Workspace project conversation on mount', async () => {
  const remembered = {
    ...view('agent-workspace-project-remembered'),
    summary: {
      ...view('agent-workspace-project-remembered').summary,
      scopeKey: 'workbench-ai',
      targetId: 'workbench-ai',
      workspaceRoot: '/work/bijie-report',
    },
  };
  useAgentWorkspaceStore.setState({
    enabled: true,
    hasOpened: true,
    activeLane: 'project',
    hasExplicitLane: true,
    conversationSessionId: remembered.summary.id,
  });
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [remembered.summary] })),
    open: vi.fn(async () => remembered),
  });

  const { result } = renderHook(() => useAiSessionController({
    scope: 'workbench',
    agentWorkspaceMode: true,
    active: true,
    adapter: agent,
  }));

  await waitFor(() => expect(result.current.view?.summary.id).toBe(remembered.summary.id));
  expect(agent.open).toHaveBeenCalledWith(remembered.summary.id);
  expect(result.current.composer.lastError).toBeNull();
  expect(useAgentWorkspaceStore.getState().conversationSessionId).toBe(remembered.summary.id);
  useAgentWorkspaceStore.getState().setConversation(null);
});

it('silently clears a missing persisted Agent Workspace conversation instead of showing an error', async () => {
  const missingId = 'agent-workspace-project-deleted';
  useAgentWorkspaceStore.setState({
    enabled: true,
    hasOpened: true,
    activeLane: 'project',
    hasExplicitLane: true,
    conversationSessionId: missingId,
  });
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [] })),
    open: vi.fn(async () => { throw new Error('session not found'); }),
  });

  const { result } = renderHook(() => useAiSessionController({
    scope: 'workbench',
    agentWorkspaceMode: true,
    active: true,
    adapter: agent,
  }));

  await waitFor(() => expect(useAgentWorkspaceStore.getState().conversationSessionId).toBeNull());
  expect(result.current.view).toBeNull();
  expect(result.current.composer.sessionId).toBeNull();
  expect(result.current.composer.lastError).toBeNull();
});

it('silently clears an archived persisted Agent Workspace conversation on startup restore', async () => {
  const archivedView = {
    ...view('agent-workspace-project-archived'),
    summary: {
      ...view('agent-workspace-project-archived').summary,
      scopeKey: 'workbench-ai',
      targetId: 'workbench-ai',
      archived: true,
    },
    snapshot: {
      kind: 'agent' as const,
      value: {
        ...view('agent-workspace-project-archived').snapshot.value,
        archived: true,
      },
    },
  };
  useAgentWorkspaceStore.setState({
    enabled: true,
    hasOpened: true,
    activeLane: 'project',
    hasExplicitLane: true,
    conversationSessionId: archivedView.summary.id,
  });
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [archivedView.summary] })),
    open: vi.fn(async () => archivedView),
  });

  const { result } = renderHook(() => useAiSessionController({
    scope: 'workbench',
    agentWorkspaceMode: true,
    active: true,
    adapter: agent,
  }));

  await waitFor(() => expect(useAgentWorkspaceStore.getState().conversationSessionId).toBeNull());
  expect(result.current.view).toBeNull();
  expect(result.current.composer.sessionId).toBeNull();
  expect(result.current.composer.lastError).toBeNull();
});
