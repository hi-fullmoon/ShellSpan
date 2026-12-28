vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('@/tests/llm-resolver-fixture')).fixtureResolve }));
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@/tests/composer-editor-user';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';

import { AiWorkspaceController } from '@/components/ai/workspace/ai-workspace-controller';
import { encodeDocumentMessage } from '@/lib/ai/document-message';
import { AiWorkspaceRoot } from '@/components/ai/workspace/ai-workspace-root';
import {
  useAiSessionController,
  type AiSessionControllerAdapter,
} from '@/components/ai/workspace/use-ai-session-controller';
import type { AiSessionView, AiSubmitReceipt } from '@/lib/ai/session-adapter';
import { initI18n, t } from '@/locales';
import { useAgentPermissionStore } from '@/stores/agentPermissionStore';
import { useAiDraftStore } from '@/stores/aiDraftStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useLlmRoutesStore } from '@/stores/llmRoutesStore';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore } from '@/stores/terminalStore';
import * as connectSessionModule from '@/hooks/useConnectSession';
import * as reconnectSessionModule from '@/hooks/useReconnectSession';
import { agentTerminalLeaseState } from '@/components/terminal/agent-terminal-lease-state';
import { appendTerminalOutput, clearTerminalOutput } from '@/lib/terminal/terminal-output-buffer';
import type { ResolvedModel } from '@/lib/ai/provider-contract';
import * as imageDraftModule from '@/components/ai/workspace/use-image-draft';
import * as visionContract from '@/lib/ai/vision-contract';
import { terminalLoginScopeKey } from '@/lib/ai/terminal-login-scope';
import { createAiComposerState, reduceAiComposer } from '@/lib/ai/composer-machine';
import { submissionMemoryFor } from '@/lib/ai/submission-memory';
import { projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import { agentSessionBaselineScenarios } from '@/tests/fixtures/agent-session-baseline';
import * as tauri from '@/lib/ipc/tauri';

const provider = {
  id: 'provider-test',
  preset: 'custom' as const,
  profile: 'generic' as const,
  name: 'Provider test',
  kind: 'openAiCompatible' as const,
  baseUrl: 'https://example.invalid',
  model: 'model-test',
  requiresApiKey: true,
};

const routeCompat = {
  protocol: 'openAiCompatible' as const, cumulativeStream: false, supportsStreamUsage: true,
  nativeReasoning: false, splitReasoning: false, replayReasoningContent: false,
  thinkTagFallback: false, parallelToolCalls: true, strictSchema: true,
  preservesReasoningAcrossTurns: false, reasoningEncoding: 'effort' as const,
  clearThinking: false, defaultThinking: false,
};

function routeModel(routeId: string, modelId: string): ResolvedModel {
  return {
    catalogVersion: 1, routeId, providerId: routeId, modelId, profile: 'generic',
    kind: 'openAiCompatible', source: 'userDeclaration', capacityPolicy: 'explicit',
    contextWindow: 8192, maxOutputTokens: 1024, toolCalling: 'supported',
    textInput: 'supported', imageInput: 'unsupported', reasoning: [], compat: routeCompat,
  };
}

function setNativeRoute(routeId: string, modelId: string, routeRevision: number): void {
  const resolved = routeModel(routeId, modelId);
  useLlmRoutesStore.setState({
    snapshot: {
      schemaVersion: 1, revision: 12,
      defaultSelection: { routeId, modelId },
      routes: [{
        id: routeId, revision: routeRevision, displayName: 'RouteStore default',
        adapterId: 'chat-completions', baseUrl: 'https://route.example',
        auth: { kind: 'none' }, replayDomainId: 'route-domain', presetId: 'generic',
        models: { [modelId]: {
          contextWindow: resolved.contextWindow, maxOutputTokens: resolved.maxOutputTokens,
          toolCalling: resolved.toolCalling, textInput: resolved.textInput,
          imageInput: resolved.imageInput, reasoning: resolved.reasoning, compat: resolved.compat,
        } },
        defaults: { routeId, modelId },
        retryPolicy: { maxAttempts: 3, initialDelayMs: 250, maxDelayMs: 4000, maxServerDelayMs: 30_000, jitterRatio: 0.2 },
        timeouts: { requestHeadersMs: 30_000, firstByteMs: 30_000, streamIdleMs: 300_000 },
      }],
    },
    status: 'ready', error: undefined, modelsByRoute: { [routeId]: [resolved] },
  });
}

function adapter(changes: Partial<AiSessionControllerAdapter> = {}): AiSessionControllerAdapter {
  return {
    kind: 'agent',
    list: vi.fn(async () => ({ sessions: [] })),
    create: vi.fn(async () => { throw new Error('unused create'); }),
    open: vi.fn(async () => { throw new Error('unused open'); }),
    subscribe: vi.fn(() => () => undefined),
    submit: vi.fn(async () => { throw new Error('unused submit'); }),
    stop: vi.fn(async () => undefined),
    approve: vi.fn(async () => undefined),
    reject: vi.fn(async () => undefined),
    answerQuestion: vi.fn(async () => undefined),
    archive: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    mutateInbox: vi.fn(async () => undefined),
    rename: vi.fn(async () => undefined),
    refresh: vi.fn(async () => { throw new Error('unused refresh'); }),
    loadOlder: vi.fn(async () => []),
    loadArtifact: vi.fn(async () => { throw new Error('unused artifact'); }),
    dispose: vi.fn(),
    ...changes,
  };
}

function connectedTerminal(sessionId = 'terminal-1'): void {
  useTerminalStore.setState({
    activeSessionId: sessionId,
    sessions: [{
      sessionId,
      title: 'Remote',
      host: 'example.test',
      port: 22,
      username: 'tester',
      status: 'connected',
      integrationState: 'ready',
      promptReady: true,
    }],
  });
}

function connectedLocalTerminal(sessionId = 'terminal-local'): void {
  useTerminalStore.setState({
    activeSessionId: sessionId,
    sessions: [{
      sessionId,
      title: 'Local',
      host: 'local',
      port: 0,
      username: 'local',
      status: 'connected',
      integrationState: 'ready',
      promptReady: true,
    }],
  });
}

it('remembers a confirmed permission for new Agent conversations without changing the model default', async () => {
  connectedTerminal();
  const user = userEvent.setup();
  const view = runningAgentView();
  const second = { ...provider, id: 'second', model: 'second-model' };
  useAiSettingsStore.setState({ providers: [provider, second], defaultProviderId: provider.id });
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [view.summary] })),
    open: vi.fn(async () => view),
    selectModel: vi.fn(async () => undefined),
    setPermission: vi.fn(async () => undefined),
  });
  render(<AiWorkspaceController scope="terminal" adapter={agent} />);
  await waitFor(() => expect(agent.open).toHaveBeenCalledWith(view.summary.id));
  const model = await screen.findByRole('button', { name: /Model selection: model-test/ });
  expect(model).toBeEnabled();
  await user.click(model);
  await user.click(await screen.findByRole('menuitem', { name: /Model.*model-test/ }));
  await user.click(screen.getByRole('menuitemradio', { name: 'second-model' }));
  await waitFor(() => expect(agent.selectModel).toHaveBeenCalledWith(view.summary.id, expect.objectContaining({ id: second.id })));
  expect(useAiSettingsStore.getState().defaultProviderId).toBe(provider.id);
  await user.click(screen.getByRole('button', { name: /Permission mode:/ }));
  await user.click(await screen.findByRole('menuitemradio', { name: /^Full access/ }));
  await user.click(await screen.findByRole('button', { name: 'Allow full access' }));
  await waitFor(() => expect(agent.setPermission).toHaveBeenCalledWith(view.summary.id, 'operator'));
  expect(useAgentPermissionStore.getState().getMode('terminal-1')).toBe('fullAccess');
});

it('allows changing model and permissions before retrying a failed conversation', async () => {
  connectedTerminal();
  const user = userEvent.setup();
  const base = runningAgentView();
  const failed: AiSessionView = {
    ...base,
    status: 'failed',
    summary: { ...base.summary, status: 'failed' },
    snapshot: {
      kind: 'agent',
      value: { ...base.snapshot.value, status: 'failed', ended: true },
    },
  };
  const second = { ...provider, id: 'second', model: 'second-model' };
  useAiSettingsStore.setState({ providers: [provider, second], defaultProviderId: provider.id });
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [failed.summary] })),
    open: vi.fn(async () => failed),
    selectModel: vi.fn(async () => undefined),
    setPermission: vi.fn(async () => undefined),
  });

  render(<AiWorkspaceController scope="terminal" adapter={agent} />);
  await waitFor(() => expect(agent.open).toHaveBeenCalledWith(failed.summary.id));

  const model = await screen.findByRole('button', { name: /Model selection: model-test/ });
  expect(model).toBeEnabled();
  await user.click(model);
  await user.click(await screen.findByRole('menuitem', { name: /Model.*model-test/ }));
  await user.click(screen.getByRole('menuitemradio', { name: 'second-model' }));
  await waitFor(() => expect(agent.selectModel).toHaveBeenCalledWith(
    failed.summary.id,
    expect.objectContaining({ id: second.id }),
  ));
  const permission = screen.getByRole('button', { name: /Permission mode:/ });
  expect(permission).toBeEnabled();
  await user.click(permission);
  await user.click(await screen.findByRole('menuitemradio', { name: /^Full access/ }));
  await user.click(await screen.findByRole('button', { name: 'Allow full access' }));
  await waitFor(() => expect(agent.setPermission).toHaveBeenCalledWith(failed.summary.id, 'operator'));
});

it('keeps the current session selection when a model change fails', async () => {
  connectedTerminal();
  const view = runningAgentView();
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [view.summary] })),
    open: vi.fn(async () => view),
    selectModel: vi.fn(async () => { throw new Error('Provider unavailable'); }),
  });
  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
  await act(async () => result.current.selectModel({ ...provider, model: 'second-model' }));
  expect(result.current.composer.lastError?.message).toBe('Provider unavailable');
  expect(result.current.announcement).toBeNull();
  expect(result.current.settingsBusy).toBe(false);
  expect(result.current.modelLabel).toBe(provider.model);
});

function runningAgentView(sessionId = 'agent-session-1', terminalId = 'terminal-1'): AiSessionView {
  return {
    summary: {
      id: sessionId, kind: 'agent', title: 'Run checks',
      updatedAt: '2026-09-03T00:00:00.000Z', status: 'running',
      scopeKey: terminalLoginScopeKey({ host: 'example.test', port: 22, username: 'tester' })!,
      targetId: `terminal-${terminalId}`, archived: false,
    },
    snapshot: {
      kind: 'agent',
      value: {
        header: {
          sessionId, taskId: 'task-1', goal: 'Run checks',
          executionSurface: 'direct',
          createdAtUnixMs: 1,
          target: { kind: 'remote', targetId: `terminal-${terminalId}`, sessionId: terminalId,
            host: 'example.test', port: 22, username: 'tester' },
        },
        status: 'running', ended: false, archived: false, eventCount: 0,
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
    status: 'running',
    error: null,
    throughSeq: 10,
    canLoadOlder: false,
  };
}

it('keeps request-approval distinct from scoped read-only auto approval', async () => {
  connectedTerminal();
  const base = runningAgentView();
  const view: AiSessionView = {
    ...base,
    snapshot: {
      kind: 'agent',
      value: {
        ...base.snapshot.value,
        header: { ...base.snapshot.value.header, permissionMode: 'requestApproval' },
      },
    },
  };
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [view.summary] })),
    open: vi.fn(async () => view),
  });

  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
  expect(result.current.selectedPermission).toBe('requestApproval');
});

it('uses remembered Agent controls for new sessions while historical sessions keep their own values', async () => {
  connectedTerminal();
  const base = runningAgentView();
  const old: AiSessionView = {
    ...base,
    snapshot: { kind: 'agent', value: {
      ...base.snapshot.value,
      header: { ...base.snapshot.value.header, permissionMode: 'scopedAutopilot', executionSurface: 'direct' },
    } },
  };
  const agent = adapter({
    open: vi.fn(async () => old),
    submit: vi.fn(async (_sessionId, input) => ({
      sessionId: 'agent-new', clientOperationId: input.clientOperationId, mode: input.mode,
    })),
  });
  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  act(() => {
    useAgentPermissionStore.getState().setMode('terminal-1', 'requestApproval');
    result.current.selectExecutionSurface('boundTerminal');
  });
  act(() => result.current.openSession(old.summary));
  await waitFor(() => expect(result.current.view?.summary.id).toBe(old.summary.id));
  expect(result.current.selectedPermission).toBe('autoApproveReadOnly');
  expect(result.current.selectedExecutionSurface).toBe('direct');

  act(() => result.current.newSession());
  expect(result.current.selectedPermission).toBe('requestApproval');
  expect(result.current.selectedExecutionSurface).toBe('boundTerminal');
  act(() => { result.current.setDraft('Check the service'); result.current.submit('primary'); });
  await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(null, expect.objectContaining({
    create: expect.objectContaining({ request: expect.objectContaining({
      permissionMode: 'requestApproval', executionSurface: 'boundTerminal',
    }) }),
  })));
});

it('displays and submits the persisted settings default permission including fullAccess', async () => {
  connectedTerminal();
  useAiSettingsStore.setState({ agentPermissionMode: 'fullAccess' });
  useAgentPermissionStore.setState({ preferences: {}, bindings: {} });
  const agent = adapter({
    submit: vi.fn(async (_sessionId, input) => ({
      sessionId: 'agent-persisted-full', clientOperationId: input.clientOperationId, mode: input.mode,
    })),
  });
  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));

  expect(result.current.selectedPermission).toBe('fullAccess');

  act(() => { result.current.setDraft('Deploy the release'); result.current.submit('primary'); });
  await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(null, expect.objectContaining({
    create: expect.objectContaining({ request: expect.objectContaining({
      permissionMode: 'operator',
    }) }),
  })));
});

it('displays and submits the persisted non-elevated permission preference without inheriting fullAccess globally', async () => {
  connectedTerminal();
  useAiSettingsStore.setState({ agentPermissionMode: 'requestApproval' });
  useAgentPermissionStore.setState({ preferences: {}, bindings: {} });
  const agent = adapter({
    submit: vi.fn(async (_sessionId, input) => ({
      sessionId: 'agent-persisted', clientOperationId: input.clientOperationId, mode: input.mode,
    })),
  });
  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));

  expect(result.current.selectedPermission).toBe('requestApproval');

  act(() => { result.current.setDraft('Check the service'); result.current.submit('primary'); });
  await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(null, expect.objectContaining({
    create: expect.objectContaining({ request: expect.objectContaining({
      permissionMode: 'requestApproval',
    }) }),
  })));
});

it('remembers permission changes made on a sandbox terminal bound to the active Agent session', async () => {
  const base = runningAgentView();
  useTerminalStore.getState().addSession({
    sessionId: 'terminal-sandbox',
    title: 'Sandbox',
    host: 'local',
    port: 0,
    username: 'local',
    ptyInfo: {
      transportKind: 'localPty',
      sandboxBinding: {
        agentSessionId: base.summary.id,
        kind: 'macNono',
        workspaceRoot: '/tmp/sandbox',
        policyDigest: 'digest-1',
        networkMode: 'blocked',
      },
    },
  });
  useTerminalStore.getState().setStatus('terminal-sandbox', {
    sessionId: 'terminal-sandbox',
    status: 'connected',
  });
  useTerminalStore.getState().setActiveSession('terminal-sandbox');
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [base.summary] })),
    open: vi.fn(async () => base),
    setPermission: vi.fn(async () => undefined),
  });
  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  await waitFor(() => expect(result.current.view?.summary.id).toBe(base.summary.id));

  await act(async () => {
    await result.current.selectPermission('fullAccess');
  });

  expect(agent.setPermission).toHaveBeenCalledWith(base.summary.id, 'operator');
  expect(useAgentPermissionStore.getState().getMode('terminal-sandbox')).toBe('fullAccess');
  expect(useAiSettingsStore.getState().agentPermissionMode).not.toBe('fullAccess');
});

it('keeps Ask session policy separate from remembered Agent controls', async () => {
  useAiSettingsStore.getState().setAgentPermissionMode('autoApproveReadOnly');
  useAiSettingsStore.getState().setAgentExecutionSurface('boundTerminal');
  const agent = adapter({
    submit: vi.fn(async (_sessionId, input) => ({
      sessionId: 'ask-new', clientOperationId: input.clientOperationId, mode: input.mode,
    })),
  });
  const { result } = renderHook(() => useAiSessionController({ scope: 'workbench', adapter: agent }));
  act(() => { result.current.setDraft('What happened?'); result.current.submit('primary'); });
  await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(null, expect.objectContaining({
    create: expect.objectContaining({ request: expect.objectContaining({
      permissionMode: 'requestApproval', executionSurface: 'direct',
    }) }),
  })));
});

it('loads volatile arguments only for the currently pending approval', async () => {
  connectedTerminal();
  const base = runningAgentView();
  const pendingApproval = {
    sessionId: base.summary.id,
    turnId: 'turn-1',
    stepId: 'step-1',
    requestId: 'request-1',
    callId: 'call-input',
    approvalId: 'approval-input',
    risk: 'stateChange' as const,
    prompt: null,
    reason: null,
    expiresAtUnixMs: 2_000,
    toolName: 'write_terminal_input',
    target: base.snapshot.value.header.target ?? null,
    arguments: { inputKind: 'paste', contentPersisted: false },
    effect: 'stateChange' as const,
    evidenceRefs: [],
  };
  const view: AiSessionView = {
    ...base,
    status: 'waiting',
    pendingApproval,
  };
  const loadApprovalArguments = vi.fn(async () => ({
    inputKind: 'paste',
    text: 'printf review-before-run',
  }));
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [view.summary] })),
    open: vi.fn(async () => view),
    loadApprovalArguments,
  });

  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  await waitFor(() => expect(result.current.approvalArguments).toEqual({
    inputKind: 'paste',
    text: 'printf review-before-run',
  }));
  expect(loadApprovalArguments).toHaveBeenCalledWith(pendingApproval);
  expect(result.current.approvalArgumentsLoading).toBe(false);
  expect(result.current.approvalArgumentsError).toBeNull();
});

it('keeps volatile approval fail-closed when its exact arguments cannot be loaded', async () => {
  connectedTerminal();
  const base = runningAgentView();
  const pendingApproval = {
    sessionId: base.summary.id,
    turnId: 'turn-1', stepId: 'step-1', requestId: 'request-1',
    callId: 'call-input', approvalId: 'approval-input',
    risk: 'stateChange' as const, prompt: null, reason: null, expiresAtUnixMs: 2_000,
    toolName: 'write_terminal_input', target: base.snapshot.value.header.target ?? null,
    arguments: { inputKind: 'paste', contentPersisted: false },
    effect: 'stateChange' as const, evidenceRefs: [],
  };
  const view: AiSessionView = { ...base, status: 'waiting', pendingApproval };
  let rejectLoad: ((error: Error) => void) | undefined;
  const loadApprovalArguments = vi.fn(() => new Promise<unknown>((_resolve, reject) => {
    rejectLoad = reject;
  }));
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [view.summary] })),
    open: vi.fn(async () => view),
    loadApprovalArguments,
  });

  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  await waitFor(() => expect(result.current.approvalArgumentsLoading).toBe(true));
  act(() => rejectLoad?.(new Error('preview transport failed')));
  await waitFor(() => expect(result.current.approvalArgumentsError).toBe(
    'The exact private arguments could not be loaded. Reject this call or stop the task; approval stays disabled.',
  ));
  expect(result.current.approvalArguments).toBeNull();
  expect(result.current.approvalArgumentsLoading).toBe(false);
});

beforeEach(async () => {
  cleanup();
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
  useAgentPermissionStore.getState().resetAll();
  useAiSettingsStore.setState({
    providers: [provider],
    defaultProviderId: provider.id,
    contextLines: 200,
    agentPermissionMode: 'autoApproveReadOnly',
    agentExecutionSurface: 'direct',
    agentBusyPreference: 'queue',
    agentSandboxEnabled: false,
  });
  useTerminalStore.setState({ sessions: [], activeSessionId: null });
  useLlmRoutesStore.setState({ snapshot: undefined, status: 'idle', error: undefined, modelsByRoute: {} });
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

it.each(['cancelled', 'failed', 'completed'] as const)('allows follow-up input in an unarchived %s root conversation', async status => {
  connectedTerminal();
  const base = runningAgentView();
  const view: AiSessionView = { ...base, status, summary: { ...base.summary, status },
    snapshot: { kind: 'agent', value: { ...base.snapshot.value, status, ended: true } } };
  const agent = adapter({
    open: vi.fn(async () => view),
    submit: vi.fn(async (sessionId, input) => ({ sessionId: sessionId!, clientOperationId: input.clientOperationId, mode: input.mode })),
  });
  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  act(() => result.current.openSession(view.summary));
  await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
  expect(result.current.composer.terminal).toBe(false);
  act(() => result.current.setDraft('continue with these changes'));
  act(() => result.current.submit('keyboard'));
  await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(view.summary.id, expect.objectContaining({ content: 'continue with these changes', mode: 'nextTurn' })));
});

it('continues through normal composer input after its step budget boundary', async () => {
  connectedTerminal();
  const base = runningAgentView();
  const events = agentSessionBaselineScenarios.hello.events.map((event) => (
    event.type === 'turn/end'
      ? { ...event, data: { reason: 'stepBudgetReached: maximum 128 Steps per Turn' } }
      : event
  ));
  const view: AiSessionView = {
    ...base,
    status: 'idle',
    summary: { ...base.summary, status: 'idle' },
    snapshot: {
      kind: 'agent',
      value: { ...base.snapshot.value, status: 'idle' },
    },
    nodes: projectAgentChatNodes(events),
  };
  const agent = adapter({
    open: vi.fn(async () => view),
    submit: vi.fn(async (sessionId, input) => ({
      sessionId: sessionId!, clientOperationId: input.clientOperationId, mode: input.mode,
    })),
  });
  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  act(() => result.current.openSession(view.summary));
  await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));

  act(() => result.current.setDraft('Continue from the saved progress'));
  act(() => result.current.submit('keyboard'));

  await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(
    view.summary.id,
    expect.objectContaining({
      content: 'Continue from the saved progress',
      mode: 'nextTurn',
    }),
  ));
});

it('does not show a manual continuation button after the model output limit', async () => {
  connectedTerminal();
  const base = runningAgentView();
  const events = agentSessionBaselineScenarios.hello.events.map((event) => (
    event.type === 'turn/end'
      ? { ...event, data: { reason: 'outputLimit: AI provider reached its output token limit' } }
      : event
  ));
  const view: AiSessionView = {
    ...base,
    status: 'failed',
    summary: { ...base.summary, status: 'failed' },
    snapshot: {
      kind: 'agent',
      value: { ...base.snapshot.value, status: 'failed', ended: true },
    },
    nodes: projectAgentChatNodes(events),
  };

  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [view.summary] })),
    open: vi.fn(async () => view),
    submit: vi.fn(async (sessionId, input) => ({
      sessionId: sessionId!, clientOperationId: input.clientOperationId, mode: input.mode,
    })),
  });

  render(<AiWorkspaceController scope="terminal" adapter={agent} />);
  await waitFor(() => expect(agent.open).toHaveBeenCalledWith(view.summary.id));

  expect(screen.queryByRole('button', { name: 'Continue generating' })).not.toBeInTheDocument();
  expect(agent.submit).not.toHaveBeenCalled();
});

