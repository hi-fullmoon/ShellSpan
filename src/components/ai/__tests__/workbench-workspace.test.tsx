vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('@/tests/llm-resolver-fixture')).fixtureResolve }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent, { selectEditorText } from '@/tests/composer-editor-user';

import { TooltipProvider } from '@/components/ui/tooltip';
import { AiWorkspaceController } from '@/components/ai/workspace/ai-workspace-controller';
import { WorkbenchFolderMenu } from '@/components/ai/workspace/workbench-folder-menu';
import {
  expandWorkbenchTargetMentions,
  type WorkbenchTargetReference,
} from '@/components/ai/workspace/workbench-target-picker';
import {
  extractOrchestratedSessions,
  WorkbenchOrchestratedSessionsBar,
} from '@/components/ai/workspace/workbench-orchestrated-sessions-bar';
import { toolDisplaySummary } from '@/components/ai/workspace/ai-tool-presentation';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import type { AiPendingApproval, AiSessionAdapter } from '@/lib/ai/session-adapter';
import { initI18n, t } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useAgentPermissionStore } from '@/stores/agentPermissionStore';
import { useAiDraftStore } from '@/stores/aiDraftStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useWorkbenchWorkspaceStore } from '@/stores/workbenchWorkspaceStore';

const testProvider = {
  id: 'provider-test',
  preset: 'custom' as const,
  profile: 'generic' as const,
  name: 'Provider test',
  kind: 'openAiCompatible' as const,
  baseUrl: 'https://example.invalid',
  model: 'model-test',
  requiresApiKey: true,
};

function createMockAdapter(overrides?: Partial<AiSessionAdapter<'agent'>>): AiSessionAdapter<'agent'> {
  return {
    kind: 'agent',
    list: vi.fn(async () => ({ sessions: [] })),
    open: vi.fn(async () => { throw new Error('not found'); }),
    create: vi.fn(async () => { throw new Error('unused'); }),
    submit: vi.fn(async (_sessionId, input) => ({
      sessionId: 'agent-workspace-project-1',
      clientOperationId: input.clientOperationId,
      mode: input.mode,
    })),
    stop: vi.fn(async () => {}),
    refresh: vi.fn(async () => { throw new Error('unused'); }),
    subscribe: vi.fn(() => () => {}),
    approve: vi.fn(async () => {}),
    reject: vi.fn(async () => {}),
    answerQuestion: vi.fn(async () => {}),
    archive: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    mutateInbox: vi.fn(async () => {}),
    loadOlder: vi.fn(async () => []),
    loadArtifact: vi.fn(async () => { throw new Error('unused'); }),
    dispose: vi.fn(),
    ...overrides,
  };
}