describe('session archive', () => {
  it('localizes a runtime rejection, refreshes stale rows, and suppresses duplicate requests', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    const summary = { ...runningAgentView().summary, status: 'idle' as const };
    let rejectArchive!: (reason: Error) => void;
    const agent = adapter({
      archive: vi.fn(() => new Promise<void>((_resolve, reject) => { rejectArchive = reject; })),
      list: vi.fn(async () => ({ sessions: [{ ...summary, status: 'running' as const }] })),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    act(() => {
      result.current.archiveSession(summary);
      result.current.archiveSession(summary);
    });
    expect(agent.archive).toHaveBeenCalledTimes(1);
    await act(async () => rejectArchive(new Error('AGENT_SESSION_ARCHIVE_BUSY')));
    await waitFor(() => expect(result.current.archivingSessionId).toBeNull());
    expect(result.current.sessionsError).toContain('请先停止会话或等待处理完成后再归档');
    expect(result.current.sessions[0].status).toBe('running');
    act(() => result.current.archiveSession(summary));
    expect(agent.archive).toHaveBeenCalledTimes(1);
    expect(agent.stop).not.toHaveBeenCalled();
  });

  it('archives an idle session once and refreshes the history after success', async () => {
    const summary = { ...runningAgentView().summary, status: 'idle' as const };
    const agent = adapter({ list: vi.fn(async () => ({ sessions: [{ ...summary, archived: true }] })) });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    act(() => result.current.archiveSession(summary));
    await waitFor(() => expect(result.current.sessions[0]?.archived).toBe(true));
    expect(result.current.sessionsError).toBeNull();
    expect(agent.archive).toHaveBeenCalledWith(summary.id);
    expect(agent.stop).not.toHaveBeenCalled();
  });
});

describe('archived session deletion', () => {
  it('deletes an archived session once and removes it from history', async () => {
    const summary = { ...runningAgentView().summary, status: 'completed' as const, archived: true };
    let resolveDelete!: () => void;
    const agent = adapter({
      delete: vi.fn(() => new Promise<void>((resolve) => { resolveDelete = resolve; })),
      list: vi.fn(async () => ({ sessions: [] })),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await act(async () => result.current.refreshSessions());
    act(() => {
      result.current.deleteSession(summary);
      result.current.deleteSession(summary);
    });
    expect(agent.delete).toHaveBeenCalledTimes(1);
    expect(result.current.deletingSessionId).toBe(summary.id);

    await act(async () => resolveDelete());
    await waitFor(() => expect(result.current.deletingSessionId).toBeNull());
    expect(result.current.sessions).toEqual([]);
    expect(result.current.sessionsError).toBeNull();
  });

  it('rejects deletion requests for unarchived sessions in the controller', () => {
    const summary = { ...runningAgentView().summary, status: 'completed' as const, archived: false };
    const agent = adapter();
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    act(() => result.current.deleteSession(summary));
    expect(agent.delete).not.toHaveBeenCalled();
  });
});

it('does not mount an empty image addon for stale image errors', () => {
  connectedTerminal();
  const imageDraft = vi.spyOn(imageDraftModule, 'useImageDraft').mockReturnValue({
    owner: 'test', draft: { owner: 'test', revision: 1, text: '', images: [] },
    pendingFiles: [], busy: false, submittedOperationId: undefined, locked: false, error: 'IMAGE_CANCELLED',
    send: vi.fn(), detach: async () => null, reportError: vi.fn(), add: vi.fn(), remove: vi.fn(), replace: vi.fn(), cancel: vi.fn(),
  });
  try {
    const { container } = render(<AiWorkspaceController scope="terminal" adapter={adapter()} />);
    expect(screen.queryByTestId('image-draft')).not.toBeInTheDocument();
    expect(container.querySelector('.ai-image-draft-addon')).toBeNull();
  } finally {
    cleanup();
    imageDraft.mockRestore();
  }
});

it.each(['', ' \n\t '])('routes image-only text %j through image submission', async draft => {
  connectedTerminal();
  const send = vi.fn(async () => null), reportError = vi.fn();
  const imageDraft = vi.spyOn(imageDraftModule, 'useImageDraft').mockReturnValue({
    owner: 'test', draft: { owner: 'test', revision: 1, text: draft,
      images: [{ name: 'fixture.png', mediaType: 'image/png', data: 'aGVsbG8=' }] },
    pendingFiles: [], busy: false, submittedOperationId: undefined, locked: false, error: null,
    send: async () => {}, detach: send, reportError, add: vi.fn(), remove: vi.fn(), replace: vi.fn(), cancel: vi.fn(),
  });
  const vision = vi.spyOn(visionContract, 'requireVision').mockImplementation(() => undefined);
  try {
    const view = runningAgentView();
    const agent = adapter({ list: vi.fn(async () => ({ sessions: [view.summary] })), open: vi.fn(async () => view) });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
    act(() => result.current.setDraft(draft));
    act(() => result.current.submit('primary'));
    expect(send).toHaveBeenCalledOnce();
    expect(reportError).not.toHaveBeenCalled();
    expect(agent.stop).not.toHaveBeenCalled();
  } finally {
    imageDraft.mockRestore(); vision.mockRestore();
  }
});

it('uses the RouteStore global selection regardless of browser fixture state', () => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  setNativeRoute('route-default', 'route-model', 7);
  useAiSettingsStore.setState({ providers: [provider], defaultProviderId: provider.id });

  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: adapter() }));

  expect(result.current.providerLabel).toBe('RouteStore default');
  expect(result.current.modelLabel).toBe('route-model');
});

it.each([
  ['Win32', false],
  ['MacIntel', true],
] as const)('selects the same local Direct sandbox on %s from the shared preference', async (platform, preview) => {
  const platformSpy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
  const previewSpy = vi.spyOn(tauri, 'isLocalAgentSandboxPreview').mockResolvedValue(preview);
  try {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    connectedLocalTerminal();
    setNativeRoute('route-default', 'route-model', 7);
    useAiSettingsStore.setState({ agentSandboxEnabled: true, agentExecutionSurface: 'boundTerminal' });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: adapter() }));

    await waitFor(() => {
      expect(result.current.sandboxDirectOnly).toBe('local');
      expect(result.current.selectedExecutionSurface).toBe('direct');
      expect(result.current.canSubmitAgent).toBe(true);
    });
    act(() => useAiSettingsStore.setState({ agentSandboxEnabled: false }));
    expect(result.current.sandboxDirectOnly).toBe(preview ? 'local' : undefined);
    expect(result.current.canSubmitAgent).toBe(!preview);
  } finally {
    platformSpy.mockRestore();
    previewSpy.mockRestore();
  }
});

it('selects macNono local Direct sandbox on macOS when the bundled launcher is supported', async () => {
  const platformSpy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const previewSpy = vi.spyOn(tauri, 'isLocalAgentSandboxPreview').mockResolvedValue(false);
  const statusSpy = vi.spyOn(tauri, 'invokeLocalSandboxStatus').mockResolvedValue({
    supported: true,
    kind: 'macNono',
  });
  try {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    connectedLocalTerminal();
    setNativeRoute('route-default', 'route-model', 7);
    useAiSettingsStore.setState({ agentSandboxEnabled: true, agentExecutionSurface: 'boundTerminal' });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: adapter() }));

    await waitFor(() => {
      expect(result.current.sandboxDirectOnly).toBe('local');
      expect(result.current.selectedExecutionSurface).toBe('direct');
      expect(result.current.canSubmitAgent).toBe(true);
    });
    act(() => useAiSettingsStore.setState({ agentSandboxEnabled: false }));
    expect(result.current.sandboxDirectOnly).toBeUndefined();
    expect(result.current.canSubmitAgent).toBe(true);
  } finally {
    platformSpy.mockRestore();
    previewSpy.mockRestore();
    statusSpy.mockRestore();
  }
});

it('gates submission while checking sandbox settings without flashing an availability banner', async () => {
  let resolvePreview!: (value: boolean) => void;
  const previewSpy = vi.spyOn(tauri, 'isLocalAgentSandboxPreview')
    .mockImplementation(() => new Promise<boolean>((resolve) => { resolvePreview = resolve; }));
  try {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    connectedLocalTerminal();
    setNativeRoute('route-default', 'route-model', 7);
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: adapter() }));

    expect(result.current.canSubmitAgent).toBe(false);
    expect(result.current.agentUnavailableReason).toBeNull();

    act(() => resolvePreview(false));
    await waitFor(() => expect(result.current.canSubmitAgent).toBe(true));
    expect(result.current.agentUnavailableReason).toBeNull();
  } finally {
    previewSpy.mockRestore();
  }
});

it('shows an invalid frozen route revision without crashing or falling back', async () => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  connectedTerminal();
  setNativeRoute('route-default', 'route-model', 9);
  const base = runningAgentView();
  const current: AiSessionView = {
    ...base,
    snapshot: {
      ...base.snapshot,
      value: {
        ...base.snapshot.value,
        header: {
          ...base.snapshot.value.header,
          modelSelection: { routeId: 'route-default', modelId: 'route-model', routeRevision: 8 },
        },
      },
    },
  };
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [current.summary] })),
    open: vi.fn(async () => current),
  });

  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  await waitFor(() => expect(result.current.view?.summary.id).toBe(current.summary.id));

  expect(result.current.selectedProvider).toBeUndefined();
  expect(result.current.agentUnavailableReason).toContain('INVALID_MODEL_SELECTION');
  expect(result.current.modelLabel).toBe('route-model');
});

describe('AiWorkspaceController', () => {
  it.each(['terminal', 'roundTrip', 'newSession', 'otherSession'] as const)(
    'keeps the current conversation when an old submission returns after %s navigation', async (destination) => {
      connectedTerminal();
      const first = runningAgentView();
      const second = runningAgentView('agent-session-2', 'terminal-2');
      let release!: (receipt: AiSubmitReceipt) => void;
      const agent = adapter({
        list: vi.fn(async (input) => ({
          sessions: [input.targetId === second.summary.targetId ? second.summary : first.summary],
        })),
        open: vi.fn(async (id) => id === second.summary.id ? second : first),
        submit: vi.fn(() => new Promise<AiSubmitReceipt>((resolve) => { release = resolve; })),
      });
      const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
      await waitFor(() => expect(result.current.view?.summary.id).toBe(first.summary.id));
      act(() => { result.current.setDraft('inspect server A'); result.current.submit('primary'); });
      await waitFor(() => expect(agent.submit).toHaveBeenCalledOnce());
      if (destination === 'newSession') {
        act(() => result.current.newSession());
      } else if (destination === 'otherSession') {
        act(() => result.current.openSession(second.summary));
        await waitFor(() => expect(result.current.view?.summary.id).toBe(second.summary.id));
      } else {
        act(() => connectedTerminal('terminal-2'));
        await waitFor(() => expect(result.current.view?.summary.id).toBe(second.summary.id));
        if (destination === 'roundTrip') {
          act(() => connectedTerminal());
          await waitFor(() => expect(result.current.view?.summary.id).toBe(first.summary.id));
        }
      }
      const expectedSession = result.current.composer.sessionId;
      act(() => result.current.setDraft('draft for the current conversation'));
      const input = vi.mocked(agent.submit).mock.calls[0][1];
      await act(async () => release({
        sessionId: first.summary.id, mode: input.mode, clientOperationId: input.clientOperationId,
      }));
      expect(result.current.composer.sessionId).toBe(expectedSession);
      expect(result.current.view?.summary.id ?? null).toBe(expectedSession);
      expect(result.current.navigation.route).toEqual({ kind: 'conversation', sessionId: expectedSession });
      expect(result.current.composer.draft).toBe('draft for the current conversation');
      if (destination === 'roundTrip') {
        expect(result.current.composer.pendingSubmissions).toEqual([
          expect.objectContaining({ clientOperationId: input.clientOperationId, state: 'accepted' }),
        ]);
      } else expect(result.current.composer.pendingSubmissions).toEqual([]);
      expect(result.current.pendingNodes).toEqual([]);
      if (expectedSession) {
        const callsBeforeSubmit = vi.mocked(agent.submit).mock.calls.length;
        act(() => result.current.submit('primary'));
        if (destination === 'otherSession') {
          expect(result.current.readOnlySession).toBe(true);
          expect(agent.submit).toHaveBeenCalledTimes(callsBeforeSubmit);
        } else {
          await waitFor(() => expect(agent.submit).toHaveBeenLastCalledWith(expectedSession, expect.objectContaining({
            content: 'draft for the current conversation',
          })));
        }
      }
    },
  );

  it.each(['accepted', 'failed'] as const)(
    'isolates a cold submission that is %s after opening a new conversation', async (outcome) => {
      connectedTerminal();
      let release!: (receipt: AiSubmitReceipt) => void;
      let reject!: (error: Error) => void;
      const agent = adapter({
        submit: vi.fn(() => new Promise<AiSubmitReceipt>((resolve, fail) => { release = resolve; reject = fail; })),
      });
      const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
      await waitFor(() => expect(agent.list).toHaveBeenCalledOnce());
      act(() => { result.current.setDraft('old input'); result.current.submit('primary'); });
      await waitFor(() => expect(agent.submit).toHaveBeenCalledOnce());
      act(() => result.current.newSession());
      expect(result.current.composer.phase).toBe('idle');
      expect(result.current.composer.detached).toBeNull();
      expect(result.current.pendingNodes).toEqual([]);
      act(() => result.current.setDraft('new draft'));
      const input = vi.mocked(agent.submit).mock.calls[0][1];
      await act(async () => {
        if (outcome === 'failed') reject(new Error('old request failed'));
        else release({ sessionId: 'late-session', mode: input.mode, clientOperationId: input.clientOperationId });
      });
      expect(result.current.view).toBeNull();
      expect(result.current.composer).toMatchObject({
        sessionId: null, phase: 'idle', draft: 'new draft', lastError: null, pendingSubmissions: [],
      });
      expect(agent.open).not.toHaveBeenCalled();
    },
  );

  it('saves and restores independent new-conversation drafts for each terminal', async () => {
    connectedTerminal();
    const agent = adapter();
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(agent.list).toHaveBeenCalledOnce());
    act(() => result.current.setDraft('server A draft'));
    act(() => connectedTerminal('terminal-2'));
    expect(result.current.composer.draft).toBe('');
    act(() => result.current.setDraft('server B draft'));
    act(() => connectedTerminal());
    expect(result.current.composer.draft).toBe('server A draft');
    act(() => connectedTerminal('terminal-2'));
    expect(result.current.composer.draft).toBe('server B draft');
  });

  it('does not reopen an explicitly selected session in a terminal with no history', async () => {
    connectedTerminal();
    const first = runningAgentView();
    const agent = adapter({
      open: vi.fn(async () => first),
      subscribe: vi.fn((_id, listener) => { listener(first); return () => undefined; }),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(agent.list).toHaveBeenCalledOnce());
    act(() => result.current.openSession(first.summary));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(first.summary.id));
    act(() => result.current.setDraft('session A draft'));
    act(() => connectedTerminal('terminal-2'));
    await waitFor(() => expect(agent.list).toHaveBeenLastCalledWith(expect.objectContaining({ targetId: 'terminal-terminal-2' })));
    expect(agent.open).toHaveBeenCalledOnce();
    expect(result.current.view).toBeNull();
    expect(result.current.composer).toMatchObject({ sessionId: null, draft: '', phase: 'idle' });
  });

  it('shows previous terminal history for the same login without submitting to the old target', async () => {
    connectedTerminal('terminal-new');
    const old = runningAgentView('agent-old', 'terminal-old');
    const agent = adapter({
      list: vi.fn(async (input) => ({ sessions: input.scopeKey === old.summary.scopeKey ? [old.summary] : [] })),
      open: vi.fn(async () => old),
      submit: vi.fn(async () => { throw new Error('old target must stay read-only'); }),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(agent.list).toHaveBeenCalledWith(expect.objectContaining({
      targetId: 'terminal-terminal-new', archived: false,
    })));
    expect(result.current.view).toBeNull();

    act(() => result.current.openSessions());
    await waitFor(() => expect(result.current.sessions.map((session) => session.id)).toEqual(['agent-old']));
    expect(agent.list).toHaveBeenCalledWith(expect.objectContaining({ scopeKey: old.summary.scopeKey }));
    expect(result.current.historyScopeLabel).toBe('tester@example.test:22');

    act(() => result.current.openSession(old.summary));
    await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-old'));
    expect(result.current.readOnlySession).toBe(true);
    expect(result.current.composer.terminal).toBe(true);
    expect(agent.submit).not.toHaveBeenCalled();

    const surface = render(<AiWorkspaceRoot scope="terminal" view={old} readOnlySession
      agentUnavailableReason="This conversation is bound to an earlier terminal connection" />);
    expect(within(surface.container).getByTestId('ai-workspace-composer')).toBeInTheDocument();
    expect(within(surface.container).getByText(/bound to an earlier terminal connection/)).toBeInTheDocument();
  });

  it('keeps every old record visible when a historical message starts a fresh terminal session', async () => {
    connectedTerminal('terminal-new');
    const base = runningAgentView('agent-old', 'terminal-old');
    const nodeBase = { sourceKind: 'agent' as const, sessionId: 'agent-old',
      turnId: 'turn-old', stepId: null, firstSeq: 2, lastSeq: 2,
      timestamp: '2026-09-14T00:00:00Z' };
    const old: AiSessionView = { ...base, nodes: [
      { ...nodeBase, kind: 'userMessage', key: 'user:old', messageId: 'user-old',
        content: 'Explain the deployment result', delivery: 'committed' },
      { ...nodeBase, kind: 'assistantMessage', key: 'assistant:old', messageId: 'assistant-old',
        requestId: null, blocks: [{ type: 'text', text: 'The deployment reached step two' }], state: 'completed' },
    ] };
    const nextBase = runningAgentView('agent-new', 'terminal-new');
    const created: AiSessionView = { ...nextBase,
      status: 'idle', summary: { ...nextBase.summary, status: 'idle' },
      snapshot: { kind: 'agent', value: { ...nextBase.snapshot.value, status: 'idle',
        header: { ...nextBase.snapshot.value.header, continuedFromSessionId: 'agent-old' } } },
    };
    const submit = vi.fn(async (sessionId: string | null, input: Parameters<AiSessionControllerAdapter['submit']>[1]) => ({
      sessionId: sessionId ?? input.create!.request.sessionId,
      mode: input.mode,
      clientOperationId: input.clientOperationId,
    }));
    const agent = adapter({ open: vi.fn(async (id) => id === 'agent-old' ? old : created),
      create: vi.fn(async () => created), submit });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    act(() => result.current.openSession(old.summary));
    await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-old'));
    expect(result.current.historicalContinuationAvailable).toBe(true);

    act(() => { result.current.setDraft('world'); result.current.submit('primary'); });
    await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-new'));
    expect(agent.create).toHaveBeenCalledWith(expect.objectContaining({ request: expect.objectContaining({
      continuedFromSessionId: 'agent-old',
      goal: 'world',
      successCriteria: ['world'],
      target: expect.objectContaining({ sessionId: 'terminal-new' }),
    }) }));
    expect(result.current.view?.nodes.slice(0, 2).map((node) => node.key)).toEqual([
      'history:agent-old:user:old', 'history:agent-old:assistant:old',
    ]);
    expect(result.current.composer.sessionId).toBe('agent-new');
    expect(result.current.composer.draft).toBe('');
    await waitFor(() => expect(submit).toHaveBeenCalledWith('agent-new', expect.objectContaining({
      content: 'world',
    })));
    expect(submit.mock.calls[0][1].content).not.toContain('The deployment reached step two');
    expect(submit).not.toHaveBeenCalledWith('agent-old', expect.anything());
  });

  it('shows the historical composer without an extra continue button or banner', () => {
    const old = runningAgentView('agent-old', 'terminal-old');
    const { container } = render(<AiWorkspaceRoot scope="terminal" view={old} readOnlySession
      historicalContinuationAvailable />);
    expect(screen.getByTestId('ai-workspace-composer')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Continue answering' })).not.toBeInTheDocument();
    expect(container.querySelector('[data-slot="ai-workspace-status-notices"]')).toBeEmptyDOMElement();
  });

  it('sends from the normal historical composer through a new linked session', async () => {
    connectedTerminal('terminal-new');
    const old = runningAgentView('agent-old', 'terminal-old');
    const nextBase = runningAgentView('agent-new', 'terminal-new');
    const created: AiSessionView = { ...nextBase,
      status: 'idle', summary: { ...nextBase.summary, status: 'idle' },
      snapshot: { kind: 'agent', value: { ...nextBase.snapshot.value, status: 'idle',
        header: { ...nextBase.snapshot.value.header, continuedFromSessionId: 'agent-old' } } },
    };
    const submit = vi.fn(async (sessionId: string | null, input: Parameters<AiSessionControllerAdapter['submit']>[1]) => ({
      sessionId: sessionId ?? input.create!.request.sessionId,
      mode: input.mode,
      clientOperationId: input.clientOperationId,
    }));
    const agent = adapter({
      list: vi.fn(async (input) => ({ sessions: input.targetId ? [] : [old.summary] })),
      open: vi.fn(async (id) => id === old.summary.id ? old : created),
      create: vi.fn(async () => created),
      submit,
    });
    const user = userEvent.setup();
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);
    await user.click(screen.getByRole('button', { name: 'Conversation history' }));
    const history = await screen.findByRole('dialog', { name: 'Session history' });
    await user.click(await within(history).findByText('Run checks'));
    const editor = await screen.findByTestId('ai-workspace-composer');
    expect(editor).toHaveAttribute('contenteditable', 'true');
    expect(screen.queryByText(/Sending continues this history in a new conversation/)).not.toBeInTheDocument();
    await user.type(editor, 'Check nginx status now');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(agent.create).toHaveBeenCalledWith(expect.objectContaining({
      request: expect.objectContaining({ continuedFromSessionId: old.summary.id,
        target: expect.objectContaining({ sessionId: 'terminal-new' }) }),
    })));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(created.summary.id,
      expect.objectContaining({ content: 'Check nginx status now' })));
    expect(submit).not.toHaveBeenCalledWith(old.summary.id, expect.anything());
    expect(editor).toHaveTextContent('');
  });

  it('configures a historical continuation before sending without changing the old session', async () => {
    connectedTerminal('terminal-new');
    const old = runningAgentView('agent-old', 'terminal-old');
    const nextBase = runningAgentView('agent-new', 'terminal-new');
    const created: AiSessionView = { ...nextBase,
      status: 'idle', summary: { ...nextBase.summary, status: 'idle' },
      snapshot: { kind: 'agent', value: { ...nextBase.snapshot.value, status: 'idle',
        header: { ...nextBase.snapshot.value.header, continuedFromSessionId: old.summary.id } } },
    };
    const second = { ...provider, id: 'second', model: 'second-model' };
    useAiSettingsStore.setState({ providers: [provider, second], defaultProviderId: provider.id });
    const agent = adapter({
      list: vi.fn(async (input) => ({ sessions: input.targetId ? [] : [old.summary] })),
      open: vi.fn(async (id) => id === old.summary.id ? old : created),
      create: vi.fn(async () => created),
      submit: vi.fn(async (sessionId, input) => ({
        sessionId: sessionId!, mode: input.mode, clientOperationId: input.clientOperationId,
      })),
      selectModel: vi.fn(async () => undefined),
      setPermission: vi.fn(async () => undefined),
      setExecutionSurface: vi.fn(async () => undefined),
    });
    const user = userEvent.setup();
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);
    await user.click(screen.getByRole('button', { name: 'Conversation history' }));
    const history = await screen.findByRole('dialog', { name: 'Session history' });
    await user.click(await within(history).findByText('Run checks'));

    const model = await screen.findByRole('button', { name: /Model selection: model-test/ });
    const permission = screen.getByRole('button', { name: /Permission mode:/ });
    const execution = screen.getByRole('button', { name: /Command execution: Direct/ });
    expect(model).toBeEnabled();
    expect(permission).toBeEnabled();
    expect(execution).toBeEnabled();

    await user.click(model);
    await user.click(await screen.findByRole('menuitem', { name: /Model.*model-test/ }));
    await user.click(screen.getByRole('menuitemradio', { name: 'second-model' }));
    await user.click(permission);
    await user.click(await screen.findByRole('menuitemradio', { name: /^Full access/ }));
    await user.click(await screen.findByRole('button', { name: 'Allow full access' }));
    await user.click(execution);
    await user.click(await screen.findByRole('menuitemradio', { name: 'Visible command' }));

    expect(useAiSettingsStore.getState().defaultProviderId).toBe(second.id);
    expect(useAgentPermissionStore.getState().getMode('terminal-new')).toBe('fullAccess');
    expect(agent.selectModel).not.toHaveBeenCalled();
    expect(agent.setPermission).not.toHaveBeenCalled();
    expect(agent.setExecutionSurface).not.toHaveBeenCalled();

    const editor = screen.getByTestId('ai-workspace-composer');
    await user.type(editor, 'Check the service with these settings');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(agent.create).toHaveBeenCalledWith(expect.objectContaining({
      request: expect.objectContaining({
        continuedFromSessionId: old.summary.id,
        target: expect.objectContaining({ sessionId: 'terminal-new' }),
        permissionMode: 'operator',
        executionSurface: 'boundTerminal',
      }),
    })));
    await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(created.summary.id,
      expect.objectContaining({ provider: expect.objectContaining({ id: second.id, model: second.model }) })));
    expect(agent.selectModel).not.toHaveBeenCalled();
    expect(agent.setPermission).not.toHaveBeenCalled();
    expect(agent.setExecutionSurface).not.toHaveBeenCalled();
  });

  it('allows attaching and sending images in a historical continuation after switching to a vision-capable model', async () => {
    connectedTerminal('terminal-new');
    const sampleImage = { name: 'screenshot.png', mediaType: 'image/png', data: 'aGVsbG8=' };
    const storedDrafts = new Map<string, import('@/lib/ai/image-drafts').ImageDraft>();
    const readSpy = vi.spyOn(tauri, 'invokeReadImageDrafts').mockImplementation(async (input) => (
      input.keys
        .map((key) => storedDrafts.get(key))
        .filter((item): item is import('@/lib/ai/image-drafts').ImageDraft => item !== undefined)
    ));
    const commitSpy = vi.spyOn(tauri, 'invokeCommitImageDrafts').mockImplementation(async (input) => {
      for (const check of input.checks) {
        const current = storedDrafts.get(check.owner)?.revision ?? 0;
        if (current !== check.revision) throw new Error('IMAGE_DRAFT_CONFLICT');
      }
      for (const draft of input.writes) storedDrafts.set(draft.owner, draft);
      for (const key of input.deletes) storedDrafts.delete(key);
    });
    const prepareSpy = vi.spyOn(tauri, 'invokePrepareAgentImages').mockResolvedValue([sampleImage]);
    const textOnlyModel = {
      ...provider,
      id: 'text-only-route',
      model: 'text-only-model',
      modelDefinition: {
        ...routeModel('text-only-route', 'text-only-model'),
        imageInput: 'unsupported' as const,
      },
    };
    const visionModel = {
      ...provider,
      id: 'vision-route',
      model: 'vision-model',
      modelDefinition: {
        ...routeModel('vision-route', 'vision-model'),
        imageInput: 'supported' as const,
        vision: {
          maxRequestImages: 20,
          maxRequestImageBytes: 20_971_520,
          reservedTokensPerImage: 1024,
          imageTokenBudgetPolicy: 'conservative',
        },
      },
    };
    useAiSettingsStore.setState({ providers: [textOnlyModel, visionModel], defaultProviderId: textOnlyModel.id });
    const oldBase = runningAgentView('agent-old', 'terminal-old');
    const old: AiSessionView = {
      ...oldBase,
      snapshot: {
        kind: 'agent',
        value: {
          ...oldBase.snapshot.value,
          header: {
            ...oldBase.snapshot.value.header,
            modelSelection: { routeId: textOnlyModel.id, modelId: textOnlyModel.model },
          },
        },
      },
    };
    const nextBase = runningAgentView('agent-new', 'terminal-new');
    const created: AiSessionView = {
      ...nextBase,
      status: 'idle',
      summary: { ...nextBase.summary, status: 'idle' },
      snapshot: {
        kind: 'agent',
        value: {
          ...nextBase.snapshot.value,
          status: 'idle',
          header: {
            ...nextBase.snapshot.value.header,
            continuedFromSessionId: old.summary.id,
          },
        },
      },
    };
    const submit = vi.fn(async (sessionId: string | null, input: Parameters<AiSessionControllerAdapter['submit']>[1]) => ({
      sessionId: sessionId!,
      mode: input.mode,
      clientOperationId: input.clientOperationId,
    }));
    const agent = adapter({
      list: vi.fn(async (input) => ({ sessions: input.targetId ? [] : [old.summary] })),
      open: vi.fn(async (id) => (id === old.summary.id ? old : created)),
      create: vi.fn(async () => created),
      submit,
    });

    try {
      const user = userEvent.setup();
      render(<AiWorkspaceController scope="terminal" adapter={agent} />);
      await user.click(screen.getByRole('button', { name: 'Conversation history' }));
      const history = await screen.findByRole('dialog', { name: 'Session history' });
      await user.click(await within(history).findByText('Run checks'));
      const editor = await screen.findByTestId('ai-workspace-composer');

      // Paste an image into the historical conversation composer; it must attach instead of failing with model error.
      const imageFile = new File(['hello'], 'screenshot.png', { type: 'image/png' });
      fireEvent.paste(editor, { clipboardData: { files: [imageFile], items: [] } });
      await waitFor(() => expect(prepareSpy).toHaveBeenCalledOnce());
      await waitFor(() => expect(screen.getByRole('button', { name: 'Remove image screenshot.png' })).toBeVisible());

      // Sending while a non-vision model is selected fails preflight without creating an orphaned continuation.
      await user.click(screen.getByRole('button', { name: 'Send' }));
      await waitFor(() => expect(agent.create).not.toHaveBeenCalled());
      expect(submit).not.toHaveBeenCalled();

      // Switch to the vision-capable model in the historical composer and send the image-only message.
      const modelButton = screen.getByRole('button', { name: /Model selection: text-only-model/ });
      await user.click(modelButton);
      await user.click(await screen.findByRole('menuitem', { name: /Model.*text-only-model/ }));
      await user.click(screen.getByRole('menuitemradio', { name: 'vision-model' }));

      await user.click(screen.getByRole('button', { name: 'Send' }));
      await waitFor(() => expect(agent.create).toHaveBeenCalledWith(expect.objectContaining({
        request: expect.objectContaining({
          continuedFromSessionId: old.summary.id,
          target: expect.objectContaining({ sessionId: 'terminal-new' }),
        }),
      })));
      await waitFor(() => expect(submit).toHaveBeenCalledWith(created.summary.id, expect.objectContaining({
        content: '',
        images: [sampleImage],
        provider: expect.objectContaining({ id: visionModel.id, model: visionModel.model }),
      })));
      expect(submit).not.toHaveBeenCalledWith(old.summary.id, expect.anything());
    } finally {
      readSpy.mockRestore();
      commitSpy.mockRestore();
      prepareSpy.mockRestore();
    }
  });

  it('snapshots submitted text, preserves newer edits, and assigns detached recovery to the created continuation session', async () => {
    connectedTerminal('terminal-new');
    const sampleImage = { name: 'screenshot.png', mediaType: 'image/png', data: 'aGVsbG8=' };
    const storedDrafts = new Map<string, import('@/lib/ai/image-drafts').ImageDraft>();
    const committedOriginOwners: (string | undefined)[] = [];
    const readSpy = vi.spyOn(tauri, 'invokeReadImageDrafts').mockImplementation(async (input) => (
      input.keys
        .map((key) => storedDrafts.get(key))
        .filter((item): item is import('@/lib/ai/image-drafts').ImageDraft => item !== undefined)
    ));
    const commitSpy = vi.spyOn(tauri, 'invokeCommitImageDrafts').mockImplementation(async (input) => {
      for (const check of input.checks) {
        const current = storedDrafts.get(check.owner)?.revision ?? 0;
        if (current !== check.revision) throw new Error('IMAGE_DRAFT_CONFLICT');
      }
      for (const draft of input.writes) {
        if (draft.owner.startsWith('submission:')) committedOriginOwners.push(draft.originOwner);
        storedDrafts.set(draft.owner, draft);
      }
      for (const key of input.deletes) storedDrafts.delete(key);
    });
    const prepareSpy = vi.spyOn(tauri, 'invokePrepareAgentImages').mockResolvedValue([sampleImage]);
    const visionModel = {
      ...provider,
      id: 'vision-route',
      model: 'vision-model',
      modelDefinition: {
        ...routeModel('vision-route', 'vision-model'),
        imageInput: 'supported' as const,
        vision: {
          maxRequestImages: 20,
          maxRequestImageBytes: 20_971_520,
          reservedTokensPerImage: 1024,
          imageTokenBudgetPolicy: 'conservative',
        },
      },
    };
    useAiSettingsStore.setState({ providers: [visionModel], defaultProviderId: visionModel.id });
    const old = runningAgentView('agent-old', 'terminal-old');
    const nextBase = runningAgentView('agent-new', 'terminal-new');
    const created: AiSessionView = {
      ...nextBase,
      status: 'idle',
      summary: { ...nextBase.summary, status: 'idle' },
      snapshot: {
        kind: 'agent',
        value: {
          ...nextBase.snapshot.value,
          status: 'idle',
          header: { ...nextBase.snapshot.value.header, continuedFromSessionId: old.summary.id },
        },
      },
    };
    let resolveCreate!: (value: AiSessionView) => void;
    const createPromise = new Promise<AiSessionView>((resolve) => { resolveCreate = resolve; });
    const submit = vi.fn(async (sessionId: string | null, input: Parameters<AiSessionControllerAdapter['submit']>[1]) => ({
      sessionId: sessionId!,
      mode: input.mode,
      clientOperationId: input.clientOperationId,
    }));
    const agent = adapter({
      open: vi.fn(async (id) => (id === old.summary.id ? old : created)),
      create: vi.fn(() => createPromise),
      submit,
    });

    try {
      const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
      act(() => result.current.openSession(old.summary));
      await waitFor(() => expect(result.current.view?.summary.id).toBe(old.summary.id));
      act(() => result.current.setDraft('initial message'));
      await act(async () => {
        await result.current.imageDraft.add([new File(['hello'], 'screenshot.png', { type: 'image/png' })]);
      });
      await waitFor(() => expect(result.current.imageDraft.draft?.images).toHaveLength(1));

      act(() => result.current.submit('primary'));
      await waitFor(() => expect(agent.create).toHaveBeenCalledOnce());

      // Edit draft while create() is still pending; the continuation must send the snapshot text
      // and keep the later edit in the new composer.
      act(() => result.current.setDraft('next message draft'));
      await act(async () => { resolveCreate(created); });

      await waitFor(() => expect(submit).toHaveBeenCalledWith(created.summary.id, expect.objectContaining({
        content: 'initial message',
        images: [sampleImage],
      })));
      expect(result.current.view?.summary.id).toBe(created.summary.id);
      expect(result.current.composer.draft).toBe('next message draft');
      expect(committedOriginOwners).toEqual(['agent:agent-new']);
    } finally {
      readSpy.mockRestore();
      commitSpy.mockRestore();
      prepareSpy.mockRestore();
    }
  });

  it('aborts an in-flight historical image continuation when cancelled during create', async () => {
    connectedTerminal('terminal-new');
    const sampleImage = { name: 'screenshot.png', mediaType: 'image/png', data: 'aGVsbG8=' };
    const storedDrafts = new Map<string, import('@/lib/ai/image-drafts').ImageDraft>();
    const readSpy = vi.spyOn(tauri, 'invokeReadImageDrafts').mockImplementation(async (input) => (
      input.keys
        .map((key) => storedDrafts.get(key))
        .filter((item): item is import('@/lib/ai/image-drafts').ImageDraft => item !== undefined)
    ));
    const commitSpy = vi.spyOn(tauri, 'invokeCommitImageDrafts').mockImplementation(async (input) => {
      for (const check of input.checks) {
        const current = storedDrafts.get(check.owner)?.revision ?? 0;
        if (current !== check.revision) throw new Error('IMAGE_DRAFT_CONFLICT');
      }
      for (const draft of input.writes) storedDrafts.set(draft.owner, draft);
      for (const key of input.deletes) storedDrafts.delete(key);
    });
    const prepareSpy = vi.spyOn(tauri, 'invokePrepareAgentImages').mockResolvedValue([sampleImage]);
    const visionModel = {
      ...provider,
      id: 'vision-route',
      model: 'vision-model',
      modelDefinition: {
        ...routeModel('vision-route', 'vision-model'),
        imageInput: 'supported' as const,
        vision: {
          maxRequestImages: 20,
          maxRequestImageBytes: 20_971_520,
          reservedTokensPerImage: 1024,
          imageTokenBudgetPolicy: 'conservative',
        },
      },
    };
    useAiSettingsStore.setState({ providers: [visionModel], defaultProviderId: visionModel.id });
    const old = runningAgentView('agent-old', 'terminal-old');
    const created = runningAgentView('agent-new', 'terminal-new');
    let resolveCreate!: (value: AiSessionView) => void;
    const createPromise = new Promise<AiSessionView>((resolve) => { resolveCreate = resolve; });
    const submit = vi.fn();
    const agent = adapter({
      open: vi.fn(async (id) => (id === old.summary.id ? old : created)),
      create: vi.fn(() => createPromise),
      submit,
    });

    try {
      const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
      act(() => result.current.openSession(old.summary));
      await waitFor(() => expect(result.current.view?.summary.id).toBe(old.summary.id));
      await act(async () => {
        await result.current.imageDraft.add([new File(['hello'], 'screenshot.png', { type: 'image/png' })]);
      });
      await waitFor(() => expect(result.current.imageDraft.draft?.images).toHaveLength(1));

      act(() => result.current.submit('primary'));
      await waitFor(() => expect(agent.create).toHaveBeenCalledOnce());
      expect(result.current.imageDraft.busy).toBe(true);

      await act(async () => { await result.current.imageDraft.cancel(); });
      expect(result.current.imageDraft.busy).toBe(false);

      await act(async () => { resolveCreate(created); });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(submit).not.toHaveBeenCalled();
      expect(result.current.view?.summary.id).toBe(old.summary.id);
      expect(result.current.imageDraft.draft?.images).toEqual([sampleImage]);
      expect(result.current.imageDraft.locked).toBe(false);
    } finally {
      readSpy.mockRestore();
      commitSpy.mockRestore();
      prepareSpy.mockRestore();
    }
  });

  it('keeps a historical draft when creating the continuation fails', async () => {
    connectedTerminal('terminal-new');
    const old = runningAgentView('agent-old', 'terminal-old');
    const agent = adapter({
      open: vi.fn(async () => old),
      create: vi.fn(async () => { throw new Error('Could not create continuation'); }),
      submit: vi.fn(async () => { throw new Error('old target must not receive input'); }),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    act(() => result.current.openSession(old.summary));
    await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-old'));
    act(() => { result.current.setDraft('Check current nginx status'); result.current.submit('primary'); });
    await waitFor(() => expect(result.current.historicalContinuationError).toBe('Could not create continuation'));
    expect(result.current.view?.summary.id).toBe('agent-old');
    expect(result.current.composer.draft).toBe('Check current nginx status');
    expect(agent.submit).not.toHaveBeenCalled();
  });

  it('preserves newer typing while a historical continuation is being created', async () => {
    connectedTerminal('terminal-new');
    const old = runningAgentView('agent-old', 'terminal-old');
    const nextBase = runningAgentView('agent-new', 'terminal-new');
    const created: AiSessionView = { ...nextBase,
      status: 'idle', summary: { ...nextBase.summary, status: 'idle' },
      snapshot: { kind: 'agent', value: { ...nextBase.snapshot.value, status: 'idle',
        header: { ...nextBase.snapshot.value.header, continuedFromSessionId: old.summary.id } } },
    };
    let resolveCreate!: (view: AiSessionView) => void;
    const submit = vi.fn(async (sessionId: string | null, input: Parameters<AiSessionControllerAdapter['submit']>[1]) => ({
      sessionId: sessionId!, mode: input.mode, clientOperationId: input.clientOperationId,
    }));
    const agent = adapter({
      open: vi.fn(async (id) => id === old.summary.id ? old : created),
      create: vi.fn(() => new Promise<AiSessionView>((resolve) => { resolveCreate = resolve; })),
      submit,
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    act(() => result.current.openSession(old.summary));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(old.summary.id));
    act(() => { result.current.setDraft('First message'); result.current.submit('primary'); });
    await waitFor(() => expect(agent.create).toHaveBeenCalledOnce());
    act(() => result.current.setDraft('A newer unsent draft'));
    await act(async () => resolveCreate(created));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(created.summary.id,
      expect.objectContaining({ content: 'First message' })));
    expect(result.current.composer.draft).toBe('A newer unsent draft');
  });

  it('reloads every ancestor transcript when a continued conversation is reopened', async () => {
    connectedTerminal('terminal-3');
    const historyView = (id: string, terminalId: string, sourceId: string | undefined,
      text: string): AiSessionView => {
      const base = runningAgentView(id, terminalId);
      return { ...base,
        status: 'idle', summary: { ...base.summary, status: 'idle' },
        snapshot: { kind: 'agent', value: { ...base.snapshot.value, status: 'idle',
          header: { ...base.snapshot.value.header, ...(sourceId ? { continuedFromSessionId: sourceId } : {}) },
        } },
        nodes: [{ kind: 'userMessage', key: `user:${id}`, sourceKind: 'agent', sessionId: id,
          turnId: `turn:${id}`, stepId: null, firstSeq: 2, lastSeq: 2,
          timestamp: '2026-09-14T00:00:00Z', messageId: `message:${id}`, content: text,
          delivery: 'committed' }],
      };
    };
    const first = historyView('agent-first', 'terminal-1', undefined, 'First record');
    const second = historyView('agent-second', 'terminal-2', first.summary.id, 'Second record');
    const third = historyView('agent-third', 'terminal-3', second.summary.id, 'Third record');
    const views = new Map([first, second, third].map((item) => [item.summary.id, item]));
    const agent = adapter({ open: vi.fn(async (id) => views.get(id)!) });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    act(() => result.current.openSession(third.summary));
    await waitFor(() => expect(result.current.view?.nodes.map((node) => node.key)).toEqual([
      'history:agent-first:user:agent-first',
      'history:agent-second:user:agent-second',
      'user:agent-third',
    ]));
    expect(result.current.composer.draft).toBe('');
    expect(result.current.readOnlySession).toBe(false);
  });

  it('does not show a reconnect continuation button for an old failed Session', () => {
    const base = runningAgentView('agent-old', 'terminal-old');
    const failed: AiSessionView = {
      ...base,
      status: 'failed',
      summary: { ...base.summary, status: 'failed' },
      snapshot: { kind: 'agent', value: { ...base.snapshot.value, status: 'failed', ended: true } },
    };
    render(<AiWorkspaceRoot scope="terminal" view={failed} readOnlySession />);
    expect(screen.queryByRole('button', { name: 'Verify and continue' })).toBeNull();
  });

  it('renews the subscription when history selects the current session again', async () => {
    connectedTerminal();
    const view = runningAgentView();
    const listeners: ((value: AiSessionView) => void)[] = [];
    let finishRefresh!: (next: AiSessionView) => void;
    const agent = adapter({
      open: vi.fn().mockResolvedValueOnce(view).mockImplementationOnce(() => new Promise<AiSessionView>((resolve) => {
        finishRefresh = resolve;
      })),
      subscribe: vi.fn((_id, listener) => { listeners.push(listener); return () => undefined; }),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(agent.list).toHaveBeenCalledOnce());
    act(() => result.current.openSession(view.summary));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
    act(() => result.current.setDraft('keep this draft'));
    act(() => result.current.openSession(view.summary));
    await waitFor(() => expect(agent.subscribe).toHaveBeenCalledTimes(2));
    expect(result.current.view?.summary.id).toBe(view.summary.id);
    await waitFor(() => expect(result.current.view?.throughSeq).toBe(10));
    expect(result.current.composer.draft).toBe('keep this draft');
    act(() => listeners[0]({ ...view, throughSeq: 999 }));
    expect(result.current.view?.throughSeq).toBe(10);
    await act(async () => finishRefresh(view));
    act(() => listeners[1]({ ...view, throughSeq: 20 }));
    expect(result.current.view?.throughSeq).toBe(20);
  });

  it('retains the selected history session identity while its transcript is loading', async () => {
    const first = runningAgentView('ask-workbench-1', 'workbench-ai');
    const second = runningAgentView('ask-workbench-2', 'workbench-ai');
    let finishOpen!: (next: AiSessionView) => void;
    const agent = adapter({
      open: vi.fn().mockResolvedValueOnce(first).mockImplementationOnce(() => new Promise<AiSessionView>((resolve) => {
        finishOpen = resolve;
      })),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'workbench', adapter: agent }));
    act(() => result.current.openSession(first.summary));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(first.summary.id));

    act(() => result.current.openSession(second.summary));
    expect(result.current.view).toBeNull();
    expect(result.current.composer).toMatchObject({ sessionId: second.summary.id, runtimeStatus: second.status });
    expect(result.current.navigation.route).toEqual({ kind: 'conversation', sessionId: second.summary.id });

    await act(async () => finishOpen(second));
    expect(result.current.view?.summary.id).toBe(second.summary.id);
  });

  it('keeps Workbench and terminal drafts separate', async () => {
    connectedTerminal();
    const agent = adapter();
    const { result, rerender } = renderHook(({ scope }: { scope: 'terminal' | 'workbench' }) => (
      useAiSessionController({ scope, adapter: agent })
    ), { initialProps: { scope: 'terminal' } });
    await waitFor(() => expect(agent.list).toHaveBeenCalledOnce());
    act(() => result.current.setDraft('terminal draft'));
    rerender({ scope: 'workbench' });
    expect(result.current.composer.draft).toBe('');
    rerender({ scope: 'terminal' });
    expect(result.current.composer.draft).toBe('terminal draft');
  });

  it('moves a saved new-conversation draft into its created session without losing newer typing', async () => {
    connectedTerminal();
    const view = runningAgentView();
    let release!: (receipt: AiSubmitReceipt) => void;
    const agent = adapter({
      open: vi.fn(async () => view),
      submit: vi.fn(() => new Promise<AiSubmitReceipt>((resolve) => { release = resolve; })),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(agent.list).toHaveBeenCalledOnce());
    act(() => result.current.setDraft('saved prompt'));
    act(() => connectedTerminal('terminal-2'));
    act(() => connectedTerminal());
    expect(result.current.composer.draft).toBe('saved prompt');
    act(() => result.current.submit('primary'));
    await waitFor(() => expect(agent.submit).toHaveBeenCalledOnce());
    act(() => result.current.setDraft('newer unsent text'));
    const input = vi.mocked(agent.submit).mock.calls[0][1];
    await act(async () => release({
      sessionId: view.summary.id, mode: input.mode, clientOperationId: input.clientOperationId,
    }));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
    expect(result.current.composer.draft).toBe('newer unsent text');
    act(() => result.current.newSession());
    expect(result.current.composer.draft).toBe('');
    act(() => result.current.openSession(view.summary));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
    expect(result.current.composer.draft).toBe('newer unsent text');
  });

  it('restores saved session drafts when terminal history opens automatically', async () => {
    connectedTerminal();
    const first = runningAgentView();
    const second = runningAgentView('agent-session-2', 'terminal-2');
    const agent = adapter({
      list: vi.fn(async (input) => ({ sessions: [input.targetId === second.summary.targetId ? second.summary : first.summary] })),
      open: vi.fn(async (id) => id === second.summary.id ? second : first),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(first.summary.id));
    act(() => result.current.setDraft('session A draft'));
    act(() => connectedTerminal('terminal-2'));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(second.summary.id));
    expect(result.current.composer.draft).toBe('');
    act(() => result.current.setDraft('session B draft'));
    act(() => connectedTerminal());
    await waitFor(() => expect(result.current.view?.summary.id).toBe(first.summary.id));
    expect(result.current.composer.draft).toBe('session A draft');
    act(() => connectedTerminal('terminal-2'));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(second.summary.id));
    expect(result.current.composer.draft).toBe('session B draft');
  });

  it('remembers reading positions for navigation without rerendering on scroll', async () => {
    connectedTerminal();
    const view = runningAgentView();
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
      subscribe: vi.fn((_id, listener) => { listener(view); return () => {}; }),
    });
    const renders = vi.fn();
    const { result } = renderHook(() => {
      renders();
      return useAiSessionController({ scope: 'terminal', adapter: agent });
    });
    await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
    const count = renders.mock.calls.length;
    const anchor = { nodeKey: 'node-250', offset: -50, scrollTop: 25_050 };
    act(() => {
      for (let index = 0; index < 60; index += 1) {
        result.current.saveScrollAnchor({ ...anchor, scrollTop: index * 100 });
      }
      result.current.saveScrollAnchor(anchor);
    });
    expect(renders).toHaveBeenCalledTimes(count);

    act(() => result.current.openSessions());
    await waitFor(() => expect(result.current.navigation.route.kind).toBe('sessions'));
    act(() => result.current.back());
    expect(result.current.navigation.scrollAnchorBySession[`agent:${view.summary.id}`]).toEqual(anchor);
  });

  it('runs Workbench as a target-isolated Ask conversation without terminal capabilities', async () => {
    const agent = adapter({
      submit: vi.fn(async (_sessionId, input) => ({
        sessionId: 'ask-workbench-created',
        clientOperationId: input.clientOperationId,
        mode: input.mode,
      })),
    });
    render(<AiWorkspaceController scope="workbench" adapter={agent} />);

    expect(screen.queryByRole('status', { name: 'Agent is unavailable' })).toBeNull();
    expect(screen.getByRole('textbox')).toHaveAttribute('contenteditable', 'true');
    expect(document.querySelector('[data-ai-mode="ask"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Ask & Workbench' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add file or folder' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeVisible();

    await userEvent.setup().type(screen.getByRole('textbox'), 'Explain SSH keepalives');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(null, expect.objectContaining({
      create: expect.objectContaining({
        request: expect.objectContaining({
          target: expect.objectContaining({ targetId: 'workbench-ai' }),
          capabilityScope: {
            toolNames: ['ask_user_question'],
            effects: ['none'],
            targetIds: ['workbench-ai'],
          },
        }),
      }),
    })));
  });

  it('requires the active terminal to remain connected before accepting Agent input', async () => {
    connectedTerminal();
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => (
        session.sessionId === 'terminal-1' ? { ...session, status: 'disconnected' } : session
      )),
    }));
    const agent = adapter();
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    expect(await screen.findByRole('status', { name: 'Agent is unavailable' }))
      .toHaveTextContent(t('agent.availability.terminalDisconnected'));
    expect(screen.getByRole('button', { name: t('ai.workspace.status.reconnect') })).toBeEnabled();
    expect(screen.getByRole('textbox')).toHaveAttribute('contenteditable', 'true');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(agent.submit).not.toHaveBeenCalled();
  });

  it('does not leak the disconnected notice into another connected terminal tab when switching tabs', async () => {
    useTerminalStore.setState({
      activeSessionId: 'terminal-disconnected',
      sessions: [
        {
          sessionId: 'terminal-disconnected',
          title: '175.178.66.45',
          host: '175.178.66.45',
          port: 22,
          username: 'root',
          status: 'disconnected',
          integrationState: 'unavailable',
          promptReady: false,
        },
        {
          sessionId: 'terminal-connected',
          title: 'pwsh',
          host: 'local',
          port: 0,
          username: 'local',
          status: 'connected',
          integrationState: 'ready',
          promptReady: true,
        },
      ],
    });
    const agent = adapter();
    const { container } = render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    expect(await screen.findByRole('status', { name: 'Agent is unavailable' }))
      .toHaveTextContent(t('agent.availability.terminalDisconnected'));

    // Switch from the disconnected tab to the connected tab: the old notice must disappear
    // immediately without leaving an inert/aria-hidden exit-transition snapshot behind.
    act(() => {
      useTerminalStore.setState({ activeSessionId: 'terminal-connected' });
    });

    const statusNotices = container.querySelector<HTMLElement>('[data-slot="ai-workspace-status-notices"]')!;
    expect(statusNotices.querySelector('[data-slot="ai-notice-transition"]')).toBeNull();
    expect(statusNotices).toBeEmptyDOMElement();
    expect(screen.queryByText(t('agent.availability.terminalDisconnected'))).toBeNull();

    // Switch back to the disconnected tab: the notice renders open immediately without replaying entrance.
    act(() => {
      useTerminalStore.setState({ activeSessionId: 'terminal-disconnected' });
    });

    await waitFor(() => {
      const panel = statusNotices.querySelector<HTMLElement>('[data-slot="ai-notice-transition"]');
      expect(panel).not.toBeNull();
      expect(panel).toHaveAttribute('data-open');
      expect(within(statusNotices).getByText(t('agent.availability.terminalDisconnected'))).toBeVisible();
    });
  });

  it('keeps contextSettling true while explicitly opening an uncached workbench session', async () => {
    const targetView = runningAgentView('ask-workbench-target', 'workbench-ai');
    let resolveOpen!: (view: AiSessionView) => void;
    const openPromise = new Promise<AiSessionView>((resolve) => {
      resolveOpen = resolve;
    });
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [targetView.summary] })),
      open: vi.fn(() => openPromise),
      subscribe: vi.fn(() => () => undefined),
    });

    const { result } = renderHook(() => useAiSessionController({
      scope: 'workbench',
      adapter: agent,
      active: true,
    }));

    await waitFor(() => {
      expect(result.current.sessions).toHaveLength(1);
    });

    act(() => {
      result.current.openSession(targetView.summary);
    });
    expect(result.current.contextSettling).toBe(true);

    await act(async () => {
      resolveOpen(targetView);
      await openPromise;
    });

    await waitFor(() => {
      expect(result.current.view?.summary.id).toBe(targetView.summary.id);
      expect(result.current.contextSettling).toBe(false);
    });
  });

  it('keeps history errors informational and uses the existing history refresh control', async () => {
    const agent = adapter({
      list: vi.fn()
        .mockResolvedValueOnce({ sessions: [] })
        .mockRejectedValueOnce(new Error('Agent history unavailable'))
        .mockResolvedValueOnce({ sessions: [runningAgentView('ask-workbench-1', 'workbench-ai').summary] }),
    });
    render(<AiWorkspaceController scope="workbench" adapter={agent} />);

    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    const history = await screen.findByRole('dialog', { name: 'Session history' });
    expect(await within(history).findByRole('alert')).toHaveTextContent('Agent history unavailable');
    expect(within(history).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(within(await within(history).findByRole('alert')).queryByRole('button')).toBeNull();
    fireEvent.click(within(history).getByRole('button', { name: 'Refresh' }));

    expect(await screen.findByText('Run checks')).toBeVisible();
    expect(agent.list).toHaveBeenCalledTimes(3);
  });

  it('keeps approval authority adapter-owned across failure, pending commit, and draft restoration', async () => {
    const user = userEvent.setup();
    connectedTerminal();
    const running = runningAgentView();
    const pending = {
      ...running,
      status: 'waiting' as const,
      summary: { ...running.summary, status: 'waiting' as const },
      pendingApproval: {
        sessionId: running.summary.id,
        turnId: 'turn-1', stepId: 'step-1', requestId: 'request-1', callId: 'call-1',
        approvalId: 'approval-1', risk: 'stateChange' as const, prompt: 'Apply change',
        reason: 'Policy requires approval', expiresAtUnixMs: null, toolName: 'terminal.exec',
        target: null, arguments: { command: 'echo safe' }, effect: 'stateChange' as const, evidenceRefs: [],
      },
    };
    let publish: ((view: AiSessionView) => void) | undefined;
    const approve = vi.fn()
      .mockRejectedValueOnce(new Error('Approval conflict'))
      .mockResolvedValueOnce(undefined);
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [running.summary] })),
      open: vi.fn(async () => running),
      subscribe: vi.fn((_id, listener) => {
        publish = listener;
        listener(running);
        return () => undefined;
      }),
      approve,
    });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);
    await waitFor(() => expect(screen.getByText('Run checks')).toBeVisible());
    await user.type(screen.getByRole('textbox'), 'draft survives approval');

    act(() => publish?.(pending));
    for (const name of ['Allow once', 'Cancel']) {
      expect(screen.getByRole('button', { name }).querySelector('svg')).toBeNull();
    }
    expect(screen.getByTestId('ai-workspace-composer')).toHaveAttribute('contenteditable', 'true');
    await user.click(screen.getByRole('button', { name: 'Allow once' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Approval conflict');

    await user.click(screen.getByRole('button', { name: 'Allow once' }));
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeDisabled();
    act(() => publish?.({ ...running, pendingApproval: null }));
    await waitFor(() => expect(screen.getByRole('textbox').textContent).toBe('draft survives approval'));
    expect(approve).toHaveBeenCalledTimes(2);
  });

  it('opens Ask history without stopping the Runtime and offers a separate new conversation', async () => {
    const user = userEvent.setup();
    const view = runningAgentView('ask-workbench-1', 'workbench-ai');
    const unsubscribe = vi.fn();
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
      subscribe: vi.fn((_id, listener) => {
        listener(view);
        return unsubscribe;
      }),
    });
    render(<AiWorkspaceController scope="workbench" adapter={agent} />);

    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    expect(await screen.findByText('Run checks')).toBeVisible();
    await user.click(screen.getByText('Run checks'));
    await waitFor(() => expect(agent.open).toHaveBeenCalledWith('ask-workbench-1'));
    expect(agent.stop).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    expect(await screen.findByRole('dialog', { name: 'Session history' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeVisible();
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it('detaches a new Agent input, maps read-only auto approval, and preserves newer input on failure', async () => {
    const user = userEvent.setup();
    connectedTerminal();
    let rejectSubmit: ((error: Error) => void) | undefined;
    const agent = adapter({
      submit: vi.fn(() => new Promise<AiSubmitReceipt>((_resolve, reject) => { rejectSubmit = reject; })),
    });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    const textbox = screen.getByRole('textbox');
    await user.type(textbox, 'first input');
    fireEvent.keyDown(textbox, { key: 'Enter' });

    expect(textbox.textContent).toBe('');
    expect(screen.getByText('first input')).toBeVisible();
    expect(screen.getByRole('status', { name: 'Sending' })).toBeVisible();
    await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(null, expect.objectContaining({
      content: 'first input',
      mode: 'start',
      create: expect.objectContaining({
        kind: 'agent',
        request: expect.objectContaining({
          permissionMode: 'scopedAutopilot',
          executionSurface: 'direct',
        }),
      }),
    })));

    await user.type(textbox, 'newer draft');
    rejectSubmit?.(new Error('Network disconnected'));
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1));
    await user.hover(screen.getByText('Not sent'));
    expect(await screen.findByText('Network disconnected')).toBeVisible();
    expect(screen.getByText('Not sent').closest('[data-slot="ai-workspace-content"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(screen.queryByRole('status', { name: 'Sending' })).not.toBeInTheDocument();
    expect(textbox.textContent).toBe('newer draft');
    expect(screen.getAllByText('first input')).toHaveLength(1);
  });

  it('maps the full-access UI choice to the Runtime operator mode', async () => {
    connectedTerminal();
    useAgentPermissionStore.getState().setMode('terminal-1', 'fullAccess');
    const agent = adapter({
      submit: vi.fn(async (_sessionId, input) => ({
        sessionId: 'agent-created',
        clientOperationId: input.clientOperationId,
        mode: input.mode,
      })),
    });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    await userEvent.setup().type(screen.getByRole('textbox'), 'Run with operator access');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(null, expect.objectContaining({
      create: expect.objectContaining({
        request: expect.objectContaining({ permissionMode: 'operator' }),
      }),
    })));
  });

  it('does not restart session recovery when terminal metadata changes after selecting permissions', async () => {
    connectedTerminal();
    const agent = adapter();
    const user = userEvent.setup();
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);
    await waitFor(() => expect(agent.list).toHaveBeenCalledOnce());

    await user.click(screen.getByRole('button', { name: /Permission mode:/ }));
    await user.click(await screen.findByRole('menuitemradio', { name: /^Full access/ }));
    await user.click(await screen.findByRole('button', { name: 'Allow full access' }));
    expect(useAgentPermissionStore.getState().getMode('terminal-1')).toBe('fullAccess');

    act(() => {
      useTerminalStore.setState((state) => ({
        sessions: state.sessions.map((session) => session.sessionId === 'terminal-1'
          ? { ...session, promptReady: false, integrationStateRevision: 2 }
          : session),
      }));
    });

    await waitFor(() => expect(screen.getByRole('button', { name: /Permission mode: Full access/ })).toBeVisible());
    expect(agent.list).toHaveBeenCalledOnce();
  });

  it('freezes the current local directory before creating a full-access Session', async () => {
    connectedLocalTerminal();
    useAgentPermissionStore.getState().setMode('terminal-local', 'fullAccess');
    const submit: AiSessionControllerAdapter['submit'] = vi.fn(async (_sessionId, input) => ({
      sessionId: input.create!.request.sessionId,
      clientOperationId: input.clientOperationId,
      mode: input.mode,
    }));
    const resolveTerminalDirectory = vi.fn(async () => '/Users/test/project');
    const { result } = renderHook(() => useAiSessionController({
      scope: 'terminal',
      adapter: adapter({ submit }),
      resolveTerminalDirectory,
    }));

    act(() => {
      result.current.setDraft('Delete an obsolete generated file');
      result.current.submit('primary');
    });

    await waitFor(() => expect(submit).toHaveBeenCalledWith(null, expect.objectContaining({
      create: expect.objectContaining({
        request: expect.objectContaining({
          permissionMode: 'operator',
          target: expect.objectContaining({
            kind: 'local',
            cwd: '/Users/test/project',
          }),
        }),
      }),
    })));
    expect(resolveTerminalDirectory).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'terminal-local',
    }));
  });

  it('freezes the current remote directory so full-access Sessions receive native file tools', async () => {
    connectedTerminal();
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => session.sessionId === 'terminal-1'
        ? { ...session, profileId: 'profile-remote' }
        : session),
    }));
    useAgentPermissionStore.getState().setMode('terminal-1', 'fullAccess');
    const submit: AiSessionControllerAdapter['submit'] = vi.fn(async (_sessionId, input) => ({
      sessionId: input.create!.request.sessionId,
      clientOperationId: input.clientOperationId,
      mode: input.mode,
    }));
    const resolveTerminalDirectory = vi.fn(async () => '/root/project');
    const { result } = renderHook(() => useAiSessionController({
      scope: 'terminal',
      adapter: adapter({ submit }),
      resolveTerminalDirectory,
    }));

    act(() => {
      result.current.setDraft('Create a generated HTML page');
      result.current.submit('primary');
    });

    await waitFor(() => expect(submit).toHaveBeenCalledWith(null, expect.objectContaining({
      create: expect.objectContaining({
        request: expect.objectContaining({
          permissionMode: 'operator',
          target: expect.objectContaining({
            kind: 'remote',
            profileId: 'profile-remote',
            rootPath: '/root/project',
          }),
        }),
      }),
    })));
    expect(resolveTerminalDirectory).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'terminal-1',
    }));
  });

  it('keeps profileless remote full-access Sessions unrooted', async () => {
    connectedTerminal();
    useAgentPermissionStore.getState().setMode('terminal-1', 'fullAccess');
    const submit: AiSessionControllerAdapter['submit'] = vi.fn(async (_sessionId, input) => ({
      sessionId: input.create!.request.sessionId,
      clientOperationId: input.clientOperationId,
      mode: input.mode,
    }));
    const resolveTerminalDirectory = vi.fn(async () => '/root/project');
    const { result } = renderHook(() => useAiSessionController({
      scope: 'terminal',
      adapter: adapter({ submit }),
      resolveTerminalDirectory,
    }));

    act(() => {
      result.current.setDraft('Create a generated HTML page');
      result.current.submit('primary');
    });

    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    const create = vi.mocked(submit).mock.calls[0][1].create;
    expect(create?.request.target).toEqual(expect.objectContaining({ kind: 'remote' }));
    expect(create?.request.target?.rootPath).toBeUndefined();
    expect(resolveTerminalDirectory).not.toHaveBeenCalled();
  });

  it('allows a local full-access Session without a discovered workspace root', async () => {
    connectedLocalTerminal();
    useAgentPermissionStore.getState().setMode('terminal-local', 'fullAccess');
    const agent = adapter();
    const submit = agent.submit;
    const { result } = renderHook(() => useAiSessionController({
      scope: 'terminal',
      adapter: agent,
      resolveTerminalDirectory: vi.fn(async () => null),
    }));

    act(() => {
      result.current.setDraft('Run with full access');
      result.current.submit('primary');
    });

    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    const create = vi.mocked(submit).mock.calls[0][1].create;
    expect(create?.request.permissionMode).toBe('operator');
    expect(create?.request.target?.kind).toBe('local');
  });

  it('freezes the selected visible-terminal surface into a new Session request', async () => {
    connectedTerminal();
    const agent = adapter({
      submit: vi.fn(async (_sessionId, input) => ({
        sessionId: 'agent-visible',
        clientOperationId: input.clientOperationId,
        mode: input.mode,
      })),
    });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    const user = userEvent.setup();
    const direct = screen.getByRole('button', { name: 'Command execution: Direct' });
    expect(direct).toHaveAttribute('data-terminal-surface-state', 'direct');
    expect(direct).toHaveAttribute(
      'aria-description',
      'Run reliably outside this terminal with structured output and exit status.',
    );
    await user.click(direct);
    await user.click(await screen.findByRole('menuitemradio', { name: 'Visible command' }));
    expect(screen.getByRole('button', { name: 'Command execution: Visible command' }))
      .toHaveAttribute('data-terminal-surface-state', 'ready');
    await user.type(screen.getByRole('textbox'), 'Show this command');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

    await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(null, expect.objectContaining({
      create: expect.objectContaining({
        request: expect.objectContaining({ executionSurface: 'boundTerminal' }),
      }),
    })));
  });

  it('presents a ready integration without a prompt boundary as terminal busy', async () => {
    connectedTerminal();
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({ ...session, promptReady: false })),
    }));
    render(<AiWorkspaceController scope="terminal" adapter={adapter()} />);

    const direct = screen.getByRole('button', { name: 'Command execution: Direct' });
    expect(direct).toHaveAttribute('data-real-terminal-state', 'busy');
    await userEvent.click(direct);
    const visibleCommand = await screen.findByRole('menuitemradio', { name: 'Visible command' });
    expect(visibleCommand).toHaveTextContent('Terminal busy');
    expect(visibleCommand).toHaveAttribute('aria-disabled', 'true');
    expect(visibleCommand).toHaveAttribute(
      'aria-description',
      'This terminal is running a foreground program. Wait for the prompt to return, or use Direct.',
    );
  });

  it('defaults Focus terminal sessions to Direct, allows switching to Visible command, and falls back smoothly when unavailable', async () => {
    connectedTerminal();
    const previousFocus = useAgentWorkspaceStore.getState();
    const previousDrafts = useAiDraftStore.getState().drafts;
    useAgentWorkspaceStore.setState({ targetSessionId: 'terminal-1', conversationSessionId: null });
    const agent = adapter({
      submit: vi.fn(async (_sessionId, input) => ({
        sessionId: 'agent-workspace-agent-direct',
        clientOperationId: input.clientOperationId,
        mode: input.mode,
      })),
    });
    const { unmount } = render(<AiWorkspaceController scope="terminal" agentWorkspaceMode adapter={agent} />);
    const editor = screen.getByRole('textbox');
    const send = screen.getByRole('button', { name: t('ai.send') });
    const draft = 'Show the current directory';
    const integration = { sessionId: 'terminal-1', terminalSessionId: 'broker-terminal-1', terminalGeneration: 1 };
    const user = userEvent.setup();

    try {
      // Focus terminal sessions default to Direct and expose the execution surface selector.
      const surfaceTrigger = screen.getByRole('button', { name: 'Command execution: Direct' });
      expect(surfaceTrigger).toHaveAttribute('data-terminal-surface-state', 'direct');
      await user.type(editor, draft);
      expect(send).toBeEnabled();

      // Unavailable terminal integration does not block Direct submissions in Focus.
      act(() => useTerminalStore.getState().setIntegrationState({
        ...integration, integrationStateRevision: 1, state: 'unavailable', promptReady: false,
      }));
      expect(send).toBeEnabled();
      expect(screen.queryByText(t('agentWorkspace.terminalCommandsUnavailable'))).not.toBeInTheDocument();

      // Restore ready integration, switch explicitly to Visible command, then mark unavailable:
      // an unsent draft automatically falls back to Direct instead of blocking Focus.
      act(() => useTerminalStore.getState().setIntegrationState({
        ...integration, integrationStateRevision: 2, state: 'ready', promptReady: true,
      }));
      await user.click(surfaceTrigger);
      await user.click(await screen.findByRole('menuitemradio', { name: 'Visible command' }));
      expect(screen.getByRole('button', { name: 'Command execution: Visible command' }))
        .toHaveAttribute('data-terminal-surface-state', 'ready');

      act(() => useTerminalStore.getState().setIntegrationState({
        ...integration, integrationStateRevision: 3, state: 'unavailable', promptReady: false,
      }));
      expect(screen.getByRole('button', { name: 'Command execution: Direct' }))
        .toHaveAttribute('data-terminal-surface-state', 'direct');
      expect(send).toBeEnabled();
      expect(editor).toHaveTextContent(draft);
    } finally {
      unmount();
      useAgentWorkspaceStore.setState(previousFocus);
      useAiDraftStore.setState({ drafts: previousDrafts });
    }
  });

  it('offers Switch to Direct for an active boundTerminal Focus session when terminal integration becomes unavailable', async () => {
    connectedTerminal();
    const previousFocus = useAgentWorkspaceStore.getState();
    const base = runningAgentView('agent-workspace-agent-bound', 'terminal-1');
    const boundIdle: AiSessionView = {
      ...base,
      status: 'idle',
      summary: { ...base.summary, status: 'idle' },
      snapshot: {
        kind: 'agent',
        value: {
          ...base.snapshot.value,
          status: 'idle',
          header: { ...base.snapshot.value.header, executionSurface: 'boundTerminal' },
        },
      },
    };
    const setExecutionSurface = vi.fn(async () => {});
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [boundIdle.summary] })),
      open: vi.fn(async () => boundIdle),
      setExecutionSurface,
    });
    useAgentWorkspaceStore.setState({
      enabled: true,
      activeLane: 'terminal',
      targetSessionId: 'terminal-1',
      conversationSessionId: 'agent-workspace-agent-bound',
    });
    const { unmount } = render(<AiWorkspaceController scope="terminal" agentWorkspaceMode active adapter={agent} />);
    const user = userEvent.setup();

    try {
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Command execution: Visible command' })).toBeVisible();
      });
      act(() => useTerminalStore.getState().setIntegrationState({
        sessionId: 'terminal-1',
        terminalSessionId: 'broker-terminal-1',
        terminalGeneration: 1,
        integrationStateRevision: 1,
        state: 'unavailable',
        promptReady: false,
      }));
      expect(screen.getByText(t('agent.executionSurface.v1.unavailableDescription'))).toBeVisible();
      await user.click(screen.getByRole('button', { name: t('agent.executionSurface.v1.switchDirect') }));
      await waitFor(() => {
        expect(setExecutionSurface).toHaveBeenCalledWith('agent-workspace-agent-bound', 'direct');
      });
    } finally {
      unmount();
      useAgentWorkspaceStore.setState(previousFocus);
    }
  });

  it('re-enables the execution surface trigger when a completed answer returns the Agent to idle', async () => {
    connectedTerminal();
    const running = runningAgentView();
    const idle: AiSessionView = {
      ...running,
      status: 'idle',
      summary: { ...running.summary, status: 'idle' },
      snapshot: {
        kind: 'agent',
        value: { ...running.snapshot.value, status: 'idle' },
      },
    };
    let publish: ((view: AiSessionView) => void) | undefined;
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [running.summary] })),
      open: vi.fn(async () => running),
      subscribe: vi.fn((_sessionId, listener) => {
        publish = listener;
        return () => undefined;
      }),
    });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    const direct = await screen.findByRole('button', { name: 'Command execution: Direct' });
    await waitFor(() => expect(direct).toBeDisabled());
    act(() => publish?.(idle));
    await waitFor(() => expect(direct).toBeEnabled());

    await userEvent.click(direct);
    const visibleCommand = await screen.findByRole('menuitemradio', { name: 'Visible command' });
    expect(visibleCommand).toHaveTextContent('Ready');
    expect(visibleCommand).not.toHaveAttribute('aria-disabled');
  });

  it('submits the active SSH welcome output as a bounded, redacted terminal snapshot', async () => {
    const first = { sessionId: 'terminal-first', title: 'First', host: 'first.test', port: 22, username: 'tester', status: 'connected' as const };
    const second = { sessionId: 'terminal-second', title: 'Second', host: 'second.test', port: 22, username: 'tester', status: 'connected' as const };
    appendTerminalOutput(first.sessionId, 'Welcome to FIRST\r\n');
    appendTerminalOutput(second.sessionId, `${'old status '.padEnd(100, '.')}\r\n`.repeat(200));
    appendTerminalOutput(second.sessionId, '\u001b[32mWelcome to SECOND\u001b[0m\r\npassword=hunter2\r\n$ ');
    useAiSettingsStore.setState({ contextLines: 500 });
    useTerminalStore.setState({ sessions: [first, second], activeSessionId: second.sessionId });
    const agent = adapter({
      submit: vi.fn(async (_sessionId, input) => ({
        sessionId: 'agent-second', clientOperationId: input.clientOperationId, mode: input.mode,
      })),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    act(() => result.current.setDraft('What did the server say after login?'));
    act(() => result.current.submit('primary'));

    await waitFor(() => expect(agent.submit).toHaveBeenCalledTimes(1));
    const input = vi.mocked(agent.submit).mock.calls[0]![1];
    expect(input.create?.request.target?.sessionId).toBe(second.sessionId);
    expect(input.terminalContext).toMatchObject({ sessionId: second.sessionId, version: 2, maxLines: 500, maxBytes: 8192 });
    expect(input.terminalContext?.content).toContain('[... earlier terminal content omitted ...]');
    expect(input.terminalContext?.content).toContain('Welcome to SECOND');
    expect(input.terminalContext?.content).not.toContain('Welcome to FIRST');
    expect(input.terminalContext?.content).not.toContain('hunter2');
    expect(new TextEncoder().encode(input.terminalContext?.content).length)
      .toBeLessThanOrEqual(input.terminalContext!.maxBytes);
    clearTerminalOutput(first.sessionId);
    clearTerminalOutput(second.sessionId);
  });

  it('does not resend an unchanged terminal snapshot already in the Agent surface', async () => {
    connectedTerminal();
    appendTerminalOutput('terminal-1', 'Welcome back\r\n');
    const base = runningAgentView();
    const view: AiSessionView = {
      ...base,
      snapshot: {
        kind: 'agent',
        value: {
          ...base.snapshot.value,
          surface: { generation: 0, messages: [{
            role: 'user', messageId: 'prior-terminal-context', content: 'Welcome back',
            source: {
              kind: 'runtime', label: 'Bound terminal output',
              producerId: 'shellspan.terminal-output.v1',
              metadata: { sessionId: 'terminal-1', version: 1, maxLines: 200, maxBytes: 8192 },
            },
          }] },
        },
      },
    };
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
      submit: vi.fn(async (_sessionId, input) => ({
        sessionId: view.summary.id, clientOperationId: input.clientOperationId, mode: input.mode,
      })),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
    act(() => result.current.setDraft('Continue the task'));
    act(() => result.current.submit('primary'));
    await waitFor(() => expect(agent.submit).toHaveBeenCalledTimes(1));
    expect(vi.mocked(agent.submit).mock.calls[0]![1].terminalContext).toBeUndefined();
    clearTerminalOutput('terminal-1');
  });

  it('omits whitespace-only terminal snapshots instead of failing submission', async () => {
    connectedTerminal();
    appendTerminalOutput('terminal-1', '\r\n\r\n   \r\n');
    const view = runningAgentView();
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
      submit: vi.fn(async (_sessionId, input) => ({
        sessionId: view.summary.id, clientOperationId: input.clientOperationId, mode: input.mode,
      })),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
    act(() => result.current.setDraft('Continue'));
    act(() => result.current.submit('primary'));
    await waitFor(() => expect(agent.submit).toHaveBeenCalledTimes(1));
    expect(vi.mocked(agent.submit).mock.calls[0]![1].terminalContext).toBeUndefined();
    clearTerminalOutput('terminal-1');
  });

  it('renders a historical Session execution surface from its frozen Header', async () => {
    connectedTerminal();
    const base = runningAgentView();
    const view: AiSessionView = {
      ...base,
      snapshot: {
        kind: 'agent',
        value: {
          ...base.snapshot.value,
          header: { ...base.snapshot.value.header, executionSurface: 'boundTerminal' },
        },
      },
    };
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
    });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    await waitFor(() => expect(agent.open).toHaveBeenCalledWith(view.summary.id));
    const choice = await screen.findByRole('button', { name: 'Command execution: Visible command' });
    expect(choice).toBeDisabled();
    expect(choice).toHaveAttribute('data-terminal-surface-state', 'ready');
    expect(choice).toHaveAttribute('aria-description', expect.stringContaining('Agent is idle'));
    expect(screen.queryByRole('button', { name: 'Command execution: Direct' })).toBeNull();
  });

  it('switches execution surface in an idle existing Session', async () => {
    connectedTerminal();
    const base = runningAgentView();
    const view: AiSessionView = {
      ...base,
      status: 'idle',
      summary: { ...base.summary, status: 'idle' },
      snapshot: { kind: 'agent', value: { ...base.snapshot.value, status: 'idle' } },
    };
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
      setExecutionSurface: vi.fn(async () => undefined),
    });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);
    const choice = await screen.findByRole('button', { name: 'Command execution: Direct' });
    expect(choice).toBeEnabled();
    expect(choice).toHaveAttribute(
      'aria-description',
      'Run reliably outside this terminal with structured output and exit status.',
    );

    const user = userEvent.setup();
    await user.click(choice);
    await user.click(await screen.findByRole('menuitemradio', { name: 'Visible command' }));
    await waitFor(() => expect(agent.setExecutionSurface).toHaveBeenCalledWith(view.summary.id, 'boundTerminal'));
  });

  it('allows switching an ended root conversation before its next message', async () => {
    connectedTerminal();
    const base = runningAgentView();
    const ended: AiSessionView = {
      ...base,
      status: 'completed',
      summary: { ...base.summary, status: 'completed' },
      snapshot: { kind: 'agent', value: { ...base.snapshot.value, status: 'completed', ended: true } },
    };
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [ended.summary] })),
      open: vi.fn(async () => ended),
      setExecutionSurface: vi.fn(async () => undefined),
    });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);
    const choice = await screen.findByRole('button', { name: 'Command execution: Direct' });
    expect(choice).toBeEnabled();
    const user = userEvent.setup();
    await user.click(choice);
    await user.click(await screen.findByRole('menuitemradio', { name: 'Visible command' }));
    await waitFor(() => expect(agent.setExecutionSurface).toHaveBeenCalledWith(ended.summary.id, 'boundTerminal'));
  });

  it('routes Agent Enter, accelerated Enter, and Stop to distinct adapter intentions', async () => {
    const user = userEvent.setup();
    connectedTerminal();
    const view = runningAgentView();
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
      subscribe: vi.fn((_id, listener) => {
        listener(view);
        return () => undefined;
      }),
      submit: vi.fn(async (_sessionId, input) => ({
        sessionId: view.summary.id,
        clientOperationId: input.clientOperationId,
        mode: input.mode,
      })),
      stop: vi.fn(async () => { throw new Error('Network disconnected while stopping'); }),
    });
    let sequence = 0;

    function Harness(): React.ReactNode {
      const controller = useAiSessionController({
        scope: 'terminal',
        adapter: agent,
        operationId: () => `operation-${++sequence}`,
        now: () => 1_000 + sequence,
      });
      return (
        <AiWorkspaceRoot
          view={controller.view}
          pendingNodes={controller.pendingNodes}
          scope="terminal"
          composerState={controller.composer}
          onDraftChange={controller.setDraft}
          onSubmitGesture={controller.submit}
          onStop={controller.stop}
        />
      );
    }

    render(<Harness />);
    await waitFor(() => expect(screen.getByText('Run checks')).toBeVisible());
    const textbox = screen.getByRole('textbox');

    await user.type(textbox, 'queue input');
    fireEvent.keyDown(textbox, { key: 'Enter' });
    await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(
      view.summary.id,
      expect.objectContaining({ mode: 'nextTurn', content: 'queue input' }),
    ));

    await user.type(textbox, 'steer input');
    fireEvent.keyDown(textbox, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(
      view.summary.id,
      expect.objectContaining({ mode: 'nextStep', content: 'steer input' }),
    ));

    act(() => {
      useAiSettingsStore.getState().setAgentBusyPreference('steer');
    });
    await user.type(textbox, 'default steer input');
    fireEvent.keyDown(textbox, { key: 'Enter' });
    await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(
      view.summary.id,
      expect.objectContaining({ mode: 'nextStep', content: 'default steer input' }),
    ));

    await user.type(textbox, 'ctrl queue input');
    fireEvent.keyDown(textbox, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(
      view.summary.id,
      expect.objectContaining({ mode: 'nextTurn', content: 'ctrl queue input' }),
    ));

    await user.click(screen.getByRole('button', { name: 'Stop this turn' }));
    await waitFor(() => expect(agent.stop).toHaveBeenCalledWith(view.summary.id));
    expect(await screen.findByText('Network disconnected while stopping')).toBeVisible();
  });
});