describe('Workbench local workspace mode (M1)', () => {
  beforeEach(async () => {
    useAppStore.setState({ locale: 'en-US', showAgentWorkspace: true });
    await initI18n('en-US');
    useTerminalStore.setState({ sessions: [], activeSessionId: null });
    useAgentWorkspaceStore.setState({
      enabled: false,
      hasOpened: false,
      activeLane: 'project',
      hasExplicitLane: true,
      terminalOpen: false,
      terminalOpenByLane: { project: false, terminal: true },
      targetSessionId: null,
      conversationSessionId: null,
    });
    useWorkbenchWorkspaceStore.getState().resetForTests();
    useAgentPermissionStore.setState({ preferences: {}, bindings: {}, conversationSurfaces: {} });
    useAiSettingsStore.setState({
      agentPermissionMode: 'autoApproveReadOnly',
      providers: [testProvider],
      defaultProviderId: testProvider.id,
    });
  });

  afterEach(() => {
    cleanup();
    useWorkbenchWorkspaceStore.getState().resetForTests();
  });

  it('normalizes and deduplicates recent workspace folders in store', () => {
    const store = useWorkbenchWorkspaceStore.getState();
    store.setSelectedRoot('/Users/dev/ops-repo///');
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).toBe('/Users/dev/ops-repo');
    expect(useWorkbenchWorkspaceStore.getState().recentRoots).toEqual(['/Users/dev/ops-repo']);

    store.setSelectedRoot('/Users/dev/infra');
    store.setSelectedRoot('/Users/dev/ops-repo');
    expect(useWorkbenchWorkspaceStore.getState().recentRoots).toEqual([
      '/Users/dev/ops-repo',
      '/Users/dev/infra',
    ]);

    store.setSelectedRoot(null);
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).toBeNull();
    expect(useWorkbenchWorkspaceStore.getState().recentRoots).toEqual([
      '/Users/dev/ops-repo',
      '/Users/dev/infra',
    ]);
  });

  it('renders WorkbenchFolderMenu in the header subtitle without a permanent bar above the composer', async () => {
    const user = userEvent.setup();
    const pick = vi.fn(async () => '/Users/dev/my-ops-repo');
    render(
      <TooltipProvider>
        <WorkbenchFolderMenu variant="header" hasActiveSession={false} onPickFolder={pick} />
      </TooltipProvider>,
    );

    const trigger = document.querySelector('[data-slot="workbench-folder-trigger"]');
    expect(trigger).toHaveAttribute('data-workspace-state', 'unmounted');
    expect(trigger).toHaveTextContent(t('ai.workbench.headerSubtitleUnmounted'));

    await user.click(trigger!);
    await user.click(await screen.findByRole('menuitem', { name: t('ai.workbench.workspace.chooseLocalFolder') }));
    await waitFor(() => expect(pick).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(document.querySelector('[data-slot="workbench-folder-trigger"]'))
        .toHaveAttribute('data-workspace-state', 'mounted');
    });
    expect(screen.getByText(t('ai.workbench.workspaceScopeDescription', { folder: 'my-ops-repo' }))).toBeVisible();

    // Unmount via dropdown
    await user.click(document.querySelector('[data-slot="workbench-folder-trigger"]')!);
    await user.click(await screen.findByRole('menuitem', { name: t('ai.workbench.workspace.unmount') }));
    await waitFor(() => {
      expect(document.querySelector('[data-slot="workbench-folder-trigger"]'))
        .toHaveAttribute('data-workspace-state', 'unmounted');
    });
  });

  it('aligns WorkbenchFolderMenu with compact system menu typography, inset dividers, icons, and active recent radio state', async () => {
    const user = userEvent.setup();
    const store = useWorkbenchWorkspaceStore.getState();
    store.setSelectedRoot('/Users/dev/infra');
    store.setSelectedRoot('/Users/dev/my-ops-repo');

    render(
      <TooltipProvider>
        <WorkbenchFolderMenu
          variant="header"
          hasActiveSession={false}
          onPickFolder={vi.fn(async () => null)}
        />
      </TooltipProvider>,
    );

    const trigger = document.querySelector('[data-slot="workbench-folder-trigger"]') as HTMLButtonElement;
    await user.click(trigger);

    const chooseItem = await screen.findByRole('menuitem', { name: t('ai.workbench.workspace.chooseLocalFolder') });
    const unmountItem = screen.getByRole('menuitem', { name: t('ai.workbench.workspace.unmount') });
    for (const item of [chooseItem, unmountItem]) {
      expect(item).toHaveAttribute('data-size', 'sm');
      expect(item).toHaveClass('text-xs', 'leading-4', 'px-2.5', 'py-1.5');
      expect(item.querySelector('svg')).toBeInTheDocument();
    }

    const labels = document.querySelectorAll('[data-slot="dropdown-menu-label"]');
    expect(labels).toHaveLength(2);
    for (const label of labels) {
      expect(label).toHaveClass('px-2.5', 'text-[11px]');
    }

    const separators = screen.getAllByRole('separator');
    expect(separators).toHaveLength(2);
    for (const separator of separators) {
      expect(separator).toHaveAttribute('data-inset', 'true');
    }

    const radioItems = screen.getAllByRole('menuitemradio');
    expect(radioItems).toHaveLength(2);
    expect(radioItems[0]).toHaveAttribute('aria-checked', 'true');
    expect(radioItems[0]).toHaveClass('text-xs', 'leading-4', 'pl-2.5', 'pr-8');
    expect(radioItems[0].querySelector('svg')).toBeInTheDocument();
    expect(radioItems[1]).toHaveAttribute('aria-checked', 'false');

    await user.click(radioItems[1]);
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).toBe('/Users/dev/infra');
  });

  it('keeps Workbench right drawer strictly Ask-only with a quick entry into Focus workspace', async () => {
    const user = userEvent.setup();
    useWorkbenchWorkspaceStore.getState().setSelectedRoot('/Users/dev/my-ops-repo');
    const adapter = createMockAdapter();
    render(
      <TooltipProvider>
        <AiWorkspaceController scope="workbench" adapter={adapter} />
      </TooltipProvider>,
    );

    // Workbench drawer stays lightweight Ask-only even when a Focus project is selected.
    expect(document.querySelector('[data-ai-mode="ask"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="workbench-workspace-bar"]')).toBeNull();
    expect(document.querySelector('[data-slot="workbench-folder-trigger"]')).toBeNull();
    expect(document.querySelector('[data-slot="workbench-ask-mode-trigger"]')).toBeNull();
    expect(await screen.findByRole('button', { name: t('ai.workbench.quickActions.sshTroubleshoot') })).toBeVisible();

    const openFocusButton = document.querySelector('[data-slot="ai-open-agent-workspace"]') as HTMLButtonElement;
    expect(openFocusButton).not.toBeNull();
    await user.click(openFocusButton);
    expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
  });

  it('upgrades Focus Project workspace to full local Agent mode when a local folder is mounted and submits focus-project localRoot', async () => {
    useWorkbenchWorkspaceStore.getState().setSelectedRoot('/Users/dev/my-ops-repo');
    const adapter = createMockAdapter();

    render(
      <TooltipProvider>
        <AiWorkspaceController scope="workbench" agentWorkspaceMode adapter={adapter} />
      </TooltipProvider>,
    );

    expect(document.querySelector('[data-ai-mode="agent"]')).not.toBeNull();
    expect(screen.getByText(t('ai.workbench.workspaceScopeDescription', { folder: 'my-ops-repo' }))).toBeVisible();
    const permissionTrigger = document.querySelector('[data-permission-mode="autoApproveReadOnly"]');
    expect(permissionTrigger).not.toBeNull();
    expect(permissionTrigger).not.toBeDisabled();

    const textbox = screen.getByRole('textbox');
    await userEvent.setup().type(textbox, 'Create deploy.sh in this repo');
    fireEvent.keyDown(textbox, { key: 'Enter' });

    await waitFor(() => expect(adapter.submit).toHaveBeenCalledWith(null, expect.objectContaining({
      create: expect.objectContaining({
        request: expect.objectContaining({
          sessionId: expect.stringMatching(/^agent-workspace-project-/u),
          target: expect.objectContaining({
            kind: 'local',
            targetId: 'workbench-ai',
            cwd: '/Users/dev/my-ops-repo',
            localRoot: '/Users/dev/my-ops-repo',
          }),
          permissionMode: 'scopedAutopilot',
          executionSurface: 'direct',
        }),
      }),
    })));
    const submittedCreate = (adapter.submit as ReturnType<typeof vi.fn>).mock.calls[0][1].create.request;
    expect(submittedCreate.capabilityScope).toBeUndefined();
  });

  it('allows switching Focus Project permission mode to fullAccess with confirmation without any connected terminal', async () => {
    useWorkbenchWorkspaceStore.getState().setSelectedRoot('/Users/dev/my-ops-repo');
    const user = userEvent.setup();
    const adapter = createMockAdapter();

    render(
      <TooltipProvider>
        <AiWorkspaceController scope="workbench" agentWorkspaceMode adapter={adapter} />
      </TooltipProvider>,
    );

    const permissionTrigger = document.querySelector('[data-permission-mode="autoApproveReadOnly"]') as HTMLButtonElement;
    expect(permissionTrigger).toBeEnabled();
    await user.click(permissionTrigger);
    await user.click(await screen.findByRole('menuitemradio', { name: new RegExp(t('agent.permission.composer.fullAccess'), 'u') }));

    expect(await screen.findByText(`${t('ai.workbench.workspaceTitle')} (my-ops-repo)`)).toBeVisible();
    const confirmButton = screen.getByRole('button', { name: t('agent.permission.fullAccessConfirm') });
    expect(confirmButton).toBeEnabled();
    await user.click(confirmButton);

    await waitFor(() => {
      expect(document.querySelector('[data-permission-mode="fullAccess"]')).not.toBeNull();
    });
  });

  it('extracts orchestrated sessions, renders waiting alert bar, and summarizes new app_session actions', () => {
    const waitToolNode: AiConversationNodeOf<'tool'> = {
      key: 'tool:wait-1',
      kind: 'tool',
      sourceKind: 'agent',
      sessionId: 'workbench-1',
      turnId: 't1',
      stepId: 's1',
      firstSeq: 9,
      lastSeq: 10,
      callId: 'wait-1',
      name: 'app_session',
      nativeName: null,
      state: 'succeeded',
      effect: 'readOnly',
      detailRef: { kind: 'agentTool', sessionId: 'workbench-1', callId: 'wait-1' },
      evidenceRefs: [],
      target: null,
      idempotency: 'conditional',
      approval: null,
      error: null,
      durationMs: 120,
      title: 'Manage ShellSpan AI session',
      summary: 'Target AI session requires human input',
      input: { action: 'wait', targetSessionIds: ['term-1'] },
      output: {
        sessionAction: 'wait',
        hasWaitingApprovalOrQuestion: true,
        sessions: [
          {
            sessionId: 'term-1',
            title: 'Check prod-1 nginx',
            status: 'waiting',
            waitingReason: 'pendingApproval',
          },
        ],
      },
      timestamp: '2026-12-20T00:00:00Z',
    };
    const readToolNode: AiConversationNodeOf<'tool'> = {
      ...waitToolNode,
      key: 'tool:read-1',
      callId: 'read-1',
      input: { action: 'readResult', targetSessionId: 'term-1' },
      output: {
        sessionAction: 'readResult',
        result: { sessionId: 'term-1', title: 'Check prod-1 nginx', status: 'idle' },
      },
    };

    expect(toolDisplaySummary(waitToolNode, t)).toBe(t('ai.workspace.tool.appSession.waitApproval', { title: 'Check prod-1 nginx' }));
    expect(toolDisplaySummary(readToolNode, t)).toBe(t('ai.workspace.tool.appSession.readResult', { title: 'Check prod-1 nginx' }));

    const extracted = extractOrchestratedSessions([waitToolNode]);
    expect(extracted).toEqual([
      { sessionId: 'term-1', title: 'Check prod-1 nginx', initialStatus: 'waiting' },
    ]);

    // Projected agent timelines group tool nodes inside turnProcess.children.
    const groupedNode: AiConversationNodeOf<'turnProcess'> = {
      key: 'process:turn-1',
      kind: 'turnProcess',
      sourceKind: 'agent',
      sessionId: 'workbench-1',
      turnId: 't1',
      stepId: null,
      firstSeq: 9,
      lastSeq: 10,
      status: 'completed',
      answerGeneration: 'gen-1',
      hasStartBoundary: true,
      hasEndBoundary: true,
      childKeys: [waitToolNode.key],
      children: [waitToolNode],
      timestamp: '2026-12-20T00:00:00Z',
    };
    expect(extractOrchestratedSessions([groupedNode])).toEqual([
      { sessionId: 'term-1', title: 'Check prod-1 nginx', initialStatus: 'waiting' },
    ]);

    render(
      <TooltipProvider>
        <WorkbenchOrchestratedSessionsBar nodes={[waitToolNode]} />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="workbench-orchestrated-waiting-alert"]')).not.toBeNull();
    expect(screen.getByText(/Check prod-1 nginx/u)).toBeVisible();
    expect(screen.getByRole('button', { name: t('ai.workbench.orchestration.approveHere') })).toBeVisible();
    expect(screen.getByRole('button', { name: t('ai.workbench.orchestration.open') })).toBeVisible();
  });

  it('supports approving a waiting Terminal Agent inline from the Workbench dialog', async () => {
    const user = userEvent.setup();
    const pending: AiPendingApproval = {
      sessionId: 'term-1',
      turnId: 'turn-1',
      stepId: 'step-1',
      requestId: 'req-1',
      callId: 'call-exec-1',
      approvalId: 'appr-1',
      risk: 'stateChange',
      effect: 'stateChange',
      prompt: 'Reload nginx configuration',
      reason: 'Requires human approval',
      expiresAtUnixMs: Date.now() + 60_000,
      toolName: 'run_terminal_command',
      target: {
        kind: 'remote',
        targetId: 'profile-p1',
        sessionId: 'direct-p1',
        label: 'prod-1',
        host: '10.0.0.1',
        port: 22,
        username: 'root',
      },
      arguments: { command: 'nginx -s reload', explanation: 'Reload nginx' },
      evidenceRefs: [],
    };
    const loadPendingApproval = vi.fn(async () => pending);
    const approveTool = vi.fn(async () => undefined);
    const waitToolNode: AiConversationNodeOf<'tool'> = {
      key: 'tool:wait-inline',
      kind: 'tool',
      sourceKind: 'agent',
      sessionId: 'workbench-1',
      turnId: 't1',
      stepId: 's1',
      firstSeq: 1,
      lastSeq: 2,
      callId: 'wait-inline',
      name: 'app_session',
      nativeName: null,
      state: 'succeeded',
      effect: 'readOnly',
      detailRef: { kind: 'agentTool', sessionId: 'workbench-1', callId: 'wait-inline' },
      evidenceRefs: [],
      target: null,
      idempotency: 'conditional',
      approval: null,
      error: null,
      durationMs: 100,
      title: 'Manage ShellSpan AI session',
      summary: 'Waiting for approval',
      input: { action: 'wait', targetSessionIds: ['term-1'] },
      output: {
        sessionAction: 'wait',
        hasWaitingApprovalOrQuestion: true,
        sessions: [
          { sessionId: 'term-1', title: 'Reload prod-1 nginx', status: 'waiting', waitingReason: 'pendingApproval' },
        ],
      },
      timestamp: '2026-12-20T00:00:00Z',
    };

    render(
      <TooltipProvider>
        <WorkbenchOrchestratedSessionsBar
          nodes={[waitToolNode]}
          loadPendingApproval={loadPendingApproval}
          approveTool={approveTool}
        />
      </TooltipProvider>,
    );

    await user.click(screen.getByRole('button', { name: t('ai.workbench.orchestration.approveHere') }));
    await waitFor(() => expect(loadPendingApproval).toHaveBeenCalledWith('term-1'));
    expect(await screen.findByText(t('ai.workbench.orchestration.inlineApprovalTitle'))).toBeVisible();
    const approveBtn = await screen.findByRole('button', { name: t('ai.workspace.approval.approveOnce') });
    await user.click(approveBtn);
    await waitFor(() => expect(approveTool).toHaveBeenCalledWith(pending, undefined));
  });

  it('inserts saved hosts from the composer + menu inline at the cursor and expands mentions on submit', async () => {
    const user = userEvent.setup();
    useProfileStore.setState({
      profiles: [
        {
          id: 'prof-1',
          name: 'Production API',
          host: '10.0.0.10',
          port: 22,
          username: 'deploy',
          authMethod: 'key',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    const adapter = createMockAdapter();

    render(
      <TooltipProvider>
        <AiWorkspaceController scope="workbench" agentWorkspaceMode adapter={adapter} />
      </TooltipProvider>,
    );

    const textbox = screen.getByRole('textbox');
    await user.type(textbox, 'Inspect  logs');
    await act(async () => selectEditorText(textbox, 'Inspect '.length, 'Inspect '.length));

    await user.click(screen.getByRole('button', { name: t('ai.workspace.attachments.add') }));
    await user.click(await screen.findByRole('menuitem', { name: /Production API/u }));

    await waitFor(() => {
      const token = textbox.querySelector('[data-composer-target-reference="Production API"]');
      expect(token).not.toBeNull();
      expect(token).toHaveClass('ai-composer-command', 'ai-composer-target-reference');
      expect(token).toHaveAttribute('data-target-kind', 'profile');
    });
    expect(document.querySelector('.ai-image-draft-addon')).toBeNull();
    expect(textbox.textContent).toBe('Inspect Production API logs');

    fireEvent.keyDown(textbox, { key: 'Enter' });

    await waitFor(() => expect(adapter.submit).toHaveBeenCalledWith(null, expect.objectContaining({
      content: 'Inspect @[Host: Production API (profileId=prof-1)] logs',
    })));
    await waitFor(() => {
      expect(textbox.querySelector('[data-composer-target-reference]')).toBeNull();
    });
  });

  it('inserts saved hosts via @ mention inline, supports atomic backspace and undo, and omits deleted mentions on submit', async () => {
    const user = userEvent.setup();
    useProfileStore.setState({
      profiles: [
        {
          id: 'prof-2',
          name: 'staging-db',
          host: '10.0.0.22',
          port: 22,
          username: 'admin',
          authMethod: 'key',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    const adapter = createMockAdapter();

    render(
      <TooltipProvider>
        <AiWorkspaceController scope="workbench" agentWorkspaceMode adapter={adapter} />
      </TooltipProvider>,
    );

    const textbox = screen.getByRole('textbox');
    await user.click(textbox);
    await user.type(textbox, 'before @stag');

    const option = await screen.findByRole('option', { name: 'staging-db' });
    await user.click(option);

    await waitFor(() => {
      const token = textbox.querySelector('[data-composer-target-reference="staging-db"]');
      expect(token).not.toBeNull();
      expect(token).toHaveClass('ai-composer-command', 'ai-composer-target-reference');
      expect(token).toHaveAttribute('data-target-kind', 'profile');
    });
    expect(document.querySelector('.ai-image-draft-addon')).toBeNull();

    await user.type(textbox, 'after');
    expect(textbox.textContent).toBe('before staging-db after');

    const tokenEnd = 'before staging-db'.length;
    await act(async () => selectEditorText(textbox, tokenEnd - 1, tokenEnd));
    await user.keyboard('{Backspace}');
    expect(textbox.textContent).toBe('before  after');
    expect(textbox.querySelector('[data-composer-target-reference]')).toBeNull();

    await user.keyboard('{Control>}z{/Control}');
    await waitFor(() => {
      expect(textbox.querySelector('[data-composer-target-reference="staging-db"]')).not.toBeNull();
    });
    expect(textbox.textContent).toBe('before staging-db after');

    await act(async () => selectEditorText(textbox, tokenEnd - 1, tokenEnd));
    await user.keyboard('{Backspace}');
    fireEvent.keyDown(textbox, { key: 'Enter' });

    await waitFor(() => expect(adapter.submit).toHaveBeenCalledWith(null, expect.objectContaining({
      content: 'before  after',
    })));
  });

  it('expands multiple inline host and terminal mentions without corrupting surrounding ASCII words', () => {
    const targets: readonly WorkbenchTargetReference[] = [
      { kind: 'profile', id: 'p-1', label: 'db', detail: 'root@10.0.0.1:22' },
      { kind: 'terminal', id: 't-1', label: '175.178.66.45', detail: 'root@175.178.66.45:22' },
    ];
    const expanded = expandWorkbenchTargetMentions(
      '检查175.178.66.45的日志，并同步到 db（忽略 adb 和 db2）',
      targets,
      (kind) => (kind === 'terminal' ? '终端' : '主机'),
    );
    expect(expanded).toBe(
      '检查@[终端: 175.178.66.45 (terminalSessionId=t-1)]的日志，并同步到 @[主机: db (profileId=p-1)]（忽略 adb 和 db2）',
    );
  });

  it('resets inline approval dialog target when waiting state clears and does not reopen for a later waiting session', async () => {
    const user = userEvent.setup();
    const loadPendingApproval = vi.fn().mockResolvedValue(null);
    const makeWaitNode = (sessionId: string, title: string, status: 'waiting' | 'running'): AiConversationNodeOf<'tool'> => ({
      kind: 'tool',
      key: `tool-wait-${sessionId}-${status}`,
      sourceKind: 'agent',
      sessionId: 'wb-1',
      turnId: 't-1',
      stepId: 's-1',
      firstSeq: 1,
      lastSeq: 2,
      callId: `c-wait-${sessionId}`,
      name: 'app_session',
      nativeName: null,
      state: 'succeeded',
      effect: 'readOnly',
      detailRef: { kind: 'agentTool', sessionId: 'wb-1', callId: `c-wait-${sessionId}` },
      evidenceRefs: [],
      target: null,
      idempotency: 'conditional',
      approval: null,
      error: null,
      durationMs: 100,
      title: 'Manage ShellSpan AI session',
      summary: status === 'waiting' ? 'Waiting for approval' : 'Running',
      input: { action: 'wait', targetSessionIds: [sessionId] },
      output: {
        sessionAction: 'wait',
        hasWaitingApprovalOrQuestion: status === 'waiting',
        sessions: [{ sessionId, title, status }],
      },
      timestamp: '2026-12-20T00:00:00Z',
    });

    const { rerender } = render(
      <TooltipProvider>
        <WorkbenchOrchestratedSessionsBar
          nodes={[makeWaitNode('term-1', 'First task', 'waiting')]}
          loadPendingApproval={loadPendingApproval}
        />
      </TooltipProvider>,
    );

    await user.click(screen.getByRole('button', { name: t('ai.workbench.orchestration.approveHere') }));
    expect(await screen.findByText(t('ai.workbench.orchestration.inlineApprovalTitle'))).toBeVisible();

    rerender(
      <TooltipProvider>
        <WorkbenchOrchestratedSessionsBar
          nodes={[makeWaitNode('term-1', 'First task', 'running')]}
          loadPendingApproval={loadPendingApproval}
        />
      </TooltipProvider>,
    );
    await waitFor(() => {
      expect(screen.queryByText(t('ai.workbench.orchestration.inlineApprovalTitle'))).toBeNull();
    });

    rerender(
      <TooltipProvider>
        <WorkbenchOrchestratedSessionsBar
          nodes={[makeWaitNode('term-2', 'Second task', 'waiting')]}
          loadPendingApproval={loadPendingApproval}
        />
      </TooltipProvider>,
    );
    expect(screen.queryByText(t('ai.workbench.orchestration.inlineApprovalTitle'))).toBeNull();
  });

  it('handles folder picker errors gracefully without unhandled rejections', async () => {
    const user = userEvent.setup();
    const failingPick = vi.fn().mockRejectedValue(new Error('picker failed'));
    render(
      <TooltipProvider>
        <WorkbenchFolderMenu
          variant="composer"
          hasActiveSession={false}
          onPickFolder={failingPick}
        />
      </TooltipProvider>,
    );

    await user.click(screen.getByRole('button'));
    await user.click(await screen.findByRole('menuitem', { name: t('ai.workbench.workspace.chooseLocalFolder') }));
    await waitFor(() => expect(failingPick).toHaveBeenCalledTimes(1));
    expect(useWorkbenchWorkspaceStore.getState().selectedRoot).toBeNull();
  });

  it('runs Focus General & Orchestration in full Agent mode without a mounted folder, exposes permission control, and submits without ask-only capabilityScope', async () => {
    const user = userEvent.setup();
    const adapter = createMockAdapter();

    render(
      <TooltipProvider>
        <AiWorkspaceController scope="workbench" agentWorkspaceMode adapter={adapter} />
      </TooltipProvider>,
    );

    expect(document.querySelector('[data-ai-mode="agent"]')).not.toBeNull();
    expect(screen.queryByText(t('ai.workbench.capabilityNote'))).toBeNull();
    expect(screen.getByText(t('ai.workbench.generalEmptyTitle'))).toBeVisible();
    const permissionTrigger = document.querySelector('[data-permission-mode="autoApproveReadOnly"]') as HTMLButtonElement;
    expect(permissionTrigger).not.toBeNull();
    expect(permissionTrigger).toBeEnabled();

    await user.click(permissionTrigger);
    await user.click(await screen.findByRole('menuitemradio', { name: new RegExp(t('agent.permission.composer.fullAccess'), 'u') }));
    expect(await screen.findByText(`${t('ai.workbench.workspaceTitle')} (${t('agentWorkspace.sidebar.general')})`)).toBeVisible();
    await user.click(screen.getByRole('button', { name: t('agent.permission.fullAccessConfirm') }));
    await waitFor(() => {
      expect(document.querySelector('[data-permission-mode="fullAccess"]')).not.toBeNull();
    });

    const textbox = screen.getByRole('textbox');
    await user.type(textbox, 'Check local uname and orchestrate hosts');
    fireEvent.keyDown(textbox, { key: 'Enter' });

    await waitFor(() => expect(adapter.submit).toHaveBeenCalledWith(null, expect.objectContaining({
      create: expect.objectContaining({
        request: expect.objectContaining({
          sessionId: expect.stringMatching(/^agent-workspace-project-/u),
          target: expect.objectContaining({
            kind: 'local',
            targetId: 'workbench-ai',
            sessionId: 'workbench-ai',
            label: t('agentWorkspace.sidebar.general'),
          }),
          permissionMode: 'operator',
          executionSurface: 'direct',
        }),
      }),
    })));
    const submittedCreate = (adapter.submit as ReturnType<typeof vi.fn>).mock.calls[0][1].create.request;
    expect(submittedCreate.capabilityScope).toBeUndefined();
    expect(submittedCreate.target.cwd).toBeUndefined();
    expect(submittedCreate.target.localRoot).toBeUndefined();
  });

  it('consumes terminal Send-to-AI insertions while Focus Mode is in the project lane', async () => {
    useAgentWorkspaceStore.setState({ enabled: true, hasOpened: true, activeLane: 'project', terminalOpen: true });
    const adapter = createMockAdapter();

    render(
      <TooltipProvider>
        <AiWorkspaceController scope="workbench" agentWorkspaceMode active adapter={adapter} />
      </TooltipProvider>,
    );

    useAiDraftStore.getState().insertTerminalText('agent-workspace-project', 'From prod-1:\nERROR 502 Bad Gateway');

    await waitFor(() => {
      const editor = document.querySelector<HTMLElement>('[data-composer-editor]');
      expect(editor?.textContent).toContain('ERROR 502 Bad Gateway');
    });
  });

  it('submits remote Focus Project messages with Rust-valid targetId and direct sessionId without a connected terminal', async () => {
    const profile = {
      id: 'prof-175',
      name: 'prod-175',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      authMethod: 'key' as const,
      createdAt: 1,
      updatedAt: 1,
    };
    useProfileStore.setState({ profiles: [profile] });
    const projectKey = useWorkbenchWorkspaceStore.getState().addRemoteProject({
      profileId: profile.id,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      path: '/srv/for-you',
      alias: profile.name,
    });
    expect(projectKey).not.toBeNull();
    useWorkbenchWorkspaceStore.getState().setSelectedProject(projectKey!);
    useWorkbenchWorkspaceStore.getState().setPermissionMode('fullAccess');

    const adapter = createMockAdapter();
    render(
      <TooltipProvider>
        <AiWorkspaceController scope="workbench" agentWorkspaceMode adapter={adapter} />
      </TooltipProvider>,
    );

    const textbox = screen.getByRole('textbox');
    await userEvent.setup().type(textbox, 'ping');
    fireEvent.keyDown(textbox, { key: 'Enter' });

    await waitFor(() => expect(adapter.submit).toHaveBeenCalledWith(null, expect.objectContaining({
      create: expect.objectContaining({
        request: expect.objectContaining({
          sessionId: expect.stringMatching(/^agent-workspace-project-/u),
          target: expect.objectContaining({
            kind: 'remote',
            targetId: 'project-remote-prof-175',
            sessionId: 'direct-prof-175',
            profileId: 'prof-175',
            host: '175.178.66.45',
            port: 22,
            username: 'root',
            rootPath: '/srv/for-you',
          }),
          permissionMode: 'operator',
          executionSurface: 'direct',
        }),
      }),
    })));

    const submitted = (adapter.submit as ReturnType<typeof vi.fn>).mock.calls[0][1].create.request;
    const rustIdentifier = /^[A-Za-z0-9_-]{1,128}$/u;
    expect(submitted.sessionId).toMatch(rustIdentifier);
    expect(submitted.taskId).toMatch(rustIdentifier);
    expect(submitted.target.targetId).toMatch(rustIdentifier);
    expect(submitted.target.sessionId).toMatch(rustIdentifier);
    expect(submitted.target.profileId).toMatch(rustIdentifier);
    expect(document.querySelector('.ai-sandbox-trigger')).toBeNull();
  });

  it('cold-creates a remote project session for @ file references before the first message and resets when switching projects', async () => {
    const profile = {
      id: 'prof-175',
      name: 'prod-175',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      authMethod: 'key' as const,
      createdAt: 1,
      updatedAt: 1,
    };
    useProfileStore.setState({ profiles: [profile] });
    const firstKey = useWorkbenchWorkspaceStore.getState().addRemoteProject({
      profileId: profile.id,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      path: '/srv/for-you',
      alias: profile.name,
    });
    const secondKey = useWorkbenchWorkspaceStore.getState().addRemoteProject({
      profileId: profile.id,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      path: '/srv/api-gateway',
      alias: profile.name,
    });
    expect(firstKey).not.toBeNull();
    expect(secondKey).not.toBeNull();
    useWorkbenchWorkspaceStore.getState().setSelectedProject(firstKey!);

    let createdCount = 0;
    const create = vi.fn(async (input) => {
      createdCount += 1;
      const id = `agent-workspace-project-cold-${createdCount}`;
      return {
        kind: 'agent' as const,
        summary: {
          id,
          kind: 'agent' as const,
          title: input.request.goal,
          status: 'idle' as const,
          updatedAt: 1,
          targetId: input.request.target?.targetId,
          workspaceRoot: input.request.target?.rootPath,
        },
        status: 'idle' as const,
        nodes: [],
        snapshot: {
          kind: 'agent' as const,
          value: {
            header: {
              sessionId: id,
              taskId: input.request.taskId,
              goal: input.request.goal,
              title: input.request.goal,
              target: input.request.target,
              permissionMode: input.request.permissionMode,
              executionSurface: input.request.executionSurface,
            },
            surface: { messages: [] },
          },
        },
      } as never;
    });
    const listFileReferences = vi.fn(async () => ({
      entries: [],
      scope: null,
      status: 'ready' as const,
      code: null,
      excluded: 0,
    }));
    const adapter = createMockAdapter({ create, listFileReferences });

    let latestBridge: { readonly listFileReferences?: (query: string, signal: AbortSignal) => Promise<unknown> } | null = null;
    render(
      <TooltipProvider>
        <AiWorkspaceController
          scope="workbench"
          agentWorkspaceMode
          adapter={adapter}
          onChangesBridge={(bridge) => { latestBridge = bridge; }}
        />
      </TooltipProvider>,
    );

    const firstSignal = new AbortController().signal;
    await waitFor(() => expect(latestBridge?.listFileReferences).toBeTypeOf('function'));
    await act(async () => {
      await latestBridge!.listFileReferences!('', firstSignal);
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].request.target).toEqual(expect.objectContaining({
      kind: 'remote',
      targetId: 'project-remote-prof-175',
      sessionId: 'direct-prof-175',
      profileId: 'prof-175',
      rootPath: '/srv/for-you',
    }));
    expect(listFileReferences).toHaveBeenCalledWith('agent-workspace-project-cold-1', '', firstSignal);

    // Switching to another remote project before sending invalidates the cold session.
    act(() => {
      useWorkbenchWorkspaceStore.getState().setSelectedProject(secondKey!);
    });
    await waitFor(() => expect(useWorkbenchWorkspaceStore.getState().selectedProjectKey).toBe(secondKey));
    const secondSignal = new AbortController().signal;
    await act(async () => {
      await latestBridge!.listFileReferences!('', secondSignal);
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0].request.target).toEqual(expect.objectContaining({
      kind: 'remote',
      rootPath: '/srv/api-gateway',
    }));
    expect(listFileReferences).toHaveBeenCalledWith('agent-workspace-project-cold-2', '', secondSignal);
  });

  it('does not silently fall back to a local session when selectedProjectKey points to a missing remote entry', async () => {
    useProfileStore.setState({ profiles: [] });
    useWorkbenchWorkspaceStore.getState().setSelectedProject('remote:prof-deleted:/srv/orphan');

    const adapter = createMockAdapter();
    render(
      <TooltipProvider>
        <AiWorkspaceController scope="workbench" agentWorkspaceMode adapter={adapter} />
      </TooltipProvider>,
    );

    const textbox = screen.getByRole('textbox');
    await userEvent.setup().type(textbox, 'check status');
    fireEvent.keyDown(textbox, { key: 'Enter' });

    await waitFor(() => {
      expect(document.querySelector('[data-ai-failed-draft]')).not.toBeNull();
    });
    expect(adapter.submit).not.toHaveBeenCalled();
  });
});