describe('Cold Session Skills consumer', () => {
  it.each(['draft', 'root', 'newSession'] as const)('ignores late initial history after user intent: %s', async intent => {
    connectedTerminal();
    let release!: (value: { sessions: AiSessionView['summary'][] }) => void;
    const cold = { ...runningAgentView(), status: 'idle' as const };
    const agent = adapter({
      list: vi.fn(() => new Promise<{ sessions: AiSessionView['summary'][] }>(resolve => { release = resolve; })),
      open: vi.fn(async () => cold),
      create: vi.fn(async () => cold),
      listSkills: vi.fn(async () => ({ sessionId: cold.summary.id, status: 'fresh' as const, revision: null, entries: [], diagnostics: [] })),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(agent.list).toHaveBeenCalledOnce());
    await act(async () => {
      if (intent === 'root') await result.current.listSkills('/chosen');
      else if (intent === 'newSession') result.current.newSession();
      else result.current.setDraft('keep my draft');
    });
    await act(async () => { release({ sessions: [cold.summary] }); });
    expect(result.current.view).toBeNull();
    expect(agent.open).not.toHaveBeenCalled();
    expect(agent.subscribe).not.toHaveBeenCalled();
    if (intent === 'draft') expect(result.current.composer.draft).toBe('keep my draft');
    if (intent === 'root') expect(result.current.projectTargetLabel).toContain('/chosen');
  });

  it('ignores a late automatic open but retains explicitly opened session subscriptions', async () => {
    connectedTerminal();
    let release!: (value: AiSessionView) => void;
    let publish!: (value: AiSessionView) => void;
    const view = runningAgentView();
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockResolvedValue(view),
      subscribe: vi.fn((_id, callback) => { publish = callback; return () => undefined; }),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(agent.open).toHaveBeenCalledOnce());
    act(() => result.current.newSession());
    await act(async () => { release(view); publish(view); });
    expect(result.current.view).toBeNull();
    act(() => result.current.openSession(view.summary));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
    act(() => { result.current.setDraft('next input'); publish({ ...view, throughSeq: 99 }); });
    expect(result.current.view?.throughSeq).toBe(99);
    expect(result.current.composer.draft).toBe('next input');
  });

  it('new conversation revokes even an already-established automatic subscription', async () => {
    connectedTerminal();
    const view = runningAgentView();
    const unsubscribe = vi.fn();
    let publish!: (value: AiSessionView) => void;
    const agent = adapter({ list: vi.fn(async () => ({ sessions: [view.summary] })), open: vi.fn(async () => view),
      subscribe: vi.fn((_id, callback) => { publish = callback; callback(view); return unsubscribe; }) });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(result.current.view).not.toBeNull());
    act(() => result.current.newSession());
    expect(unsubscribe).toHaveBeenCalledOnce();
    act(() => publish({ ...view, throughSeq: 99 }));
    expect(result.current.view).toBeNull();
    expect(result.current.composer.sessionId).toBeNull();
  });

  it('previews builtins without creating a Session and sends the selected slash without a root', async () => {
    connectedTerminal();
    const cold = { ...runningAgentView(), status: 'idle' as const, summary: { ...runningAgentView().summary, status: 'idle' as const } };
    const agent = adapter({ create: vi.fn(async () => cold), listSkills: vi.fn(), submit: vi.fn(async (sessionId, input) => ({ sessionId: sessionId!, mode: input.mode, clientOperationId: input.clientOperationId })) });
    const user = userEvent.setup(); render(<AiWorkspaceController scope="terminal" adapter={agent} />);
    await user.type(screen.getByRole('textbox'), '/sys');
    await user.click(await screen.findByRole('option', { name: /system-status/ }));
    expect(agent.create).not.toHaveBeenCalled(); expect(agent.listSkills).not.toHaveBeenCalled(); expect(agent.submit).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox').textContent).toBe('/system-status ');
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(null, expect.objectContaining({ content: encodeDocumentMessage('/system-status ', [], true, ['system-status']), mode: 'start' })));
    expect(agent.create).not.toHaveBeenCalled();
    const request = vi.mocked(agent.submit).mock.calls[0][1].create;
    expect(request?.kind === 'agent' && request.request.target?.rootPath).toBeUndefined();
  });
});


it('keeps a new target directory when an old cold Session creation fails late', async () => {
  connectedTerminal();
  let rejectOld!: (error: Error) => void;
  let resolveNew!: (view: AiSessionView) => void;
  const create = vi.fn().mockImplementationOnce(() => new Promise<AiSessionView>((_resolve, reject) => { rejectOld = reject; }))
    .mockImplementationOnce(() => new Promise<AiSessionView>((resolve) => { resolveNew = resolve; }));
  const agent = adapter({ create, listSkills: vi.fn(async () => ({ sessionId: 'new', revision: null, status: 'fresh' as const, entries: [], diagnostics: [] })) });
  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  let old!: Promise<unknown>;
  act(() => { old = result.current.listSkills('/old').catch(() => undefined); });
  act(() => { useTerminalStore.setState({ activeSessionId: 'terminal-new', sessions: [{ sessionId: 'terminal-new', title: 'New target', host: 'new.example', port: 22, username: 'tester', status: 'connected' }] }); });
  let next!: Promise<unknown>;
  act(() => { next = result.current.listSkills('/new'); });
  await act(async () => { rejectOld(new Error('old target failed')); await old; });
  expect(result.current.skillsNeedsRoot).toBe(false);
  const cold = { ...runningAgentView(), summary: { ...runningAgentView().summary, id: 'new' } };
  await act(async () => { resolveNew(cold); await next; });
  expect(agent.listSkills).toHaveBeenCalledWith('new');
});

it('keeps the old Agent visible and never starts a new task when terminal rebinding is unavailable', async () => {
  useTerminalStore.setState({
    activeSessionId: 'old',
    sessions: [{ sessionId: 'old', title: 'Remote', host: 'example.test', port: 22,
      username: 'tester', profileId: 'p1', status: 'disconnected' }],
  });
  const original = runningAgentView('agent-old', 'old');
  if (original.snapshot.kind !== 'agent') throw new Error('Agent fixture required');
  const failed: AiSessionView = {
    ...original,
    summary: { ...original.summary, status: 'failed' },
    status: 'failed',
    snapshot: { kind: 'agent', value: {
      ...original.snapshot.value,
      header: { ...original.snapshot.value.header, target: {
        kind: 'remote', targetId: 'terminal-old', sessionId: 'old', profileId: 'p1',
        host: 'example.test', port: 22, username: 'tester',
      } },
      status: 'failed', ended: true,
      recovery: { kind: 'terminal', status: 'none', summary: '', lastCommittedSeq: 10 },
    } },
  };
  const submit = vi.fn(async (sessionId: string | null, input: Parameters<AiSessionControllerAdapter['submit']>[1]) => ({
    sessionId: sessionId ?? input.create!.request.sessionId,
    mode: input.mode,
    clientOperationId: input.clientOperationId,
  }));
  const agent = adapter({
    list: vi.fn(async () => ({ sessions: [failed.summary] })),
    open: vi.fn(async () => failed),
    subscribe: vi.fn((_id, callback) => { callback(failed); return () => undefined; }),
    submit,
  });
  const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
  await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-old'));
  act(() => useTerminalStore.getState().reconnectSession('old', {
    sessionId: 'new', title: 'Remote', host: 'example.test', port: 22, username: 'tester',
  }, 'p1'));
  await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-old'));
  act(() => useTerminalStore.getState().setStatus('new', { sessionId: 'new', status: 'connected' }));
  expect(result.current.continueOnReconnectedTerminal).toBeNull();
  expect(result.current.historicalContinuationAvailable).toBe(false);
  expect(result.current.view?.summary.id).toBe('agent-old');
  expect(submit).not.toHaveBeenCalled();
});

it('shares an explicitly frozen cold Session between paths and Skills and never guesses a root', async () => {
  connectedTerminal();
  const cold = runningAgentView();
  const paths = { entries: [], scope: null, status: 'ready' as const, code: null, excluded: 0 };
  const agent = adapter({ create: vi.fn(async()=>cold), listFileReferences: vi.fn(async()=>paths), listSkills: vi.fn(async()=>({sessionId:cold.summary.id,status:'fresh' as const,revision:null,entries:[],diagnostics:[]})) });
  const {result}=renderHook(()=>useAiSessionController({scope:'terminal',adapter:agent}));
  await expect(result.current.listFileReferences('',new AbortController().signal)).rejects.toThrow();
  expect(agent.create).not.toHaveBeenCalled();
  await act(async()=>{await result.current.listFileReferences('',new AbortController().signal,'/chosen');});
  await act(async()=>{await result.current.listSkills();});
  expect(agent.create).toHaveBeenCalledTimes(1);
  expect(agent.create).toHaveBeenCalledWith(expect.objectContaining({request:expect.objectContaining({target:expect.objectContaining({rootPath:'/chosen',kind:'remote'})})}));
  expect(agent.listSkills).toHaveBeenCalledWith(cold.summary.id);
  expect(agent.listFileReferences).toHaveBeenCalledWith(cold.summary.id,'',expect.any(AbortSignal));
});

it('opens the managed sandbox terminal before the first submission of a cold Skills Session', async () => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  connectedLocalTerminal();
  const base = runningAgentView('agent-cold-sandbox', 'terminal-local');
  const cold: AiSessionView = {
    ...base,
    summary: { ...base.summary, status: 'idle' },
    snapshot: {
      ...base.snapshot,
      value: {
        ...base.snapshot.value,
        status: 'idle',
        header: {
          ...base.snapshot.value.header,
          executionSurface: 'boundTerminal',
          target: { kind: 'local', targetId: 'terminal-terminal-local', sessionId: 'terminal-local', localSandboxRequired: 'macNono' },
        },
      },
    },
  };
  setNativeRoute('route-default', 'route-model', 7);
  const previewSpy = vi.spyOn(tauri, 'isLocalAgentSandboxPreview').mockResolvedValue(false);
  const openSpy = vi.spyOn(tauri, 'invokeOpenLocalSandboxTerminal').mockResolvedValue({
    sessionId: 'sandbox-term-1', title: 'zsh', host: 'local', port: 0, username: 'local',
  });
  const agent = adapter({
    create: vi.fn(async () => cold),
    listSkills: vi.fn(async () => ({ sessionId: cold.summary.id, status: 'fresh' as const, revision: null, entries: [], diagnostics: [] })),
    submit: vi.fn(async (sessionId, input) => ({ sessionId: sessionId!, mode: input.mode, clientOperationId: input.clientOperationId })),
  });
  try {
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(result.current.canSubmitAgent).toBe(true));
    await act(async () => { await result.current.listSkills('/chosen'); });
    expect(openSpy).not.toHaveBeenCalled();
    act(() => { result.current.setDraft('create a skill'); result.current.submit('primary'); });
    await waitFor(() => expect(agent.submit).toHaveBeenCalledWith(cold.summary.id, expect.anything()));
    expect(openSpy).toHaveBeenCalledWith(cold.summary.id, 120, 30, undefined);
    expect(agent.create).toHaveBeenCalledTimes(1);
    expect(useTerminalStore.getState().sessions.find((session) => session.sessionId === 'sandbox-term-1')?.title)
      .toBe(t('terminal.sandbox.tabTitle', { shell: 'zsh' }));
  } finally {
    openSpy.mockRestore();
    previewSpy.mockRestore();
  }
});

it('freezes the current interactive shell directory for the first path query', async () => {
  connectedTerminal();
  const cold = runningAgentView();
  const paths = { entries: [], scope: null, status: 'ready' as const, code: null, excluded: 0 };
  const resolveTerminalDirectory = vi.fn(async () => '/srv/current-project');
  const agent = adapter({
    create: vi.fn(async () => cold),
    listFileReferences: vi.fn(async () => paths),
  });
  const { result } = renderHook(() => useAiSessionController({
    scope: 'terminal',
    adapter: agent,
    resolveTerminalDirectory,
  }));

  expect(result.current.skillsNeedsRoot).toBe(false);

  await act(async () => {
    await result.current.listFileReferences('', new AbortController().signal);
  });

  expect(resolveTerminalDirectory).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'terminal-1' }));
  expect(agent.create).toHaveBeenCalledWith(expect.objectContaining({
    request: expect.objectContaining({
      target: expect.objectContaining({ kind: 'remote', rootPath: '/srv/current-project' }),
    }),
  }));
  expect(agent.listFileReferences).toHaveBeenCalledWith(cold.summary.id, '', expect.any(AbortSignal));
  expect(result.current.skillsNeedsRoot).toBe(false);
});

it('drops a delayed file result after navigation A to B to A without clearing the new target', async () => {
  connectedTerminal();let resolveOld!: (value:import('@/types/agent-file-reference').FileReferenceList)=>void;
  const paths={entries:[],scope:null,status:'ready' as const,code:null,excluded:0};
  const agent=adapter({create:vi.fn(async()=>runningAgentView()),listFileReferences:vi.fn().mockImplementationOnce(()=>new Promise(r=>{resolveOld=r;})).mockResolvedValue(paths)});
  const {result}=renderHook(()=>useAiSessionController({scope:'terminal',adapter:agent}));
  let old!:Promise<unknown>;
  await act(async()=>{old=result.current.listFileReferences('old',new AbortController().signal,'/A').catch(e=>String(e));await Promise.resolve();});
  await waitFor(()=>expect(agent.listFileReferences).toHaveBeenCalledTimes(1));
  act(()=>useTerminalStore.setState({activeSessionId:'B',sessions:[{sessionId:'B',title:'B',host:'b.test',port:22,username:'tester',status:'connected'}]}));
  act(()=>connectedTerminal());
  await act(async()=>{await result.current.listFileReferences('new',new AbortController().signal,'/new-A');});
  await act(async()=>resolveOld(paths));
  expect(await old).toContain('AbortError');expect(result.current.projectTargetLabel).toContain('/new-A');
});


function steerableView(): AiSessionView {
  return { ...runningAgentView(), revision: 7, inbox: [{ id: 'queued', clientSubmissionId: 'original-submission', lane: 'nextTurn', content: 'queued text', state: 'queued', source: 'user' }] };
}

describe('Queue mutation controller', () => {
  it('guards same-render double clicks, keeps the projected row, and waits for the committed adapter', async () => {
    connectedTerminal();
    const view = steerableView();
    let finish: (() => void) | undefined;
    const mutateInbox = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const agent = adapter({ list: vi.fn(async () => ({ sessions: [view.summary] })), open: vi.fn(async () => view), mutateInbox });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent, operationId: () => 'steer-operation' }));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
    act(() => { result.current.steerQueueItem(view.inbox[0]); result.current.steerQueueItem(view.inbox[0]); });
    expect(mutateInbox).toHaveBeenCalledOnce();
    expect(mutateInbox).toHaveBeenCalledWith({ sessionId: view.summary.id, type: 'steer', itemId: 'queued', expectedRevision: 7, clientOperationId: 'steer-operation' });
    expect(result.current.queueMutation?.status).toBe('pending');
    expect(result.current.view?.inbox).toEqual(view.inbox);
    await act(async () => finish?.());
    expect(result.current.queueMutation).toBeNull();
    expect(agent.submit).not.toHaveBeenCalled();
  });

  it('refreshes conflicts and retries with the same operation identity and latest revision', async () => {
    connectedTerminal();
    const view = steerableView();
    const refreshed = { ...view, revision: 9 };
    const mutateInbox = vi.fn().mockRejectedValueOnce(new Error('Agent Runtime revision conflict: expected revision 7, current revision 9')).mockResolvedValueOnce(undefined);
    const operationId = vi.fn(() => 'steer-retry');
    const agent = adapter({ list: vi.fn(async () => ({ sessions: [view.summary] })), open: vi.fn(async () => view), refresh: vi.fn(async () => refreshed), mutateInbox });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent, operationId }));
    await waitFor(() => expect(result.current.view?.revision).toBe(7));
    act(() => result.current.steerQueueItem(view.inbox[0]));
    await waitFor(() => expect(result.current.queueMutation?.status).toBe('failed'));
    expect(result.current.queueMutation?.conflict).toBe(true);
    expect(agent.refresh).toHaveBeenCalledWith(view.summary.id);
    const failure = result.current.queueMutation;
    act(() => { void result.current.retryQueueMutation(); });
    expect(result.current.queueMutation).toEqual({ ...failure, status: 'retrying' });
    await waitFor(() => expect(result.current.queueMutation).toBeNull());
    expect(mutateInbox).toHaveBeenLastCalledWith({ sessionId: view.summary.id, type: 'steer', itemId: 'queued', expectedRevision: 9, clientOperationId: 'steer-retry' });
    expect(operationId).toHaveBeenCalledOnce();
  });

  it('retries an ambiguous failure with the same identity after consumption, and ignores navigation-stale failures', async () => {
    connectedTerminal();
    const view = steerableView();
    let publish: ((next: AiSessionView) => void) | undefined;
    const mutateInbox = vi.fn().mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce(undefined);
    const agent = adapter({ list: vi.fn(async () => ({ sessions: [view.summary] })), open: vi.fn(async () => view), subscribe: vi.fn((_id, callback) => { publish = callback; return () => undefined; }), mutateInbox });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent, operationId: () => 'same' }));
    await waitFor(() => expect(result.current.view?.revision).toBe(7));
    act(() => result.current.steerQueueItem(view.inbox[0]));
    await waitFor(() => expect(result.current.queueMutation?.status).toBe('failed'));
    act(() => publish?.({ ...view, revision: 12, inbox: [], status: 'idle' }));
    act(() => { void result.current.retryQueueMutation(); });
    await waitFor(() => expect(result.current.queueMutation).toBeNull());
    expect(mutateInbox).toHaveBeenLastCalledWith(expect.objectContaining({ clientOperationId: 'same', expectedRevision: 12 }));
    let reject: ((error: Error) => void) | undefined;
    mutateInbox.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    act(() => publish?.(view));
    act(() => result.current.steerQueueItem(view.inbox[0]));
    act(() => result.current.newSession());
    await act(async () => reject?.(new Error('old session failure')));
    expect(result.current.view).toBeNull();
    expect(result.current.queueMutation).toBeNull();
  });

  it('wires the production root/composer queue action to mutateInbox and removes a consumed row', async () => {
    connectedTerminal();
    const view = steerableView();
    let publish: ((next: AiSessionView) => void) | undefined;
    const agent = adapter({ list: vi.fn(async () => ({ sessions: [view.summary] })), open: vi.fn(async () => view), subscribe: vi.fn((_id, callback) => { publish = callback; return () => undefined; }) });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Steer now' }));
    await waitFor(() => expect(agent.mutateInbox).toHaveBeenCalledWith(expect.objectContaining({ type: 'steer', itemId: 'queued' })));
    act(() => publish?.({ ...view, inbox: [{ ...view.inbox[0], lane: 'nextStep', state: 'claimed' }] }));
    expect(screen.getByText('queued text')).toBeInTheDocument();
    act(() => publish?.({ ...view, inbox: [{ ...view.inbox[0], lane: 'nextStep', state: 'claimed', consumed: true }] }));
    expect(screen.queryByText('queued text')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Steer now' })).toBeNull();
  });

  it('recalls the queued message into the composer when retrying a conflicted edit', async () => {
    connectedTerminal();
    const view = steerableView();
    const refreshed = { ...view, revision: 9 };
    const mutateInbox = vi.fn()
      .mockRejectedValueOnce(new Error('Agent Runtime revision conflict: expected revision 7, current revision 9'))
      .mockResolvedValueOnce(undefined);
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
      refresh: vi.fn(async () => refreshed),
      mutateInbox,
    });
    const { result } = renderHook(() => useAiSessionController({
      scope: 'terminal',
      adapter: agent,
      operationId: () => 'edit-recall-op',
    }));
    await waitFor(() => expect(result.current.view?.revision).toBe(7));

    let recalled = false;
    await act(async () => {
      recalled = await result.current.editQueueItem(view.inbox[0]);
    });
    expect(recalled).toBe(false);
    expect(result.current.queueMutation?.status).toBe('failed');
    expect(result.current.queueMutation?.conflict).toBe(true);
    expect(result.current.composer.draft).toBe('');

    await act(async () => {
      recalled = await result.current.retryQueueMutation();
    });
    expect(recalled).toBe(true);
    expect(result.current.queueMutation).toBeNull();
    expect(result.current.composer.draft).toBe('queued text');
    expect(mutateInbox).toHaveBeenLastCalledWith({
      sessionId: view.summary.id,
      type: 'remove',
      itemId: 'queued',
      expectedRevision: 9,
      clientOperationId: 'edit-recall-op',
    });
  });

  it('preserves hidden runtime items in the lane when reordering visible queued items', async () => {
    connectedTerminal();
    const base = runningAgentView();
    const view: AiSessionView = {
      ...base,
      revision: 11,
      inbox: [
        { id: 'runtime-1', lane: 'nextStep', content: 'verify output', state: 'queued', source: 'runtime' },
        { id: 'user-a', clientSubmissionId: 'user-a', lane: 'nextStep', content: 'first', state: 'queued', source: 'user' },
        { id: 'user-b', clientSubmissionId: 'user-b', lane: 'nextStep', content: 'second', state: 'queued', source: 'user' },
      ],
    };
    const mutateInbox = vi.fn(async () => undefined);
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
      mutateInbox,
    });
    const { result } = renderHook(() => useAiSessionController({
      scope: 'terminal',
      adapter: agent,
      operationId: () => 'reorder-mixed-lane',
    }));
    await waitFor(() => expect(result.current.view?.revision).toBe(11));

    act(() => result.current.reorderQueueLane('nextStep', ['user-b', 'user-a']));
    await waitFor(() => expect(mutateInbox).toHaveBeenCalledOnce());
    expect(mutateInbox).toHaveBeenCalledWith({
      sessionId: view.summary.id,
      type: 'reorder',
      lane: 'nextStep',
      orderedItemIds: ['runtime-1', 'user-b', 'user-a'],
      expectedRevision: 11,
      clientOperationId: 'reorder-mixed-lane',
    });
  });

  it('dismisses a failed queue mutation even after the queue becomes empty', async () => {
    connectedTerminal();
    const view = steerableView();
    let publish: ((next: AiSessionView) => void) | undefined;
    const mutateInbox = vi.fn().mockRejectedValueOnce(new Error('item already claimed'));
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
      subscribe: vi.fn((_id, callback) => { publish = callback; return () => undefined; }),
      mutateInbox,
    });
    const { result } = renderHook(() => useAiSessionController({
      scope: 'terminal',
      adapter: agent,
      operationId: () => 'dismiss-op',
    }));
    await waitFor(() => expect(result.current.view?.revision).toBe(7));

    act(() => result.current.removeQueueItem(view.inbox[0]));
    await waitFor(() => expect(result.current.queueMutation?.status).toBe('failed'));
    act(() => publish?.({ ...view, revision: 8, inbox: [] }));
    expect(result.current.queueMutation?.status).toBe('failed');

    act(() => result.current.dismissQueueMutation());
    expect(result.current.queueMutation).toBeNull();
  });

  it('merges encoded document drafts safely when an edit recall commits after navigating away', async () => {
    connectedTerminal();
    const { encodeDocumentMessage, decodeDocumentMessage } = await import('@/lib/ai/document-message');
    const existingDoc = encodeDocumentMessage('existing note', [{ id: 'doc-1', name: 'a.txt', size: 3, text: 'aaa' }]);
    const recalledDoc = encodeDocumentMessage('recalled note', [{ id: 'doc-2', name: 'b.txt', size: 3, text: 'bbb' }]);
    const view: AiSessionView = {
      ...steerableView(),
      inbox: [{ id: 'queued-doc', clientSubmissionId: 'queued-doc', lane: 'nextTurn', content: recalledDoc, state: 'queued', source: 'user' }],
    };
    let resolveRemove: (() => void) | undefined;
    const mutateInbox = vi.fn(() => new Promise<void>((resolve) => { resolveRemove = resolve; }));
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
      mutateInbox,
    });
    const { result } = renderHook(() => useAiSessionController({
      scope: 'terminal',
      adapter: agent,
      operationId: () => 'away-doc-edit',
    }));
    await waitFor(() => expect(result.current.view?.summary.id).toBe(view.summary.id));
    act(() => result.current.setDraft(existingDoc));

    let editPromise!: Promise<boolean>;
    act(() => { editPromise = result.current.editQueueItem(view.inbox[0]); });
    await waitFor(() => expect(mutateInbox).toHaveBeenCalledOnce());
    act(() => result.current.newSession());
    await act(async () => {
      resolveRemove?.();
      await editPromise;
    });

    const saved = useAiDraftStore.getState().drafts[`agent:${view.summary.id}`];
    const decoded = decodeDocumentMessage(saved ?? '');
    expect(decoded.text).toBe('existing note\nrecalled note');
    expect(decoded.documents.map((doc) => doc.id)).toEqual(['doc-1', 'doc-2']);
  });

  it('does not flag terminal occupancy conflict when a subagent of the current session holds the terminal lease', async () => {
    connectedTerminal('terminal-1');
    const base = runningAgentView('agent-parent', 'terminal-1');
    const view: AiSessionView = {
      ...base,
      snapshot: {
        ...base.snapshot,
        value: {
          ...base.snapshot.value,
          header: {
            ...base.snapshot.value.header,
            executionSurface: 'boundTerminal',
          },
        },
      },
      subagents: [{
        sessionId: 'subagent-child',
        role: 'general',
        status: 'running',
        continuable: false,
      }],
    };
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
      submit: vi.fn(async (sessionId, input) => ({
        sessionId: sessionId ?? view.summary.id,
        clientOperationId: input.clientOperationId,
        mode: input.mode,
      })),
    });

    try {
      agentTerminalLeaseState.set({
        sessionId: 'terminal-1',
        agentSessionId: 'subagent-child',
        rootAgentSessionId: 'agent-parent',
        workspace: 'terminal',
        taskId: 'task-child',
        operationId: 'op-child',
        acquiredAtUnixMs: 1000,
        state: 'acquired',
        terminalOwned: true,
        inputBlocked: false,
        takeoverRequested: false,
        takeoverFailed: false,
        requestTakeover: () => undefined,
      });

      const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
      await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-parent'));

      expect(result.current.agentUnavailableReason).toBeNull();

      // Even without rootAgentSessionId, matching view.subagents avoids false conflict.
      act(() => {
        agentTerminalLeaseState.set({
          sessionId: 'terminal-1',
          agentSessionId: 'subagent-child',
          workspace: 'terminal',
          taskId: 'task-child',
          operationId: 'op-child-2',
          acquiredAtUnixMs: 1001,
          state: 'acquired',
          terminalOwned: true,
          inputBlocked: false,
          takeoverRequested: false,
          takeoverFailed: false,
          requestTakeover: () => undefined,
        });
      });
      expect(result.current.agentUnavailableReason).toBeNull();

      // An unrelated Agent task still blocks submission with the conflict warning.
      act(() => {
        agentTerminalLeaseState.set({
          sessionId: 'terminal-1',
          agentSessionId: 'subagent-other',
          rootAgentSessionId: 'agent-other',
          workspace: 'terminal',
          taskId: 'task-other',
          operationId: 'op-other',
          acquiredAtUnixMs: 1002,
          state: 'acquired',
          terminalOwned: true,
          inputBlocked: false,
          takeoverRequested: false,
          takeoverFailed: false,
          requestTakeover: () => undefined,
        });
      });
      expect(result.current.agentUnavailableReason).toBe(t('terminal.occupancy.submitBlocked'));
    } finally {
      agentTerminalLeaseState.clearAll();
    }
  });

  it('does not treat in-flight tools during a running turn as locked uncertain outcomes in the unavailable notice', async () => {
    connectedTerminal();
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        integrationState: 'unavailable',
        integrationReason: 'nativeStartupTimedOut',
        promptReady: false,
      })),
    }));
    const base = runningAgentView();
    const runningWithInFlightTool: AiSessionView = {
      ...base,
      status: 'running',
      summary: { ...base.summary, status: 'running' },
      snapshot: {
        kind: 'agent',
        value: {
          ...base.snapshot.value,
          status: 'running',
          uncertainNativeEffects: true,
          header: { ...base.snapshot.value.header, executionSurface: 'boundTerminal' },
        },
      },
    };
    const idleWithUncertainOutcome: AiSessionView = {
      ...runningWithInFlightTool,
      status: 'idle',
      summary: { ...runningWithInFlightTool.summary, status: 'idle' },
      snapshot: {
        kind: 'agent',
        value: {
          ...runningWithInFlightTool.snapshot.value,
          status: 'idle',
          uncertainNativeEffects: true,
        },
      },
    };
    let publish: ((view: AiSessionView) => void) | undefined;
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [runningWithInFlightTool.summary] })),
      open: vi.fn(async () => runningWithInFlightTool),
      subscribe: vi.fn((_id, listener) => {
        publish = listener;
        return () => undefined;
      }),
    });
    const { container } = render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    await waitFor(() => {
      const notice = container.querySelector('[data-slot="terminal-busy-notice"]');
      expect(notice).toHaveTextContent(t('agent.executionSurface.v1.nativeSshStartupTimedOutRunning'));
    });
    const runningNotice = container.querySelector('[data-slot="terminal-busy-notice"]');
    expect(runningNotice).not.toHaveTextContent(t('agent.executionSurface.v1.unavailableLockedDescription'));
    expect(screen.getByRole('button', { name: t('agent.executionSurface.v1.stopAndSwitchDirect') })).toBeEnabled();
    expect(screen.queryByRole('button', { name: t('ai.workspace.status.reconnect') })).not.toBeInTheDocument();

    act(() => publish?.(idleWithUncertainOutcome));
    await waitFor(() => {
      const notice = container.querySelector('[data-slot="terminal-busy-notice"]');
      expect(notice).toHaveTextContent(t('agent.executionSurface.v1.unavailableLockedDescription'));
    });
    expect(screen.getByRole('button', { name: t('ai.workspace.status.reconnect') })).toBeEnabled();
  });

  it('stops a running turn and switches to Direct when clicking stop-and-switch-Direct on an unavailable terminal', async () => {
    connectedTerminal();
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        integrationState: 'unavailable',
        integrationReason: 'nativeControlClosed',
        promptReady: false,
      })),
    }));
    const base = runningAgentView();
    const runningBound: AiSessionView = {
      ...base,
      status: 'running',
      summary: { ...base.summary, status: 'running' },
      snapshot: {
        kind: 'agent',
        value: {
          ...base.snapshot.value,
          status: 'running',
          header: { ...base.snapshot.value.header, executionSurface: 'boundTerminal' },
        },
      },
    };
    const idleBound: AiSessionView = {
      ...runningBound,
      status: 'idle',
      summary: { ...runningBound.summary, status: 'idle' },
      snapshot: {
        kind: 'agent',
        value: {
          ...runningBound.snapshot.value,
          status: 'idle',
        },
      },
    };
    let publish: ((view: AiSessionView) => void) | undefined;
    const stop = vi.fn(async () => undefined);
    const setExecutionSurface = vi.fn(async () => undefined);
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [runningBound.summary] })),
      open: vi.fn(async () => runningBound),
      subscribe: vi.fn((_id, listener) => {
        publish = listener;
        return () => undefined;
      }),
      stop,
      setExecutionSurface,
    });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    const button = await screen.findByRole('button', { name: t('agent.executionSurface.v1.stopAndSwitchDirect') });
    expect(button).toBeEnabled();
    await userEvent.click(button);

    expect(stop).toHaveBeenCalledWith(runningBound.summary.id);
    expect(setExecutionSurface).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: t('ai.workspace.terminalRecovery.stopping') })).toBeDisabled();

    act(() => publish?.(idleBound));
    await waitFor(() => {
      expect(setExecutionSurface).toHaveBeenCalledWith(runningBound.summary.id, 'direct');
    });
  });

  it('clears pending stop-and-switch-Direct when stop fails or uncertainNativeEffects remains after stopping', async () => {
    connectedTerminal();
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        integrationState: 'unavailable',
        integrationReason: 'nativeControlClosed',
        promptReady: false,
      })),
    }));
    const base = runningAgentView();
    const runningBound: AiSessionView = {
      ...base,
      status: 'running',
      summary: { ...base.summary, status: 'running' },
      snapshot: {
        kind: 'agent',
        value: {
          ...base.snapshot.value,
          status: 'running',
          header: { ...base.snapshot.value.header, executionSurface: 'boundTerminal' },
        },
      },
    };
    const idleUncertain: AiSessionView = {
      ...runningBound,
      status: 'idle',
      summary: { ...runningBound.summary, status: 'idle' },
      snapshot: {
        kind: 'agent',
        value: {
          ...runningBound.snapshot.value,
          status: 'idle',
          uncertainNativeEffects: true,
        },
      },
    };
    let publish: ((view: AiSessionView) => void) | undefined;
    const stop = vi.fn()
      .mockRejectedValueOnce(new Error('stop failed'))
      .mockResolvedValueOnce(undefined);
    const setExecutionSurface = vi.fn(async () => undefined);
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [runningBound.summary] })),
      open: vi.fn(async () => runningBound),
      subscribe: vi.fn((_id, listener) => {
        publish = listener;
        return () => undefined;
      }),
      stop,
      setExecutionSurface,
    });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    // First attempt fails to stop: button must recover from "Stopping..." so user can retry.
    await userEvent.click(await screen.findByRole('button', { name: t('agent.executionSurface.v1.stopAndSwitchDirect') }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: t('agent.executionSurface.v1.stopAndSwitchDirect') })).toBeEnabled();
    });

    // Second attempt stops, but uncertainNativeEffects remains: must NOT auto-switch to Direct.
    await userEvent.click(screen.getByRole('button', { name: t('agent.executionSurface.v1.stopAndSwitchDirect') }));
    act(() => publish?.(idleUncertain));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: t('ai.workspace.status.reconnect') })).toBeEnabled();
    });
    expect(setExecutionSurface).not.toHaveBeenCalled();
  });

  it('does not attach the active terminal reconnect button to a read-only history session from another host', async () => {
    connectedTerminal();
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => (
        session.sessionId === 'terminal-1' ? { ...session, status: 'disconnected' } : session
      )),
    }));
    const otherHostSession = runningAgentView('agent-other-host', 'terminal-other');
    if (otherHostSession.snapshot.kind !== 'agent') throw new Error('Agent fixture required');
    const historyView: AiSessionView = {
      ...otherHostSession,
      status: 'idle',
      summary: { ...otherHostSession.summary, status: 'idle', title: 'Other host history' },
      snapshot: {
        kind: 'agent',
        value: {
          ...otherHostSession.snapshot.value,
          status: 'idle',
          ended: true,
          header: {
            ...otherHostSession.snapshot.value.header,
            target: {
              kind: 'remote',
              targetId: 'terminal-other',
              sessionId: 'terminal-other',
              profileId: 'p-other',
              host: 'other.example.test',
              port: 22,
              username: 'other',
            },
          },
        },
      },
    };
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [historyView.summary] })),
      open: vi.fn(async () => historyView),
    });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    await waitFor(() => {
      const dock = screen.getByRole('status', { name: t('agent.availability.title') });
      expect(dock).toHaveTextContent(t('ai.workspace.sessions.recoveryTitleRemoteDisconnected'));
      expect(dock).toHaveTextContent('other@other.example.test:22');
      expect(dock).toHaveTextContent(t('ai.workspace.sessions.recoveryDescriptionNewConnection'));
    });
    expect(screen.getByRole('button', { name: t('ai.workspace.sessions.actionNewConnection') })).toBeInTheDocument();
    expect(screen.queryByTestId('ai-workspace-composer')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: t('ai.workspace.status.reconnect') })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: t('ai.workspace.status.openSettings') })).not.toBeInTheDocument();
  });

  it('shows the connecting context label instead of disconnected while a terminal is connecting', () => {
    useTerminalStore.setState({
      activeSessionId: 'terminal-connecting',
      sessions: [{
        sessionId: 'terminal-connecting',
        title: 'Connecting host',
        host: '10.0.0.9',
        port: 22,
        username: 'ops',
        status: 'connecting',
      }],
    });
    const agent = adapter();
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    expect(screen.getByText(t('ai.terminal.connectingContext', { target: 'ops@10.0.0.9:22' }))).toBeVisible();
    expect(screen.queryByText(t('ai.terminal.disconnectedContext', { target: 'ops@10.0.0.9:22' }))).not.toBeInTheDocument();
  });

  it('hides the terminal disconnected notice while a dropped terminal is auto-reconnecting', () => {
    useTerminalStore.setState({
      activeSessionId: 'terminal-reconnecting',
      sessions: [{
        sessionId: 'terminal-reconnecting',
        title: 'Reconnecting host',
        host: '10.0.0.9',
        port: 22,
        username: 'ops',
        status: 'error',
        reconnecting: true,
      }],
    });
    const agent = adapter();
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    expect(screen.getByText(t('ai.terminal.reconnectingContext', { target: 'ops@10.0.0.9:22' }))).toBeVisible();
    expect(screen.queryByText(t('agent.availability.terminalDisconnected'))).not.toBeInTheDocument();
  });

  it('shows the remote host sandbox trigger in the AI composer toolbar for saved SSH profiles', async () => {
    const { useProfileStore } = await import('@/stores/profileStore');
    const prevProfiles = useProfileStore.getState().profiles;
    try {
      useProfileStore.setState({
        profiles: [{
          id: 'p-remote-1',
          name: 'Prod Web',
          host: '10.0.0.22',
          port: 22,
          username: 'ops',
          authMethod: 'password',
          sandboxMode: 'clientReadOnly',
          createdAt: 1,
          updatedAt: 1,
        }],
      });
      useTerminalStore.setState({
        activeSessionId: 'terminal-remote-1',
        sessions: [{
          sessionId: 'terminal-remote-1',
          profileId: 'p-remote-1',
          title: 'Prod Web',
          host: '10.0.0.22',
          port: 22,
          username: 'ops',
          status: 'connected',
        }],
      });
      const agent = adapter();
      render(<AiWorkspaceController scope="terminal" adapter={agent} />);

      const trigger = await screen.findByRole('button', { name: t('connection.sandbox.badge.clientReadOnly') });
      expect(trigger).toHaveAttribute('data-slot', 'ai-composer-remote-sandbox-trigger');
      expect(trigger).toHaveClass('ai-sandbox-trigger');

      fireEvent.click(trigger);
      expect(await screen.findByText('ops@10.0.0.22:22')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: t('connection.sandbox.manage') })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: t('connection.sudo.manage') })).toBeInTheDocument();
    } finally {
      useProfileStore.setState({ profiles: prevProfiles });
    }
  });

  it('notifies with a deduplicated readable toast only when terminal reconnect changes permission mode', async () => {
    const infoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '');
    try {
      const makeView = (sessionId: string, terminalId: string, mode: 'operator' | 'scopedAutopilot' | 'requestApproval'): AiSessionView => {
        const base = runningAgentView(sessionId, terminalId);
        return {
          ...base,
          status: 'idle',
          summary: { ...base.summary, status: 'idle' },
          snapshot: {
            kind: 'agent',
            value: {
              ...base.snapshot.value,
              status: 'idle',
              ended: false,
              header: {
                ...base.snapshot.value.header,
                executionSurface: 'direct',
                permissionMode: mode,
              },
            },
          },
        };
      };

      // Case 1: In-place reconnect preserves full access without firing a reset toast.
      useTerminalStore.setState({
        activeSessionId: 'terminal-reconnected',
        sessions: [{
          sessionId: 'terminal-reconnected',
          replacesSessionId: 'terminal-old',
          brokerReplacedSessionIds: ['terminal-old'],
          title: 'prod',
          host: 'example.test',
          port: 22,
          username: 'tester',
          status: 'connected',
        }],
      });
      const beforePreserved = makeView('agent-preserved', 'terminal-old', 'operator');
      const afterPreserved = makeView('agent-preserved', 'terminal-reconnected', 'operator');
      const reconnectPreserved = vi.fn(async () => afterPreserved);
      const preservedAdapter = adapter({
        list: vi.fn(async () => ({ sessions: [beforePreserved.summary] })),
        open: vi.fn(async () => beforePreserved),
        reconnectTerminal: reconnectPreserved,
      });
      const preservedHook = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: preservedAdapter }));
      act(() => preservedHook.result.current.openSession(beforePreserved.summary));
      await waitFor(() => expect(reconnectPreserved).toHaveBeenCalledWith('agent-preserved', 'terminal-old', 'terminal-reconnected'));
      await waitFor(() => expect(preservedHook.result.current.selectedPermission).toBe('fullAccess'));
      expect(infoSpy).not.toHaveBeenCalled();
      preservedHook.unmount();

      // Case 2: Cold restore / cross-connection rebind lowers permission and reports a deduplicated readable toast.
      useTerminalStore.setState({
        activeSessionId: 'terminal-fresh',
        sessions: [{
          sessionId: 'terminal-fresh',
          title: 'prod',
          host: 'example.test',
          port: 22,
          username: 'tester',
          status: 'connected',
        }],
      });
      const beforeReset = makeView('agent-reset', 'terminal-old', 'operator');
      const afterReset = makeView('agent-reset', 'terminal-fresh', 'scopedAutopilot');
      const reconnectReset = vi.fn(async () => afterReset);
      const resetAdapter = adapter({
        list: vi.fn(async () => ({ sessions: [beforeReset.summary] })),
        open: vi.fn(async () => beforeReset),
        reconnectTerminal: reconnectReset,
      });
      const resetHook = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: resetAdapter }));
      act(() => resetHook.result.current.openSession(beforeReset.summary));
      await waitFor(() => expect(resetHook.result.current.view?.summary.id).toBe('agent-reset'));
      await waitFor(() => expect(resetHook.result.current.continueOnReconnectedTerminal).toBeTruthy());
      act(() => resetHook.result.current.continueOnReconnectedTerminal?.());
      await waitFor(() => expect(reconnectReset).toHaveBeenCalledWith('agent-reset', 'terminal-old', 'terminal-fresh'));
      await waitFor(() => expect(resetHook.result.current.selectedPermission).toBe('autoApproveReadOnly'));
      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(infoSpy).toHaveBeenCalledWith(
        t('ai.workspace.reconnectPermissionReset', { mode: t('agent.permission.autoApproveReadOnly') }),
        { id: 'reconnect-permission:agent-reset:terminal-fresh' },
      );
      resetHook.unmount();
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('delays reconnect busy visibility and retains the prior error across fast retries until settled', async () => {
    vi.useFakeTimers();
    try {
      useTerminalStore.setState({
        activeSessionId: 'terminal-fresh',
        sessions: [{
          sessionId: 'terminal-fresh',
          title: 'prod',
          host: 'example.test',
          port: 22,
          username: 'tester',
          status: 'connected',
        }],
      });
      const base = runningAgentView('agent-retry', 'terminal-old');
      const beforeView: AiSessionView = {
        ...base,
        status: 'idle',
        summary: { ...base.summary, status: 'idle' },
        snapshot: {
          kind: 'agent',
          value: {
            ...base.snapshot.value,
            status: 'idle',
            ended: false,
            header: { ...base.snapshot.value.header, executionSurface: 'direct' },
          },
        },
      };
      const afterView: AiSessionView = {
        ...beforeView,
        snapshot: {
          kind: 'agent',
          value: {
            ...beforeView.snapshot.value,
            header: {
              ...beforeView.snapshot.value.header,
              target: { ...beforeView.snapshot.value.header.target!, sessionId: 'terminal-fresh' },
            },
          },
        },
      };

      let resolveAttempt!: (value: AiSessionView) => void;
      let rejectAttempt!: (reason?: unknown) => void;
      const reconnectTerminal = vi.fn(() => new Promise<AiSessionView>((resolve, reject) => {
        resolveAttempt = resolve;
        rejectAttempt = reject;
      }));
      const testAdapter = adapter({
        list: vi.fn(async () => ({ sessions: [beforeView.summary] })),
        open: vi.fn(async () => beforeView),
        reconnectTerminal,
      });
      const hook = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: testAdapter }));
      act(() => hook.result.current.openSession(beforeView.summary));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(hook.result.current.continueOnReconnectedTerminal).toBeTruthy();

      // Fast failure (<150ms): never flashes busy visible and keeps description copy stable.
      act(() => hook.result.current.continueOnReconnectedTerminal?.());
      expect(hook.result.current.terminalReconnectBusy).toBe(true);
      expect(hook.result.current.terminalReconnectBusyVisible).toBe(false);
      expect(hook.result.current.agentUnavailableReason).toBe(t('ai.workspace.reconnectAvailable'));

      // Duplicate clicks during the delay window are ignored.
      act(() => hook.result.current.continueOnReconnectedTerminal?.());
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(reconnectTerminal).toHaveBeenCalledTimes(1);

      await act(async () => {
        rejectAttempt(new Error('terminal reconnect requires a settled driver'));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(hook.result.current.terminalReconnectBusy).toBe(false);
      expect(hook.result.current.terminalReconnectBusyVisible).toBe(false);
      const firstError = hook.result.current.composer.lastError;
      expect(firstError?.message).toBe(t('ai.workspace.reconnectUnsettled'));

      // Second attempt: retains the existing error while in flight, exposes busy indicator after 150ms,
      // and clears the error once verification succeeds.
      act(() => hook.result.current.continueOnReconnectedTerminal?.());
      expect(hook.result.current.composer.lastError).toBe(firstError);
      expect(hook.result.current.terminalReconnectBusyVisible).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      expect(reconnectTerminal).toHaveBeenCalledTimes(2);
      expect(hook.result.current.terminalReconnectBusyVisible).toBe(true);
      expect(hook.result.current.agentUnavailableReason).toBe(t('ai.workspace.reconnectAvailable'));

      await act(async () => {
        resolveAttempt(afterView);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(hook.result.current.terminalReconnectBusy).toBe(false);
      expect(hook.result.current.terminalReconnectBusyVisible).toBe(false);
      expect(hook.result.current.composer.lastError).toBeNull();
      hook.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('wires Continue generation through AiWorkspaceController without overwriting the current draft', async () => {
    connectedTerminal('terminal-1');
    const base = runningAgentView('agent-interrupted', 'terminal-1');
    const interruptedView: AiSessionView = {
      ...base,
      status: 'idle',
      summary: { ...base.summary, status: 'idle' },
      snapshot: { ...base.snapshot, value: { ...base.snapshot.value, status: 'idle' } },
      nodes: [{
        kind: 'assistantMessage',
        key: 'assistant:turn-1:0',
        sourceKind: 'agent',
        sessionId: 'agent-interrupted',
        turnId: 'turn-1',
        stepId: 'step-1',
        messageId: 'msg-1',
        requestId: 'req-1',
        firstSeq: 2,
        lastSeq: 3,
        timestamp: '2026-09-03T00:00:00.000Z',
        blocks: [{ type: 'text', text: 'Partial answer before interruption' }],
        state: 'interrupted',
      }],
    };
    const submit = vi.fn(async () => ({
      sessionId: 'agent-interrupted',
      clientOperationId: 'op-continue',
      mode: 'nextTurn' as const,
      revision: 2,
    }));
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [interruptedView.summary] })),
      open: vi.fn(async () => interruptedView),
      submit,
    });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);
    const continueButton = await screen.findByRole('button', { name: t('ai.workspace.continueGeneration') });
    fireEvent.click(continueButton);
    await waitFor(() => expect(submit).toHaveBeenCalledWith(
      'agent-interrupted',
      expect.objectContaining({
        content: t('ai.workspace.continuePrompt'),
      }),
    ));
  });

  it('switches to the bound terminal when opening a cross-terminal history session without clobbering the previous terminal visit', async () => {
    useTerminalStore.setState({
      activeSessionId: 'terminal-a',
      sessions: [
        { sessionId: 'terminal-a', title: 'host-a', host: 'a.test', port: 22, username: 'tester', status: 'connected' },
        { sessionId: 'terminal-b', title: 'host-b', host: 'b.test', port: 22, username: 'tester', status: 'connected' },
      ],
    });
    const baseA = runningAgentView('agent-a', 'terminal-a');
    const baseB = runningAgentView('agent-b', 'terminal-b');
    const viewA: AiSessionView = {
      ...baseA,
      summary: {
        ...baseA.summary,
        updatedAt: '2026-09-03T00:00:10.000Z',
        scopeKey: terminalLoginScopeKey({ host: 'a.test', port: 22, username: 'tester' })!,
      },
    };
    const viewB: AiSessionView = {
      ...baseB,
      summary: {
        ...baseB.summary,
        updatedAt: '2026-09-03T00:00:05.000Z',
        scopeKey: terminalLoginScopeKey({ host: 'b.test', port: 22, username: 'tester' })!,
      },
    };
    const views = new Map([['agent-a', viewA], ['agent-b', viewB]]);
    const agent = adapter({
      list: vi.fn(async (query?: { scopeKey?: string }) => ({
        sessions: [viewA.summary, viewB.summary].filter(
          (item) => !query?.scopeKey || item.scopeKey === query.scopeKey,
        ),
      })),
      open: vi.fn(async (id: string) => views.get(id)!),
    });
    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-a'));

    // Seed an unrelated closed failed draft on terminal-b's workspace memory; opening agent-b must not inherit it.
    const memory = submissionMemoryFor(agent);
    const staleTerminalBContext = { key: 'agent:terminal:terminal-b' };
    let staleState = createAiComposerState({ sessionId: 'agent-old-b', runtimeStatus: 'idle' });
    staleState = reduceAiComposer(staleState, {
      type: 'submit.requested', content: 'old failed message', gesture: 'primary', accelerated: false,
      clientOperationId: 'stale-b-op', now: 1, hasProvider: true, canCreateSession: true,
    }).state;
    staleState = reduceAiComposer(staleState, {
      type: 'submit.failed', clientOperationId: 'stale-b-op',
      error: { kind: 'offline', message: 'Offline', retryable: true },
    }).state;
    memory.remember(staleTerminalBContext, staleState);
    memory.close(staleTerminalBContext);

    act(() => result.current.openSession(viewB.summary));
    await waitFor(() => expect(useTerminalStore.getState().activeSessionId).toBe('terminal-b'));
    await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-b'));
    expect(result.current.composer.failedDrafts).toEqual([]);

    // Switching back to terminal-a restores agent-a rather than agent-b.
    act(() => useTerminalStore.getState().setActiveSession('terminal-a'));
    await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-a'));
  });

  it('intercepts /compact locally, blocks concurrent submissions while compacting, and preserves draft when busy', async () => {
    connectedTerminal('terminal-1');
    const base = runningAgentView('agent-compact-1', 'terminal-1');
    const idleView: AiSessionView = {
      ...base,
      status: 'idle',
      summary: { ...base.summary, status: 'idle' },
      snapshot: { ...base.snapshot, value: { ...base.snapshot.value, status: 'idle' } },
    };
    const compactedView: AiSessionView = {
      ...idleView,
      contextUsage: {
        source: 'pending',
        usedTokens: null,
        contextWindow: 128_000,
        afterCompaction: true,
      },
    };
    const submit = vi.fn(async () => ({
      sessionId: 'agent-compact-1',
      clientOperationId: 'op-1',
      mode: 'nextTurn' as const,
      revision: 2,
    }));
    let resolveCompact!: (view: AiSessionView) => void;
    const compactSession = vi.fn(() => new Promise<AiSessionView>((resolve) => {
      resolveCompact = resolve;
    }));
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [idleView.summary] })),
      open: vi.fn(async () => idleView),
      submit,
      compactSession,
    });

    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-compact-1'));

    act(() => {
      result.current.setDraft('/compact');
    });
    act(() => {
      result.current.submit('keyboard');
    });

    await waitFor(() => expect(compactSession).toHaveBeenCalledWith('agent-compact-1'));
    expect(result.current.compacting).toBe(true);
    expect(result.current.composer.draft).toBe('');

    // Submitting a normal message or another /compact while compacting must not dispatch.
    act(() => {
      result.current.setDraft('concurrent prompt');
    });
    act(() => {
      result.current.submit('keyboard');
    });
    expect(submit).not.toHaveBeenCalled();
    expect(result.current.composer.draft).toBe('concurrent prompt');

    act(() => {
      result.current.setDraft('/compact');
    });
    act(() => {
      result.current.submit('keyboard');
    });
    expect(compactSession).toHaveBeenCalledTimes(1);
    expect(result.current.composer.draft).toBe('/compact');

    act(() => {
      resolveCompact(compactedView);
    });
    await waitFor(() => expect(result.current.compacting).toBe(false));
    await waitFor(() => expect(result.current.view?.contextUsage?.afterCompaction).toBe(true));
  });

  it('starts a new session via AiWorkspaceController on store requestNewSession and shellspan:new-ai-session event', async () => {
    connectedTerminal('terminal-1');
    const view = runningAgentView('agent-reset-1', 'terminal-1');
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [view.summary] })),
      open: vi.fn(async () => view),
    });

    useAiPanelStore.setState({ pendingNewSessionScope: null });
    render(<AiWorkspaceController scope="terminal" adapter={agent} />);
    await waitFor(() => expect(useAiPanelStore.getState().activeSessionByScope.terminal).toBe('agent-reset-1'));

    act(() => {
      useAiPanelStore.getState().requestNewSession('terminal');
    });
    await waitFor(() => expect(useAiPanelStore.getState().activeSessionByScope.terminal).toBeNull());
    expect(useAiPanelStore.getState().pendingNewSessionScope).toBeNull();

    // Re-open and also verify the legacy custom event remains scoped.
    act(() => {
      useAiPanelStore.getState().requestOpenSession('agent-reset-1');
    });
    await waitFor(() => expect(useAiPanelStore.getState().activeSessionByScope.terminal).toBe('agent-reset-1'));

    act(() => {
      document.dispatchEvent(new CustomEvent('shellspan:new-ai-session', { detail: { scope: 'workbench' } }));
    });
    expect(useAiPanelStore.getState().activeSessionByScope.terminal).toBe('agent-reset-1');

    act(() => {
      document.dispatchEvent(new CustomEvent('shellspan:new-ai-session', { detail: { scope: 'terminal' } }));
    });
    await waitFor(() => expect(useAiPanelStore.getState().activeSessionByScope.terminal).toBeNull());
  });

  it('offers Reconnect terminal and Continue in Direct instead of Verify and continue when a reconnected bound-terminal loses integration', async () => {
    useTerminalStore.setState({
      activeSessionId: 'terminal-new',
      sessions: [{
        sessionId: 'terminal-new',
        replacesSessionId: 'terminal-old',
        replacedSessionIds: ['terminal-old'],
        brokerReplacedSessionIds: ['terminal-old'],
        title: 'Remote',
        host: '8.216.9.10',
        port: 22,
        username: 'root',
        profileId: 'p-remote',
        status: 'connected',
        integrationState: 'unavailable',
        integrationReason: 'nativeUploadFailed',
        promptReady: false,
      }],
    });
    const base = runningAgentView('agent-visible', 'terminal-old');
    if (base.snapshot.kind !== 'agent') throw new Error('Agent fixture required');
    const previousVisible: AiSessionView = {
      ...base,
      status: 'idle',
      summary: { ...base.summary, status: 'idle' },
      snapshot: {
        kind: 'agent',
        value: {
          ...base.snapshot.value,
          status: 'idle',
          ended: false,
          header: {
            ...base.snapshot.value.header,
            executionSurface: 'boundTerminal',
            target: {
              kind: 'remote',
              targetId: 'terminal-old',
              sessionId: 'terminal-old',
              profileId: 'p-remote',
              host: '8.216.9.10',
              port: 22,
              username: 'root',
            },
          },
          recovery: { kind: 'terminal', status: 'none', summary: '', lastCommittedSeq: 10 },
        },
      },
    };
    const reconnectTerminal = vi.fn();
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [previousVisible.summary] })),
      open: vi.fn(async () => previousVisible),
      reconnectTerminal,
    });

    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-visible'));

    expect(result.current.continueOnReconnectedTerminal).toBeNull();
    expect(result.current.boundTerminalReconnectUnavailable).toBe(true);
    expect(result.current.agentUnavailableTone).toBe('warning');
    expect(result.current.agentUnavailableAction).toBe('reconnect');
    expect(result.current.agentUnavailableReason).toBe(t('ai.workspace.reconnectUploadFailed'));
    expect(result.current.historicalContinuationAvailable).toBe(false);
    expect(result.current.continueReconnectedInDirect).toBeTruthy();
    expect(reconnectTerminal).not.toHaveBeenCalled();

    // Non-retryable host limitation drops the reconnect button and promotes Continue in Direct.
    act(() => {
      useTerminalStore.setState((state) => ({
        sessions: state.sessions.map((session) => ({
          ...session,
          integrationReason: 'unsupportedRemoteShell',
        })),
      }));
    });
    expect(result.current.agentUnavailableAction).toBe('continueInDirect');
    expect(result.current.agentUnavailableReason).toBe(t('ai.workspace.reconnectUnsupportedShell'));

    // Initializing integration shows a neutral initializing notice without dead-end actions.
    act(() => {
      useTerminalStore.setState((state) => ({
        sessions: state.sessions.map((session) => ({
          ...session,
          integrationState: 'initializing',
          integrationReason: undefined,
        })),
      }));
    });
    expect(result.current.agentUnavailableAction).toBe('none');
    expect(result.current.agentUnavailableTone).toBe('info');
    expect(result.current.agentUnavailableReason).toBe(t('ai.workspace.reconnectInitializing'));

    // Opting into Direct unlocks historical continuation and switches surface to Direct.
    act(() => {
      useTerminalStore.setState((state) => ({
        sessions: state.sessions.map((session) => ({
          ...session,
          integrationState: 'unavailable',
          integrationReason: 'nativeUploadFailed',
        })),
      }));
    });
    act(() => result.current.setDraft('Continue investigating'));
    act(() => result.current.continueReconnectedInDirect?.());
    expect(result.current.historicalContinuationAvailable).toBe(true);
    expect(result.current.selectedExecutionSurface).toBe('direct');
    expect(result.current.agentUnavailableReason).toBeNull();
    expect(result.current.composer.draft).toBe('Continue investigating');
  });

  it('stays on a new conversation and preserves unsent draft when reconnecting a terminal with prior history', async () => {
    useTerminalStore.setState({
      activeSessionId: 'terminal-old',
      sessions: [{
        sessionId: 'terminal-old',
        title: 'Remote',
        host: '8.216.9.10',
        port: 22,
        username: 'root',
        profileId: 'p-remote',
        status: 'connected',
      }],
    });
    const base = runningAgentView('agent-recent', 'terminal-old');
    if (base.snapshot.kind !== 'agent') throw new Error('Agent fixture required');
    const recent: AiSessionView = {
      ...base,
      status: 'idle',
      summary: { ...base.summary, status: 'idle', targetId: 'terminal-terminal-old' },
      snapshot: {
        kind: 'agent',
        value: {
          ...base.snapshot.value,
          status: 'idle',
          ended: false,
          header: {
            ...base.snapshot.value.header,
            target: {
              kind: 'remote',
              targetId: 'terminal-terminal-old',
              sessionId: 'terminal-old',
              profileId: 'p-remote',
              host: '8.216.9.10',
              port: 22,
              username: 'root',
            },
          },
        },
      },
    };
    const list = vi.fn(async (query?: { targetId?: string }) => ({
      sessions: query?.targetId === 'terminal-terminal-old' ? [recent.summary] : [],
    }));
    const open = vi.fn(async () => recent);
    const reconnectTerminal = vi.fn();
    const agent = adapter({ list, open, reconnectTerminal });

    const { result } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-recent'));

    // Start a new conversation on the current terminal before reconnecting it.
    act(() => result.current.newSession());
    expect(result.current.view).toBeNull();
    expect(result.current.composer.sessionId).toBeNull();
    list.mockClear();
    open.mockClear();

    act(() => {
      useTerminalStore.setState({
        activeSessionId: 'terminal-new',
        sessions: [{
          sessionId: 'terminal-new',
          replacesSessionId: 'terminal-old',
          replacedSessionIds: ['terminal-old'],
          brokerReplacedSessionIds: ['terminal-old'],
          title: 'Remote',
          host: '8.216.9.10',
          port: 22,
          username: 'root',
          profileId: 'p-remote',
          status: 'connected',
          integrationState: 'ready',
          promptReady: true,
        }],
      });
    });

    await waitFor(() => expect(result.current.canStartAgent).toBe(true));
    expect(result.current.view).toBeNull();
    expect(result.current.composer.sessionId).toBeNull();
    expect(list).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(reconnectTerminal).not.toHaveBeenCalled();

    // Typing a draft in the new conversation and reconnecting again preserves the draft.
    act(() => result.current.setDraft('check service status'));
    act(() => {
      useTerminalStore.setState({
        activeSessionId: 'terminal-newer',
        sessions: [{
          sessionId: 'terminal-newer',
          replacesSessionId: 'terminal-new',
          replacedSessionIds: ['terminal-old', 'terminal-new'],
          brokerReplacedSessionIds: ['terminal-old', 'terminal-new'],
          title: 'Remote',
          host: '8.216.9.10',
          port: 22,
          username: 'root',
          profileId: 'p-remote',
          status: 'connected',
          integrationState: 'ready',
          promptReady: true,
        }],
      });
    });

    await waitFor(() => expect(result.current.composer.draft).toBe('check service status'));
    expect(result.current.view).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(reconnectTerminal).not.toHaveBeenCalled();
  });

  it('keeps a background-reconnected tab on new conversation after switching away and back, while fresh mounts still restore predecessor history', async () => {
    useTerminalStore.setState({
      activeSessionId: 'terminal-a',
      sessions: [
        { sessionId: 'terminal-a', title: 'host-a', host: 'a.test', port: 22, username: 'root', profileId: 'p-a', status: 'connected' },
        { sessionId: 'terminal-b', title: 'host-b', host: 'b.test', port: 22, username: 'root', profileId: 'p-b', status: 'connected' },
      ],
    });
    const baseA = runningAgentView('agent-a', 'terminal-a');
    if (baseA.snapshot.kind !== 'agent') throw new Error('Agent fixture required');
    const viewA: AiSessionView = {
      ...baseA,
      status: 'idle',
      summary: { ...baseA.summary, status: 'idle', targetId: 'terminal-terminal-a' },
      snapshot: {
        kind: 'agent',
        value: {
          ...baseA.snapshot.value,
          status: 'idle',
          ended: false,
          header: {
            ...baseA.snapshot.value.header,
            target: {
              kind: 'remote',
              targetId: 'terminal-terminal-a',
              sessionId: 'terminal-a',
              profileId: 'p-a',
              host: 'a.test',
              port: 22,
              username: 'root',
            },
          },
        },
      },
    };
    const list = vi.fn(async (query?: { targetId?: string }) => ({
      sessions: query?.targetId === 'terminal-terminal-a' ? [viewA.summary] : [],
    }));
    const open = vi.fn(async () => viewA);
    const agent = adapter({ list, open });

    const { result, unmount } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(result.current.view?.summary.id).toBe('agent-a'));

    // Start a new conversation (with empty draft) on terminal-a, switch to terminal-b, reconnect terminal-a in background, then switch back.
    act(() => result.current.newSession());
    act(() => useTerminalStore.getState().setActiveSession('terminal-b'));
    await waitFor(() => expect(result.current.view).toBeNull());

    list.mockClear();
    open.mockClear();
    act(() => {
      useTerminalStore.setState({
        activeSessionId: 'terminal-b',
        sessions: [
          {
            sessionId: 'terminal-a-reconnected',
            replacesSessionId: 'terminal-a',
            replacedSessionIds: ['terminal-a'],
            title: 'host-a',
            host: 'a.test',
            port: 22,
            username: 'root',
            profileId: 'p-a',
            status: 'connected',
          },
          { sessionId: 'terminal-b', title: 'host-b', host: 'b.test', port: 22, username: 'root', profileId: 'p-b', status: 'connected' },
        ],
      });
    });

    act(() => useTerminalStore.getState().setActiveSession('terminal-a-reconnected'));
    await waitFor(() => expect(result.current.canStartAgent).toBe(true));
    expect(result.current.view).toBeNull();
    expect(result.current.composer.draft).toBe('');
    expect(list).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();

    // Also verify draft migration when switching away and back across a background reconnect.
    act(() => result.current.setDraft('fresh prompt for host-a'));
    act(() => useTerminalStore.getState().setActiveSession('terminal-b'));
    await waitFor(() => expect(result.current.composer.draft).toBe(''));
    act(() => {
      useTerminalStore.setState({
        activeSessionId: 'terminal-b',
        sessions: [
          {
            sessionId: 'terminal-a-reconnected-2',
            replacesSessionId: 'terminal-a-reconnected',
            replacedSessionIds: ['terminal-a', 'terminal-a-reconnected'],
            title: 'host-a',
            host: 'a.test',
            port: 22,
            username: 'root',
            profileId: 'p-a',
            status: 'connected',
          },
          { sessionId: 'terminal-b', title: 'host-b', host: 'b.test', port: 22, username: 'root', profileId: 'p-b', status: 'connected' },
        ],
      });
    });
    act(() => useTerminalStore.getState().setActiveSession('terminal-a-reconnected-2'));
    await waitFor(() => expect(result.current.composer.draft).toBe('fresh prompt for host-a'));
    expect(result.current.view).toBeNull();
    expect(open).not.toHaveBeenCalled();
    unmount();

    // A panel that was closed during reconnect (with no unsent new-conversation draft) still restores predecessor history on mount.
    useAiDraftStore.getState().saveDraft('new:agent:terminal:terminal-a-reconnected-2', '');
    const fresh = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(fresh.result.current.view?.summary.id).toBe('agent-a'));
    fresh.unmount();
  });

  it('preserves image drafts and unsent text across direct, background, repeated, and remounted terminal reconnects', async () => {
    const sampleImage = { name: 'screenshot.png', mediaType: 'image/png', data: 'aGVsbG8=' };
    const storedDrafts = new Map<string, import('@/lib/ai/image-drafts').ImageDraft>();
    const readSpy = vi.spyOn(tauri, 'invokeReadImageDrafts').mockImplementation(async (input) => (
      input.keys
        .map((key) => storedDrafts.get(key))
        .filter((item): item is import('@/lib/ai/image-drafts').ImageDraft => item !== undefined)
    ));
    const commitSpy = vi.spyOn(tauri, 'invokeCommitImageDrafts').mockImplementation(async (input) => {
      for (const check of input.checks) {
        const current = storedDrafts.get(check.owner)?.revision ?? 0;
        if (current !== check.revision) throw new Error('IMAGE_DRAFT_CONFLICT');
      }
      for (const draft of input.writes) storedDrafts.set(draft.owner, draft);
      for (const key of input.deletes) storedDrafts.delete(key);
    });

    try {
      storedDrafts.set('new:agent:terminal:terminal-img-1', {
        owner: 'new:agent:terminal:terminal-img-1',
        revision: 1,
        text: '',
        images: [sampleImage],
      });
      useTerminalStore.setState({
        activeSessionId: 'terminal-img-1',
        sessions: [
          {
            sessionId: 'terminal-img-1',
            title: 'host-img',
            host: 'img.test',
            port: 22,
            username: 'root',
            profileId: 'p-img',
            status: 'connected',
          },
          {
            sessionId: 'terminal-other',
            title: 'host-other',
            host: 'other.test',
            port: 22,
            username: 'root',
            profileId: 'p-other',
            status: 'connected',
          },
        ],
      });

      const agent = adapter({ list: vi.fn(async () => ({ sessions: [] })) });
      const { result, unmount } = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
      await waitFor(() => expect(result.current.imageDraft.draft?.images).toEqual([sampleImage]));

      // 1. Direct reconnect on the active tab preserves image-only draft (screenshot scenario).
      act(() => {
        useTerminalStore.setState({
          activeSessionId: 'terminal-img-2',
          sessions: [
            {
              sessionId: 'terminal-img-2',
              replacesSessionId: 'terminal-img-1',
              replacedSessionIds: ['terminal-img-1'],
              title: 'host-img',
              host: 'img.test',
              port: 22,
              username: 'root',
              profileId: 'p-img',
              status: 'connected',
            },
            {
              sessionId: 'terminal-other',
              title: 'host-other',
              host: 'other.test',
              port: 22,
              username: 'root',
              profileId: 'p-other',
              status: 'connected',
            },
          ],
        });
      });

      await waitFor(() => {
        expect(result.current.imageDraft.draft?.owner).toBe('new:agent:terminal:terminal-img-2');
        expect(result.current.imageDraft.draft?.images).toEqual([sampleImage]);
      });
      expect(storedDrafts.has('new:agent:terminal:terminal-img-1')).toBe(false);

      // 2. Add text, switch to another tab, type a different draft on the other tab, reconnect host-img in background, then return:
      // host-other's draft must not leak into host-img, and both host-img's text and image survive.
      act(() => result.current.setDraft('check this screenshot'));
      act(() => useTerminalStore.getState().setActiveSession('terminal-other'));
      await waitFor(() => expect(result.current.imageDraft.owner).toBe('new:agent:terminal:terminal-other'));
      act(() => result.current.setDraft('draft belonging to terminal-other'));

      act(() => {
        useTerminalStore.setState({
          activeSessionId: 'terminal-other',
          sessions: [
            {
              sessionId: 'terminal-img-3',
              replacesSessionId: 'terminal-img-2',
              replacedSessionIds: ['terminal-img-1', 'terminal-img-2'],
              title: 'host-img',
              host: 'img.test',
              port: 22,
              username: 'root',
              profileId: 'p-img',
              status: 'connected',
            },
            {
              sessionId: 'terminal-other',
              title: 'host-other',
              host: 'other.test',
              port: 22,
              username: 'root',
              profileId: 'p-other',
              status: 'connected',
            },
          ],
        });
      });

      act(() => useTerminalStore.getState().setActiveSession('terminal-img-3'));
      await waitFor(() => {
        expect(result.current.composer.draft).toBe('check this screenshot');
        expect(result.current.imageDraft.draft?.owner).toBe('new:agent:terminal:terminal-img-3');
        expect(result.current.imageDraft.draft?.images).toEqual([sampleImage]);
        expect(result.current.imageDraft.draft?.text).toBe('check this screenshot');
      });

      // 3. Unmount panel, reconnect terminal, queue a terminal insertion under predecessor, then remount: draft + image + insertion survive.
      unmount();
      useAiDraftStore.getState().insertTerminalText('terminal:terminal-img-3', 'stderr output');
      act(() => {
        useTerminalStore.setState({
          activeSessionId: 'terminal-img-4',
          sessions: [
            {
              sessionId: 'terminal-img-4',
              replacesSessionId: 'terminal-img-3',
              replacedSessionIds: ['terminal-img-1', 'terminal-img-2', 'terminal-img-3'],
              title: 'host-img',
              host: 'img.test',
              port: 22,
              username: 'root',
              profileId: 'p-img',
              status: 'connected',
            },
          ],
        });
      });

      const remounted = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
      await waitFor(() => {
        expect(remounted.result.current.imageDraft.draft?.owner).toBe('new:agent:terminal:terminal-img-4');
        expect(remounted.result.current.imageDraft.draft?.images).toEqual([sampleImage]);
        expect(remounted.result.current.composer.draft).toBe('check this screenshot\n\nstderr output');
      });
      remounted.unmount();
      useAiDraftStore.getState().saveDraft('new:agent:terminal:terminal-img-4', '');
    } finally {
      readSpy.mockRestore();
      commitSpy.mockRestore();
    }
  });

  it('recovers an offline local historical session in Focus mode by opening a local terminal and aligning the target', async () => {
    const user = userEvent.setup();
    const openLocal = vi.fn(async (_profile, options?: { onAttemptStarted?: (id: string) => void }) => {
      options?.onAttemptStarted?.('attempt-local-1');
      act(() => {
        useTerminalStore.setState({
          activeSessionId: 'term-local-new',
          sessions: [{
            sessionId: 'term-local-new',
            replacesSessionId: 'attempt-local-1',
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
    let unmountSurface: (() => void) | undefined;

    try {
      useTerminalStore.setState({ sessions: [], activeSessionId: null });
      useAgentWorkspaceStore.setState({
        enabled: true,
        hasOpened: true,
        activeLane: 'terminal',
        hasExplicitLane: true,
        targetSessionId: null,
        conversationSessionId: 'agent-workspace-agent-local-old',
      });
      const base = runningAgentView('agent-workspace-agent-local-old', 'term-local-old');
      const localHistory: AiSessionView = {
        ...base,
        status: 'idle',
        summary: {
          ...base.summary,
          status: 'idle',
          scopeKey: 'terminal-login:local',
          targetLabel: 'zsh',
        },
        snapshot: {
          kind: 'agent',
          value: {
            ...base.snapshot.value,
            status: 'idle',
            ended: true,
            header: {
              ...base.snapshot.value.header,
              executionSurface: 'boundTerminal',
              target: {
                kind: 'local',
                targetId: 'terminal-term-local-old',
                sessionId: 'term-local-old',
                label: 'zsh',
              },
            },
          },
        },
      };
      const agent = adapter({
        list: vi.fn(async () => ({ sessions: [localHistory.summary] })),
        open: vi.fn(async () => localHistory),
      });
      let sidebarBridge: { openSession: (summary: AiSessionView['summary']) => void } | undefined;

      const rendered = render(
        <AiWorkspaceController
          scope="terminal"
          agentWorkspaceMode
          active
          adapter={agent}
          onSidebarBridge={(bridge) => { sidebarBridge = bridge; }}
        />,
      );
      unmountSurface = rendered.unmount;
      await waitFor(() => expect(sidebarBridge).toBeDefined());
      act(() => sidebarBridge!.openSession(localHistory.summary));

      const dock = await screen.findByRole('status', { name: t('agent.availability.title') });
      expect(dock).toHaveTextContent(t('ai.workspace.sessions.recoveryTitleLocalClosed'));
      expect(dock).toHaveTextContent('zsh');
      expect(dock).toHaveTextContent(t('ai.workspace.sessions.recoveryDescriptionLocalClosed'));
      expect(screen.queryByTestId('ai-workspace-composer')).toBeNull();

      await user.click(screen.getByRole('button', { name: t('ai.workspace.sessions.actionOpenLocalTerminal') }));
      expect(openLocal).toHaveBeenCalledTimes(1);

      await waitFor(() => {
        expect(useAgentWorkspaceStore.getState().targetSessionId).toBe('term-local-new');
        expect(screen.getByTestId('ai-workspace-composer')).toBeVisible();
      });
      expect(screen.queryByRole('button', { name: t('ai.workspace.sessions.actionOpenLocalTerminal') })).toBeNull();
    } finally {
      unmountSurface?.();
      connectSpy.mockRestore();
    }
  });

  it('reconnects a saved remote profile or switches to an already-open matching terminal from the recovery dock', async () => {
    const user = userEvent.setup();
    const openLocal = vi.fn(async () => {});
    const connect = vi.fn(async () => {});
    const connectSpy = vi.spyOn(connectSessionModule, 'useConnectSession').mockReturnValue({ connect, openLocal });
    const savedProfile = {
      id: 'p-prod',
      name: 'prod-box',
      host: 'prod.example.test',
      port: 22,
      username: 'ops',
      authMethod: 'key' as const,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    };
    let unmountSurface: (() => void) | undefined;

    try {
      useProfileStore.setState({ profiles: [savedProfile] });
      useTerminalStore.setState({ sessions: [], activeSessionId: null });
      useAgentWorkspaceStore.setState({
        enabled: true,
        hasOpened: true,
        activeLane: 'terminal',
        hasExplicitLane: true,
        targetSessionId: null,
        conversationSessionId: 'agent-workspace-agent-remote-old',
      });
      const base = runningAgentView('agent-workspace-agent-remote-old', 'term-remote-old');
      const remoteHistory: AiSessionView = {
        ...base,
        status: 'idle',
        summary: {
          ...base.summary,
          status: 'idle',
          scopeKey: 'terminal-login:["ops","prod.example.test",22]',
          targetLabel: 'prod-box',
        },
        snapshot: {
          kind: 'agent',
          value: {
            ...base.snapshot.value,
            status: 'idle',
            ended: true,
            header: {
              ...base.snapshot.value.header,
              executionSurface: 'boundTerminal',
              target: {
                kind: 'remote',
                targetId: 'terminal-term-remote-old',
                sessionId: 'term-remote-old',
                profileId: 'p-prod',
                label: 'prod-box',
                host: 'prod.example.test',
                port: 22,
                username: 'ops',
              },
            },
          },
        },
      };
      const agent = adapter({
        list: vi.fn(async () => ({ sessions: [remoteHistory.summary] })),
        open: vi.fn(async () => remoteHistory),
      });
      let sidebarBridge: { openSession: (summary: AiSessionView['summary']) => void } | undefined;

      const rendered = render(
        <AiWorkspaceController
          scope="terminal"
          agentWorkspaceMode
          active
          adapter={agent}
          onSidebarBridge={(bridge) => { sidebarBridge = bridge; }}
        />,
      );
      unmountSurface = rendered.unmount;
      await waitFor(() => expect(sidebarBridge).toBeDefined());
      act(() => sidebarBridge!.openSession(remoteHistory.summary));

      const reconnectButton = await screen.findByRole('button', {
        name: t('ai.workspace.sessions.actionReconnectTerminal'),
      });
      await user.click(reconnectButton);
      expect(connect).toHaveBeenCalledWith(savedProfile, expect.objectContaining({
        onAttemptStarted: expect.any(Function),
      }));

      // When a matching live terminal already exists, the dock offers switching directly.
      act(() => {
        useTerminalStore.setState({
          activeSessionId: 'term-remote-live',
          sessions: [{
            sessionId: 'term-remote-live',
            title: 'prod-box',
            host: 'prod.example.test',
            port: 22,
            username: 'ops',
            profileId: 'p-prod',
            status: 'connected',
          }],
        });
      });

      const switchButton = await screen.findByRole('button', {
        name: t('ai.workspace.sessions.actionSwitchTerminal'),
      });
      await user.click(switchButton);
      await waitFor(() => {
        expect(useAgentWorkspaceStore.getState().targetSessionId).toBe('term-remote-live');
        expect(screen.getByTestId('ai-workspace-composer')).toBeVisible();
      });
    } finally {
      unmountSurface?.();
      connectSpy.mockRestore();
      useProfileStore.setState({ profiles: [] });
    }
  });

  it('offers Stop & reconnect when the terminal is disconnected during a waiting Agent turn and reconnects after stop settles', async () => {
    const user = userEvent.setup();
    connectedTerminal();
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => (
        session.sessionId === 'terminal-1'
          ? { ...session, status: 'error', statusMessage: 'disconnected' }
          : session
      )),
    }));
    const base = runningAgentView();
    const waitingView: AiSessionView = {
      ...base,
      status: 'waiting',
      summary: { ...base.summary, status: 'waiting' },
      snapshot: {
        kind: 'agent',
        value: {
          ...base.snapshot.value,
          status: 'waiting',
          header: { ...base.snapshot.value.header, executionSurface: 'direct' },
        },
      },
    };
    const cancelledView: AiSessionView = {
      ...waitingView,
      status: 'cancelled',
      summary: { ...waitingView.summary, status: 'cancelled' },
      snapshot: {
        kind: 'agent',
        value: { ...waitingView.snapshot.value, status: 'cancelled' },
      },
    };
    let publish: ((view: AiSessionView) => void) | undefined;
    const stop = vi.fn()
      .mockRejectedValueOnce(new Error('stop failed'))
      .mockResolvedValueOnce(undefined);
    const reconnectSession = vi.fn(async () => undefined);
    const reconnectSpy = vi.spyOn(reconnectSessionModule, 'useReconnectSession')
      .mockReturnValue(reconnectSession);
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [waitingView.summary] })),
      open: vi.fn(async () => waitingView),
      subscribe: vi.fn((_id, listener) => {
        publish = listener;
        return () => undefined;
      }),
      stop,
    });

    try {
      render(<AiWorkspaceController scope="terminal" adapter={agent} />);

      const notice = await screen.findByRole('status', { name: t('agent.availability.title') });
      expect(notice).toHaveTextContent(t('agent.availability.terminalDisconnectedActive'));
      expect(notice).not.toHaveTextContent(t('agent.availability.terminalDisconnected'));
      expect(notice).toHaveAttribute('data-variant', 'warning');
      expect(notice.className).toContain('*:[svg]:text-app-warning');
      expect(within(notice).queryByRole('button', { name: t('ai.workspace.status.reconnect') })).toBeNull();

      // First click fails to stop: button must recover from Stopping… so the user can retry.
      const stopAndReconnect = within(notice).getByRole('button', { name: t('ai.workspace.status.stopAndReconnect') });
      expect(stopAndReconnect).toBeEnabled();
      await user.click(stopAndReconnect);
      expect(stop).toHaveBeenCalledWith(waitingView.summary.id);
      expect(reconnectSession).not.toHaveBeenCalled();

      await waitFor(() => {
        expect(within(notice).getByRole('button', { name: t('ai.workspace.status.stopAndReconnect') })).toBeEnabled();
      });

      // Second click stops and shows disabled busy feedback until the turn settles, then reconnects.
      await user.click(within(notice).getByRole('button', { name: t('ai.workspace.status.stopAndReconnect') }));
      expect(within(notice).getByRole('button', { name: t('ai.workspace.terminalRecovery.stopping') })).toBeDisabled();
      expect(reconnectSession).not.toHaveBeenCalled();

      act(() => publish?.(cancelledView));
      await waitFor(() => {
        expect(reconnectSession).toHaveBeenCalledWith('terminal-1');
      });
    } finally {
      reconnectSpy.mockRestore();
    }
  });

  it.each([
    ['boundTerminal', true],
    ['direct', false],
  ] as const)('gates Continue verification on a disconnected %s terminal while keeping Cancel and Stop & reconnect available', async (surface, expectCompleteDisabled) => {
    connectedTerminal();
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => (
        session.sessionId === 'terminal-1'
          ? { ...session, status: 'disconnected' }
          : session
      )),
    }));
    const base = runningAgentView();
    const pendingQuestion = {
      identity: {
        sessionId: base.summary.id,
        turnId: 'turn-1',
        stepId: 'step-1',
        requestId: 'req-1',
        callId: 'call-1',
        questionRequestId: 'q-1',
      },
      questions: [{
        id: 'manual',
        question: 'Complete host verification',
        multi_select: false,
        user_action: {
          instructions: 'Check the host key fingerprint.',
          verification_command: 'hostname && id -un',
        },
      }],
      status: 'pending' as const,
      answers: [],
      firstSeq: 1,
      lastSeq: 2,
      timestamp: '2026-12-25T07:00:00Z',
    };
    const waitingView: AiSessionView = {
      ...base,
      status: 'waiting',
      statusReason: 'waitingForUserAction',
      pendingQuestion,
      summary: { ...base.summary, status: 'waiting' },
      snapshot: {
        kind: 'agent',
        value: {
          ...base.snapshot.value,
          status: 'waiting',
          header: { ...base.snapshot.value.header, executionSurface: surface },
        },
      },
    };
    const agent = adapter({
      list: vi.fn(async () => ({ sessions: [waitingView.summary] })),
      open: vi.fn(async () => waitingView),
    });

    render(<AiWorkspaceController scope="terminal" adapter={agent} />);

    const notice = await screen.findByRole('status', { name: t('agent.availability.title') });
    expect(notice).toHaveTextContent(t('agent.availability.terminalDisconnectedActive'));
    expect(within(notice).getByRole('button', { name: t('ai.workspace.status.stopAndReconnect') })).toBeEnabled();

    const completeButton = await screen.findByRole('button', { name: t('ai.workspace.question.actionComplete') });
    if (expectCompleteDisabled) {
      expect(completeButton).toBeDisabled();
    } else {
      expect(completeButton).toBeEnabled();
    }
    expect(screen.getByRole('button', { name: t('ai.workspace.question.actionCancel') })).toBeEnabled();
    expect(screen.getByRole('button', { name: t('ai.workspace.question.actionChangePlan') })).toBeEnabled();
  });

  it('creates terminal and workbench sessions with prefixed 32-hex UUIDs and independent task IDs', async () => {
    const terminalId = 'd183b2d0-b35c-4318-9bc7-413a87425790';
    connectedTerminal(terminalId);
    const agent = adapter({
      submit: vi.fn(async (_sessionId, input) => ({
        sessionId: input.create?.request.sessionId ?? 'created',
        clientOperationId: input.clientOperationId,
        mode: input.mode,
      })),
    });

    const terminalHook = renderHook(() => useAiSessionController({ scope: 'terminal', adapter: agent }));
    await waitFor(() => expect(terminalHook.result.current.canStartAgent).toBe(true));
    act(() => {
      terminalHook.result.current.setDraft('check logs');
      terminalHook.result.current.submit('primary');
    });

    await waitFor(() => expect(agent.submit).toHaveBeenCalledOnce());
    const terminalCreate = vi.mocked(agent.submit).mock.calls[0]?.[1]?.create;
    expect(terminalCreate?.kind).toBe('agent');
    if (terminalCreate?.kind === 'agent') {
      expect(terminalCreate.request.sessionId).toMatch(/^agent-[0-9a-f]{32}$/);
      expect(terminalCreate.request.sessionId).not.toContain(terminalId);
      expect(terminalCreate.request.taskId).toMatch(/^task-[0-9a-f]{32}$/);
    }
    terminalHook.unmount();

    vi.mocked(agent.submit).mockClear();
    const workbenchHook = renderHook(() => useAiSessionController({ scope: 'workbench', adapter: agent }));
    await waitFor(() => expect(workbenchHook.result.current.canStartAgent).toBe(true));
    act(() => {
      workbenchHook.result.current.setDraft('quick question');
      workbenchHook.result.current.submit('primary');
    });

    await waitFor(() => expect(agent.submit).toHaveBeenCalledOnce());
    const workbenchCreate = vi.mocked(agent.submit).mock.calls[0]?.[1]?.create;
    expect(workbenchCreate?.kind).toBe('agent');
    if (workbenchCreate?.kind === 'agent') {
      expect(workbenchCreate.request.sessionId).toMatch(/^ask-workbench-[0-9a-f]{32}$/);
      expect(workbenchCreate.request.taskId).toMatch(/^conversation-[0-9a-f]{32}$/);
    }
  });
});
