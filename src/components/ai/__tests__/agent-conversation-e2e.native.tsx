import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { getCurrentWindow } from '@tauri-apps/api/window';

import { AiWorkspaceController } from '@/components/ai/workspace/ai-workspace-controller';
import { TerminalControllerLayer } from '@/components/terminal/terminal-controller-layer';
import { TerminalPane } from '@/components/terminal/terminal-pane';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { DEFAULT_RETRY_POLICY } from '@/lib/ai/retry-policy';
import { profileProtocol, type ProviderProfileId, type ResolvedModel } from '@/lib/ai/provider-contract';
import { OPEN_AGENT_SESSION_EVENT, PREFILL_AGENT_PROMPT_EVENT } from '@/lib/app-actions/types';
import {
  buildSessionCreateRequest,
  invokeAddProfile,
  invokeAgentRuntimeFollowup,
  invokeAgentRuntimeSteer,
  invokeAiSetupModelDefinition,
  invokeArchiveAgentRuntimeSession,
  invokeBindAgentProjectRoot,
  invokeCancelAgentRuntime,
  invokeCheckHostKey,
  invokeCloseSession,
  invokeCreateAgentRuntimeSession,
  invokeCreateLocalSession,
  invokeCreateSession,
  invokeDeleteAgentRuntimeSession,
  invokeDeleteProfilePassword,
  invokeGetAgentRuntimeSession,
  invokeGetAgentTerminalOwner,
  invokeGetCommittedAgentRuntimeEvents,
  invokeListAiRoutes,
  invokeRemoveKnownHost,
  invokeRemoveProfile,
  invokeResolveAiSelection,
  invokeSaveAiRoutes,
  invokeStartAgentRuntime,
  invokeStoreProfilePassword,
  invokeTrustHost,
  isTauriRuntime,
  listenToAgentRuntimeSession,
  listenToAgentTerminalLease,
} from '@/lib/ipc/tauri';
import { initI18n, t } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useLlmRoutesStore } from '@/stores/llmRoutesStore';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore } from '@/stores/terminalStore';
import type { ConnectionProfile, ProfileRow, SessionSummary } from '@/types';
import type {
  AgentSessionEvent,
  AgentSessionRuntimeStatus,
  AgentSessionSnapshot,
  AgentTerminalLeaseEvent,
} from '@/types/agent-session';
import type { ModelSelection, ProviderRoute } from '@/types/ai';
import {
  assertCondition,
  E2E_CASE_CATALOG,
  E2E_CASE_RUNNERS,
  waitUntil,
  type CreateManagedSessionOptions,
  type E2eCaseMetadata,
  type E2eRuntimeContext,
  type E2eSshContext,
  type E2eUiDriver,
  type E2eWorkspaceFs,
  type ManagedAgentSession,
} from './agent-conversation-e2e-cases';
import '@/styles/base.css';
import '@/components/ai/styles/styles.css';

interface RunnerModelConfig {
  readonly presetId: ProviderProfileId;
  readonly adapterId: ProviderRoute['adapterId'];
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKey?: string;
  readonly reasoningEffort?: string;
  readonly reuseAppRoutes?: boolean;
  readonly routeId?: string;
}

interface RunnerSshConfig {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly authMethod: 'password' | 'key';
  readonly password?: string;
  readonly privateKeyPath?: string;
  readonly remoteWorkDir: string;
  readonly sudoEnabled: boolean;
}

interface RunnerConfig {
  readonly runId: string;
  readonly caseIds: readonly string[];
  readonly caseTimeoutMs: number;
  readonly localWorkspaceDir: string;
  readonly model: RunnerModelConfig;
  readonly ssh?: RunnerSshConfig;
}

interface CaseReport {
  readonly id: string;
  readonly suite: E2eCaseMetadata['suite'];
  readonly title: string;
  readonly status: 'passed' | 'failed' | 'skipped';
  readonly durationMs: number;
  readonly skipReason?: string;
  readonly error?: string;
  readonly details: Record<string, unknown>;
}

function E2eAppHost(): React.ReactNode {
  const activeSession = useTerminalStore(
    (state) => state.sessions.find((item) => item.sessionId === state.activeSessionId) ?? null,
  );
  return (
    <TooltipProvider>
      <TerminalControllerLayer />
      <div className="grid h-full min-h-0 w-full grid-cols-[minmax(360px,1fr)_minmax(440px,1.15fr)] overflow-hidden bg-background">
        <div className="flex min-h-0 min-w-0 flex-col border-r border-app-border/60">
          <TerminalPane activeSession={activeSession} />
        </div>
        <section
          data-agent-panel
          className="ai-panel-shell @container/ai-workspace flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
        >
          <AiWorkspaceController scope="terminal" active />
        </section>
      </div>
      <Toaster />
    </TooltipProvider>
  );
}

function createWorkspaceFs(token: string): E2eWorkspaceFs {
  const call = async <T,>(action: string, payload: Record<string, unknown>): Promise<T> => {
    const response = await fetch(`/__e2e-workspace/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...payload }),
    });
    if (!response.ok) {
      throw new Error(`Workspace bridge ${action} failed (${response.status}): ${await response.text()}`);
    }
    return response.json() as Promise<T>;
  };

  return {
    async write(relativePath, content) {
      const result = await call<{ path: string }>('write', { relativePath, content });
      return result.path;
    },
    async read(relativePath) {
      const result = await call<{ content: string }>('read', { relativePath });
      return result.content;
    },
    async exists(relativePath) {
      const result = await call<{ exists: boolean }>('exists', { relativePath });
      return result.exists;
    },
    async remove(relativePath) {
      await call<{ ok: boolean }>('remove', { relativePath });
    },
  };
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  textarea.focus();
  if (setter) setter.call(textarea, value);
  else textarea.value = value;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  textarea.dispatchEvent(new Event('change', { bubbles: true }));
}

function createUiDriver(
  allEventsBySession: Map<string, AgentSessionEvent[]>,
): E2eUiDriver {
  const panelRoot = (): HTMLElement => {
    const element = document.querySelector<HTMLElement>('[data-agent-panel]');
    assertCondition(element, 'Missing mounted [data-agent-panel] root');
    return element;
  };

  return {
    async openSession(sessionId: string) {
      const dispatchOpen = () => {
        window.dispatchEvent(
          new CustomEvent(OPEN_AGENT_SESSION_EVENT, { detail: { sessionId } }),
        );
      };
      dispatchOpen();
      let attempts = 0;
      await waitUntil(
        () => {
          const activeId = useAiPanelStore.getState().activeSessionByScope.terminal;
          if (activeId === sessionId) {
            return Boolean(document.querySelector('[data-slot="ai-workspace-header"]'));
          }
          attempts += 1;
          if (attempts % 10 === 0) dispatchOpen();
          return false;
        },
        `AiWorkspaceController did not open session ${sessionId} (active=${useAiPanelStore.getState().activeSessionByScope.terminal ?? 'null'})`,
        15_000,
        80,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    },

    async submitViaComposer(text: string) {
      const root = panelRoot();
      await waitUntil(
        () => Boolean(root.querySelector('[data-composer-editor]')),
        'Composer editor [data-composer-editor] not found in AI panel',
        15_000,
      );
      const editor = root.querySelector<HTMLElement>('[data-composer-editor]');
      assertCondition(editor, 'Missing composer editor element');
      editor.focus();
      window.dispatchEvent(
        new CustomEvent(PREFILL_AGENT_PROMPT_EVENT, { detail: { prompt: text } }),
      );
      await waitUntil(() => {
        const button = root.querySelector<HTMLButtonElement>('.ai-composer-primary');
        return Boolean(
          button &&
            !button.disabled &&
            !button.querySelector('.ai-composer-stop-icon') &&
            (editor.innerText.trim().length > 0 || editor.textContent?.trim().length),
        );
      }, 'Composer primary submit button did not become enabled after filling prompt', 15_000);

      const activeSessionId = useAiPanelStore.getState().activeSessionByScope.terminal;
      const beforeUserCount = activeSessionId
        ? (allEventsBySession.get(activeSessionId) ?? []).filter(
            (event) => event.type === 'user/message' || event.type === 'agent/inbox/spliced',
          ).length
        : 0;

      const submitButton = root.querySelector<HTMLButtonElement>('.ai-composer-primary');
      assertCondition(submitButton, 'Missing .ai-composer-primary submit button');
      submitButton.click();

      if (activeSessionId) {
        const deadline = Date.now() + 12_000;
        let accepted = false;
        while (Date.now() < deadline) {
          const currentCount = (allEventsBySession.get(activeSessionId) ?? []).filter(
            (event) => event.type === 'user/message' || event.type === 'agent/inbox/spliced',
          ).length;
          if (currentCount > beforeUserCount) {
            accepted = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!accepted) {
          const notices = [
            ...document.querySelectorAll<HTMLElement>(
              '[data-slot="ai-workspace-error-notices"], [data-slot="ai-composer-notices"], [data-slot="ai-workspace-status-notices"], [data-slot="remote-security-blocked-notice"], [role="alert"], [data-sonner-toast]',
            ),
          ]
            .map((el) => el.innerText.trim())
            .filter(Boolean);
          const otherReceivingSessions = [...allEventsBySession.entries()]
            .filter(
              ([sid, evs]) =>
                sid !== activeSessionId &&
                evs.some((e) => e.type === 'user/message' || e.type === 'agent/inbox/spliced'),
            )
            .map(([sid]) => sid);
          const termState = useTerminalStore.getState();
          const activeTerm = termState.sessions.find((s) => s.sessionId === termState.activeSessionId);
          throw new Error(
            `Composer click did not commit user/message to ${activeSessionId} within 12s; ` +
              `buttonDisabled=${submitButton.disabled} buttonLabel="${submitButton.getAttribute('aria-label') ?? ''}" ` +
              `draftRemaining=${editor.textContent?.length ?? 0} ` +
              `activeTerminal=${activeTerm?.sessionId ?? 'null'}(${activeTerm?.status ?? 'none'},host=${activeTerm?.host ?? ''}) ` +
              `notices=${JSON.stringify(notices)} otherSessions=${JSON.stringify(otherReceivingSessions)}`,
          );
        }
      }
    },

    async clickStopButton() {
      const root = panelRoot();
      await waitUntil(() => {
        const button = root.querySelector<HTMLButtonElement>('.ai-composer-primary');
        return Boolean(button && !button.disabled && button.querySelector('.ai-composer-stop-icon'));
      }, 'Stop button (.ai-composer-stop-icon) did not become clickable', 15_000);
      const button = root.querySelector<HTMLButtonElement>('.ai-composer-primary');
      assertCondition(button, 'Missing stop button');
      button.click();
    },

    async waitForApprovalPanel(timeoutMs = 60_000) {
      let panel: HTMLElement | null = null;
      await waitUntil(() => {
        panel = document.querySelector<HTMLElement>('[data-slot="ai-approval-panel"]');
        return Boolean(panel);
      }, 'Approval panel [data-slot="ai-approval-panel"] did not appear', timeoutMs);
      assertCondition(panel, 'Missing approval panel');
      return panel;
    },

    async clickApprove() {
      const panel = await this.waitForApprovalPanel(30_000);
      const rejectLabel = t('ai.workspace.approval.reject');
      const rejectWithNoteLabel = t('ai.workspace.approval.rejectWithNote');
      let approveButton: HTMLButtonElement | undefined;
      await waitUntil(() => {
        const buttons = [...panel.querySelectorAll<HTMLButtonElement>('button')];
        approveButton = buttons.find((btn) => {
          const label = btn.getAttribute('aria-label') ?? btn.innerText.trim();
          return (
            !btn.disabled &&
            label.length > 0 &&
            label !== rejectLabel &&
            label !== rejectWithNoteLabel &&
            btn.closest('[data-slot="card-footer"]') !== null
          );
        });
        return Boolean(approveButton);
      }, 'Approve button in AiApprovalPanel did not become enabled', 20_000);
      assertCondition(approveButton, 'Missing enabled approve button');
      approveButton.click();
    },

    async clickReject(reason?: string) {
      const panel = await this.waitForApprovalPanel(30_000);
      if (reason && reason.trim()) {
        const withNoteLabel = t('ai.workspace.approval.rejectWithNote');
        const withNoteButton = [
          ...panel.querySelectorAll<HTMLButtonElement>('button'),
        ].find((btn) => btn.getAttribute('aria-label') === withNoteLabel);
        if (withNoteButton && !withNoteButton.disabled) {
          withNoteButton.click();
          let textarea: HTMLTextAreaElement | null = null;
          await waitUntil(() => {
            textarea = panel.querySelector<HTMLTextAreaElement>(
              '[data-slot="ai-approval-reject-note"] textarea',
            );
            return Boolean(textarea && !textarea.disabled);
          }, 'Reject note textarea did not open', 10_000);
          assertCondition(textarea, 'Missing reject note textarea');
          setTextareaValue(textarea, reason.trim());
          const submitLabel = t('ai.workspace.approval.rejectSubmit');
          const submitButton = [
            ...panel.querySelectorAll<HTMLButtonElement>('button'),
          ].find((btn) => btn.getAttribute('aria-label') === submitLabel);
          assertCondition(submitButton && !submitButton.disabled, 'Reject-with-note submit button unavailable');
          submitButton.click();
          return;
        }
      }

      const rejectLabel = t('ai.workspace.approval.reject');
      const rejectButton = [...panel.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.getAttribute('aria-label') === rejectLabel,
      );
      assertCondition(rejectButton && !rejectButton.disabled, 'Missing enabled reject button');
      rejectButton.click();
    },

    async waitForQuestionPanel(timeoutMs = 60_000) {
      let panel: HTMLElement | null = null;
      await waitUntil(() => {
        panel = document.querySelector<HTMLElement>('[data-slot="ai-question-panel"]');
        return Boolean(panel);
      }, 'Question panel [data-slot="ai-question-panel"] did not appear', timeoutMs);
      assertCondition(panel, 'Missing question panel');
      return panel;
    },

    async answerQuestionViaUi(optionText: string) {
      const panel = await this.waitForQuestionPanel(30_000);
      const optionButtons = [
        ...panel.querySelectorAll<HTMLElement>('[data-slot="toggle-group-item"]'),
      ];
      const match = optionButtons.find((item) => item.innerText.includes(optionText));
      if (match) {
        match.click();
      } else {
        const textarea = panel.querySelector<HTMLTextAreaElement>('textarea');
        assertCondition(
          textarea && !textarea.disabled,
          `Neither matching option "${optionText}" nor custom answer textarea found in question panel`,
        );
        setTextareaValue(textarea, optionText);
      }

      const submitLabel = t('ai.workspace.question.submit');
      let submitBtn: HTMLButtonElement | undefined;
      await waitUntil(() => {
        submitBtn = [...panel.querySelectorAll<HTMLButtonElement>('button')].find(
          (btn) => btn.innerText.trim().includes(submitLabel) && !btn.disabled,
        );
        return Boolean(submitBtn);
      }, 'Question panel submit button did not become enabled', 10_000);
      assertCondition(submitBtn, 'Missing enabled question submit button');
      submitBtn.click();
    },

    headerTitle() {
      return document.querySelector<HTMLElement>('.ai-session-title')?.innerText.trim() ?? '';
    },

    headerStatus() {
      return (
        document
          .querySelector<HTMLElement>('[data-slot="ai-workspace-header"]')
          ?.getAttribute('data-session-status') ?? null
      );
    },

    visibleText() {
      return panelRoot().innerText;
    },

    hasSelector(selector: string) {
      return Boolean(panelRoot().querySelector(selector));
    },

    countSelector(selector: string) {
      return panelRoot().querySelectorAll(selector).length;
    },
  };
}

async function postBridge(token: string, path: string, body: unknown): Promise<void> {
  await fetch(`/${path}/${token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function setupModelRoute(
  modelCfg: RunnerModelConfig,
  runId: string,
): Promise<{
  selection: ModelSelection;
  model: ResolvedModel;
  cleanup: () => Promise<void>;
}> {
  if (modelCfg.reuseAppRoutes) {
    await useLlmRoutesStore.getState().hydrate();
    const snap = await invokeListAiRoutes();
    const selection: ModelSelection | undefined =
      modelCfg.routeId && modelCfg.modelId
        ? {
            routeId: modelCfg.routeId,
            modelId: modelCfg.modelId,
            ...(modelCfg.reasoningEffort ? { reasoningEffort: modelCfg.reasoningEffort } : {}),
          }
        : snap.defaultSelection;
    assertCondition(
      selection,
      'reuseAppRoutes enabled but no defaultSelection or routeId/modelId was found in ShellSpan routes',
    );
    const matchedRoute = snap.routes.find((item) => item.id === selection.routeId);
    assertCondition(
      matchedRoute,
      `Selected route "${selection.routeId}" was not found in ShellSpan routes`,
    );
    const resolved = await invokeResolveAiSelection(selection, matchedRoute.revision);
    return {
      selection,
      model: resolved,
      cleanup: async () => undefined,
    };
  }

  const routeId = `e2e-agent-${runId}`;
  const kind = profileProtocol(modelCfg.presetId);
  const definition = await invokeAiSetupModelDefinition({
    id: routeId,
    kind,
    baseUrl: modelCfg.baseUrl,
    model: modelCfg.modelId,
    profile: modelCfg.presetId,
    requiresApiKey: Boolean(modelCfg.apiKey),
  });

  const before = await invokeListAiRoutes();
  const route: ProviderRoute = {
    id: routeId,
    revision: 0,
    displayName: `Agent E2E (${modelCfg.modelId})`,
    adapterId: modelCfg.adapterId,
    baseUrl: modelCfg.baseUrl,
    auth: { kind: 'none' },
    replayDomainId: `e2e-${runId}`,
    presetId: modelCfg.presetId,
    models: { [modelCfg.modelId]: definition },
    defaults: {
      routeId,
      modelId: modelCfg.modelId,
      ...(modelCfg.reasoningEffort ? { reasoningEffort: modelCfg.reasoningEffort } : {}),
    },
    retryPolicy: { ...DEFAULT_RETRY_POLICY },
    timeouts: { requestHeadersMs: 60_000, firstByteMs: 60_000, streamIdleMs: 180_000 },
  };
  const selection: ModelSelection = {
    routeId,
    modelId: modelCfg.modelId,
    ...(modelCfg.reasoningEffort ? { reasoningEffort: modelCfg.reasoningEffort } : {}),
  };

  const saved = await invokeSaveAiRoutes({
    routes: [...before.routes, route],
    defaultSelection: selection,
    expectedRevision: before.revision,
    ...(modelCfg.apiKey ? { secrets: { [routeId]: modelCfg.apiKey } } : {}),
  });
  await useLlmRoutesStore.getState().hydrate();
  const savedRoute = saved.routes.find((item) => item.id === routeId);
  assertCondition(savedRoute, `Saved route "${routeId}" missing from route snapshot`);
  const resolved = await invokeResolveAiSelection(selection, savedRoute.revision);

  return {
    selection,
    model: resolved,
    cleanup: async () => {
      try {
        const latest = await invokeListAiRoutes();
        const remaining = latest.routes.filter((item) => item.id !== routeId);
        await invokeSaveAiRoutes({
          routes: remaining,
          defaultSelection:
            latest.defaultSelection?.routeId === routeId ? undefined : latest.defaultSelection,
          expectedRevision: latest.revision,
        });
      } catch {
        // Ignore cleanup errors during teardown
      }
    },
  };
}

async function setupSshEnvironment(
  sshCfg: RunnerSshConfig,
  runId: string,
): Promise<{ ssh: E2eSshContext; cleanup: () => Promise<void> }> {
  let trustedHost = false;
  let profileSaved = false;
  let passwordStored = false;
  let terminalId: string | undefined;

  const hostCheck = await invokeCheckHostKey(sshCfg.host, sshCfg.port);
  assertCondition(
    hostCheck.status === 'match' || hostCheck.status === 'notFound',
    `SSH host key check failed for ${sshCfg.host}:${sshCfg.port}: status=${hostCheck.status}`,
  );
  if (hostCheck.status === 'notFound') {
    assertCondition(
      hostCheck.fingerprint,
      `Missing SSH host fingerprint for ${sshCfg.host}:${sshCfg.port}`,
    );
    await invokeTrustHost(sshCfg.host, sshCfg.port, hostCheck.fingerprint);
    trustedHost = true;
  }

  const profileId = `e2e-ssh-${runId}`;
  const now = Date.now();
  const profileRow: ProfileRow = {
    id: profileId,
    name: `E2E SSH (${sshCfg.host})`,
    host: sshCfg.host,
    port: sshCfg.port,
    username: sshCfg.username,
    authMethod: sshCfg.authMethod,
    ...(sshCfg.privateKeyPath ? { privateKeyPath: sshCfg.privateKeyPath } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const profile: ConnectionProfile = {
    ...profileRow,
    ...(sshCfg.password ? { password: sshCfg.password } : {}),
  };

  await invokeAddProfile(profileRow);
  profileSaved = true;
  if (sshCfg.authMethod === 'password' && sshCfg.password) {
    await invokeStoreProfilePassword(profileId, sshCfg.password);
    passwordStored = true;
  }
  useProfileStore.setState((state) => ({ profiles: [...state.profiles, profile] }));

  const terminal = await invokeCreateSession(buildSessionCreateRequest(profile, 100, 28));
  terminalId = terminal.sessionId;
  flushSync(() => useTerminalStore.getState().addSession(terminal, profileId));

  await waitUntil(
    () =>
      useTerminalStore
        .getState()
        .sessions.some((s) => s.sessionId === terminal.sessionId && s.status === 'connected'),
    `SSH terminal did not connect to ${sshCfg.host}:${sshCfg.port}`,
    45_000,
  );
  // Allow shell prompt integration a brief window to settle (non-fatal for plain shells)
  await waitUntil(
    () =>
      useTerminalStore
        .getState()
        .sessions.some((s) => s.sessionId === terminal.sessionId && Boolean(s.promptReady)),
    'SSH prompt readiness check',
    6_000,
  ).catch(() => undefined);

  return {
    ssh: {
      terminal,
      profile,
      remoteWorkDir: sshCfg.remoteWorkDir,
      sudoEnabled: sshCfg.sudoEnabled,
    },
    cleanup: async () => {
      if (terminalId) {
        await invokeCloseSession(terminalId).catch(() => undefined);
        useTerminalStore.getState().removeSession(terminalId);
      }
      if (passwordStored) {
        await invokeDeleteProfilePassword(profileId).catch(() => undefined);
      }
      if (profileSaved) {
        await invokeRemoveProfile(profileId).catch(() => undefined);
        useProfileStore.setState((state) => ({
          profiles: state.profiles.filter((item) => item.id !== profileId),
        }));
      }
      if (trustedHost) {
        await invokeRemoveKnownHost(sshCfg.host, sshCfg.port).catch(() => undefined);
      }
    },
  };
}

async function runSuite(): Promise<void> {
  const params = new URL(location.href).searchParams;
  const token = params.get('token');
  assertCondition(token, 'Missing E2E loopback token');
  assertCondition(isTauriRuntime(), 'Agent Conversation E2E requires a real Tauri desktop runtime');

  const configResponse = await fetch(`/__e2e-config/${token}`);
  assertCondition(configResponse.ok, `Failed to fetch E2E config (${configResponse.status})`);
  const config = (await configResponse.json()) as RunnerConfig;

  await initI18n('zh-CN');
  useAppStore.getState().setActiveSection('terminal');

  const host = document.getElementById('root');
  assertCondition(host, 'Missing #root mount container');
  const root = createRoot(host);
  flushSync(() => root.render(<E2eAppHost />));

  await getCurrentWindow().show().catch(() => undefined);
  await getCurrentWindow().setFocus().catch(() => undefined);

  const createdSessionIds: string[] = [];
  let activeCaseSessionIds: string[] = [];
  const cleanups: (() => Promise<void>)[] = [];
  const allEventsBySession = new Map<string, AgentSessionEvent[]>();
  const allLeasesBySession = new Map<string, AgentTerminalLeaseEvent[]>();

  const summarizeSessionEvents = (sid: string): string => {
    const evs = allEventsBySession.get(sid) ?? [];
    const chunkCount = evs.filter((e) => e.type === 'assistant/chunk').length;
    const tail = evs
      .filter((event) => event.type !== 'assistant/chunk')
      .slice(-10)
      .map((event) => {
        if (event.type === 'tool/call') return `tool/call(${event.data.call.name})`;
        if (event.type === 'tool/result') return `tool/result(${event.data.name}:${event.data.status})`;
        if (event.type === 'tool/approval') return `tool/approval(${event.data.status})`;
        if (event.type === 'request/retry') return `request/retry(#${event.data.attempt}:${event.data.reason})`;
        if (event.type === 'request/failure') return `request/failure(${event.data.failure.kind}:${event.data.failure.message.slice(0, 80)})`;
        if (event.type === 'assistant/message') return `assistant/message(stop=${event.data.stopReason},blocks=${event.data.content.length})`;
        return event.type;
      });
    return `chunks=${chunkCount}, events=[${tail.join(' -> ')}]`;
  };

  const unlistenSession = await listenToAgentRuntimeSession(({ payload }) => {
    let list = allEventsBySession.get(payload.sessionId);
    if (!list) {
      list = [];
      allEventsBySession.set(payload.sessionId, list);
    }
    list.push(payload);
  });
  const unlistenLease = await listenToAgentTerminalLease(({ payload }) => {
    let list = allLeasesBySession.get(payload.agentSessionId);
    if (!list) {
      list = [];
      allLeasesBySession.set(payload.agentSessionId, list);
    }
    list.push(payload);
  });
  cleanups.push(async () => {
    unlistenSession();
    unlistenLease();
  });

  const ui = createUiDriver(allEventsBySession);
  const workspace = createWorkspaceFs(token);
  const reports: CaseReport[] = [];

  try {
    const modelSetup = await setupModelRoute(config.model, config.runId);
    cleanups.push(modelSetup.cleanup);

    const localTerminal = await invokeCreateLocalSession(
      100,
      28,
      undefined,
      'shellspan.native-input',
      undefined,
      config.localWorkspaceDir,
    );
    flushSync(() => useTerminalStore.getState().addSession(localTerminal));
    cleanups.push(async () => {
      await invokeCloseSession(localTerminal.sessionId).catch(() => undefined);
      useTerminalStore.getState().removeSession(localTerminal.sessionId);
    });
    await waitUntil(
      () =>
        useTerminalStore
          .getState()
          .sessions.some(
            (s) => s.sessionId === localTerminal.sessionId && s.status === 'connected',
          ),
      'Local E2E terminal failed to connect',
      25_000,
    );
    await waitUntil(
      () =>
        useTerminalStore
          .getState()
          .sessions.some(
            (s) => s.sessionId === localTerminal.sessionId && Boolean(s.promptReady),
          ),
      'Local E2E terminal did not reach integrated prompt',
      15_000,
    ).catch(() => undefined);

    const selectedCatalog = E2E_CASE_CATALOG.filter((item) => config.caseIds.includes(item.id));
    const needsSsh = selectedCatalog.some((item) => item.requiresSsh);
    let sshContext: E2eSshContext | undefined;
    if (config.ssh && needsSsh) {
      await postBridge(token, '__e2e-progress', {
        event: 'setup',
        message: `Connecting SSH server ${config.ssh.username}@${config.ssh.host}:${config.ssh.port}...`,
      });
      const sshSetup = await Promise.race([
        setupSshEnvironment(config.ssh, config.runId),
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `SSH setup timed out after 45s for ${config.ssh!.username}@${config.ssh!.host}:${config.ssh!.port}`,
                ),
              ),
            45_000,
          ),
        ),
      ]);
      sshContext = sshSetup.ssh;
      cleanups.push(sshSetup.cleanup);
      // Restore focus to local terminal by default until an SSH case activates it
      flushSync(() => useTerminalStore.getState().setActiveSession(localTerminal.sessionId));
    }

    const createSession = async (
      options: CreateManagedSessionOptions,
    ): Promise<ManagedAgentSession> => {
      const sessionId = `e2e-${config.runId.slice(0, 8)}-${crypto.randomUUID().slice(0, 8)}`;
      const events: AgentSessionEvent[] = [];
      const leases: AgentTerminalLeaseEvent[] = [];
      allEventsBySession.set(sessionId, events);
      allLeasesBySession.set(sessionId, leases);

      await invokeCreateAgentRuntimeSession({
        sessionId,
        taskId: sessionId,
        goal: options.goal,
        target: options.target,
        permissionMode: options.permissionMode ?? 'operator',
        executionSurface: options.executionSurface ?? 'direct',
        capabilityScope: options.capabilityScope,
        bypassLocalSandbox: options.bypassLocalSandbox,
      });
      createdSessionIds.push(sessionId);
      activeCaseSessionIds.push(sessionId);

      if (options.projectRoot && !options.target?.cwd && !options.target?.rootPath) {
        await invokeBindAgentProjectRoot({ sessionId, root: options.projectRoot });
      }
      await invokeStartAgentRuntime({ sessionId, selection: modelSetup.selection });

      if (options.openInUi !== false) {
        await ui.openSession(sessionId);
      }

      const fetchSnapshot = () => invokeGetAgentRuntimeSession({ sessionId });
      let consumedTurnEnds = 0;

      const countTurnEnds = (): number =>
        events.filter((event) => event.type === 'turn/end').length;

      const summarizeRecentEvents = (): string => summarizeSessionEvents(sessionId);

      const waitForStatus = async (
        expected: readonly AgentSessionRuntimeStatus[],
        timeoutMs = Math.max(10_000, config.caseTimeoutMs - 5_000),
      ): Promise<AgentSessionSnapshot> => {
        let latest = await fetchSnapshot();
        const deadline = Date.now() + timeoutMs;
        while (!expected.includes(latest.status)) {
          if (Date.now() >= deadline) {
            throw new Error(
              `Timed out waiting for session ${sessionId} status in [${expected.join(', ')}]; last status="${latest.status}" events=${latest.eventCount} recent=[${summarizeRecentEvents()}]`,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 150));
          latest = await fetchSnapshot();
        }
        return latest;
      };

      const extractAssistantTexts = (): string[] =>
        events
          .filter(
            (event): event is Extract<AgentSessionEvent, { type: 'assistant/message' }> =>
              event.type === 'assistant/message',
          )
          .map((event) =>
            event.data.content
              .filter(
                (block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text',
              )
              .map((block) => block.text)
              .join('\n'),
          );

      return {
        sessionId,
        events,
        leases,
        snapshot: fetchSnapshot,
        async committedEvents() {
          const all: AgentSessionEvent[] = [];
          let afterSeq: number | undefined;
          for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
            const page = await invokeGetCommittedAgentRuntimeEvents(
              { sessionId, afterSeq, limit: 500 },
              { logLifecycle: false },
            );
            all.push(...page.events);
            if (page.nextCursor === undefined || page.events.length === 0) break;
            afterSeq = page.events[page.events.length - 1].seq;
          }
          return all;
        },
        sendFollowup(content) {
          return invokeAgentRuntimeFollowup({
            sessionId,
            messageId: crypto.randomUUID(),
            content,
          });
        },
        sendSteer(content) {
          return invokeAgentRuntimeSteer({
            sessionId,
            messageId: crypto.randomUUID(),
            content,
          });
        },
        syncTurnBaseline() {
          consumedTurnEnds = countTurnEnds();
        },
        async waitForRunning(timeoutMs = 30_000) {
          await waitForStatus(['running', 'waiting'], timeoutMs);
        },
        async waitForIdle(timeoutMs = Math.max(10_000, config.caseTimeoutMs - 5_000)) {
          const baseline = consumedTurnEnds;
          const deadline = Date.now() + timeoutMs;
          // Wait until a brand-new turn starts or completes (never returning early on a prior turn's idle state).
          while (Date.now() < deadline) {
            const snap = await fetchSnapshot();
            const currentTurnEnds = countTurnEnds();
            const hasNewTurnEnd = currentTurnEnds > baseline;
            const settled =
              snap.status === 'idle' ||
              snap.status === 'completed' ||
              snap.status === 'failed' ||
              snap.status === 'cancelled';
            if ((hasNewTurnEnd && settled) || snap.status === 'failed') {
              consumedTurnEnds = currentTurnEnds;
              return snap;
            }
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
          const latest = await fetchSnapshot();
          throw new Error(
            `Timed out waiting for session ${sessionId} turn completion (baseline=${baseline}, turnEnds=${countTurnEnds()}); last status="${latest.status}" events=${latest.eventCount} recent=[${summarizeRecentEvents()}]`,
          );
        },
        waitForStatus,
        async waitForEvent<T extends AgentSessionEvent['type']>(
          type: T,
          predicate?: (event: Extract<AgentSessionEvent, { type: T }>) => boolean,
          timeoutMs = config.caseTimeoutMs,
        ) {
          let matched: Extract<AgentSessionEvent, { type: T }> | undefined;
          await waitUntil(
            () => {
              matched = events.find(
                (event): event is Extract<AgentSessionEvent, { type: T }> =>
                  event.type === type &&
                  (!predicate || predicate(event as Extract<AgentSessionEvent, { type: T }>)),
              );
              return Boolean(matched);
            },
            `Timed out waiting for event "${type}" on session ${sessionId}; recent=[${summarizeRecentEvents()}]`,
            timeoutMs,
            100,
          );
          assertCondition(matched, `Missing expected event "${type}"`);
          return matched;
        },
        latestAssistantText() {
          const texts = extractAssistantTexts();
          return texts[texts.length - 1] ?? '';
        },
        allAssistantText() {
          return extractAssistantTexts().join('\n');
        },
        toolResults() {
          return events.filter(
            (event): event is Extract<AgentSessionEvent, { type: 'tool/result' }> =>
              event.type === 'tool/result',
          );
        },
        assertNoRequestFailure() {
          const failure = events.find(
            (event): event is Extract<AgentSessionEvent, { type: 'request/failure' }> =>
              event.type === 'request/failure',
          );
          if (failure) {
            throw new Error(
              `LLM request failed (${failure.data.failure.kind}): ${failure.data.failure.message}`,
            );
          }
        },
      };
    };

    const runtimeContext: E2eRuntimeContext = {
      selection: modelSetup.selection,
      model: modelSetup.model,
      caseTimeoutMs: config.caseTimeoutMs,
      localTerminal,
      localWorkspaceDir: config.localWorkspaceDir,
      ssh: sshContext,
      ui,
      workspace,
      createSession,
      async setActiveTerminal(sessionId: string) {
        flushSync(() => useTerminalStore.getState().setActiveSession(sessionId));
        await new Promise((resolve) => setTimeout(resolve, 60));
      },
      log(message: string) {
        void postBridge(token, '__e2e-progress', { event: 'log', message }).catch(() => undefined);
      },
    };

    for (const meta of selectedCatalog) {
      const runner = E2E_CASE_RUNNERS[meta.id];
      const startedAt = Date.now();
      await postBridge(token, '__e2e-progress', {
        event: 'case-start',
        id: meta.id,
        suite: meta.suite,
        title: meta.title,
      });

      // Reset active terminal to local before every case
      flushSync(() => useTerminalStore.getState().setActiveSession(localTerminal.sessionId));
      activeCaseSessionIds = [];

      let report: CaseReport;
      try {
        assertCondition(runner, `No runner implementation registered for case "${meta.id}"`);
        const outcome = await Promise.race([
          runner(runtimeContext),
          new Promise<never>((_, reject) =>
            setTimeout(() => {
              const trace = activeCaseSessionIds
                .map((sid) => `${sid}: ${summarizeSessionEvents(sid)}`)
                .join(' | ');
              reject(
                new Error(
                  `Case "${meta.id}" timed out after ${config.caseTimeoutMs}ms${trace ? ` :: ${trace}` : ''}`,
                ),
              );
            }, config.caseTimeoutMs),
          ),
        ]);
        report = {
          id: meta.id,
          suite: meta.suite,
          title: meta.title,
          status: outcome.status,
          durationMs: Date.now() - startedAt,
          ...(outcome.skipReason ? { skipReason: outcome.skipReason } : {}),
          details: outcome.details,
        };
      } catch (error) {
        report = {
          id: meta.id,
          suite: meta.suite,
          title: meta.title,
          status: 'failed',
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
          details: {},
        };
      } finally {
        // Immediately release sessions & terminal leases after every case so no state leaks across cases.
        for (const sid of [...activeCaseSessionIds].reverse()) {
          await invokeCancelAgentRuntime({ sessionId: sid }).catch(() => undefined);
          await invokeArchiveAgentRuntimeSession({ sessionId: sid }).catch(() => undefined);
          await invokeDeleteAgentRuntimeSession({ sessionId: sid }).catch(() => undefined);
          const idx = createdSessionIds.indexOf(sid);
          if (idx >= 0) createdSessionIds.splice(idx, 1);
        }
        activeCaseSessionIds = [];
        const terminalsToCheck = [
          localTerminal.sessionId,
          ...(sshContext ? [sshContext.terminal.sessionId] : []),
        ];
        for (const termId of terminalsToCheck) {
          await waitUntil(
            async () => (await invokeGetAgentTerminalOwner(termId).catch(() => null)) === null,
            `Terminal ${termId} lease remained busy after case ${meta.id}`,
            10_000,
            100,
          ).catch(() => undefined);
        }
      }

      reports.push(report);
      await postBridge(token, '__e2e-progress', {
        event: 'case-end',
        report,
      });
    }

    const passed = reports.filter((r) => r.status === 'passed').length;
    const failed = reports.filter((r) => r.status === 'failed').length;
    const skipped = reports.filter((r) => r.status === 'skipped').length;

    await postBridge(token, '__e2e-result', {
      ok: failed === 0,
      model: {
        routeId: modelSetup.selection.routeId,
        modelId: modelSetup.selection.modelId,
        imageInput: modelSetup.model.imageInput,
        contextWindow: modelSetup.model.contextWindow,
      },
      sshConfigured: Boolean(sshContext),
      summary: { total: reports.length, passed, failed, skipped },
      cases: reports,
    });
  } catch (error) {
    await postBridge(token, '__e2e-result', {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      summary: {
        total: reports.length,
        passed: reports.filter((r) => r.status === 'passed').length,
        failed: reports.filter((r) => r.status === 'failed').length + 1,
        skipped: reports.filter((r) => r.status === 'skipped').length,
      },
      cases: reports,
    }).catch(() => undefined);
  } finally {
    // Clean up every temporary Agent session created during this run
    for (const sessionId of createdSessionIds.reverse()) {
      await invokeCancelAgentRuntime({ sessionId }).catch(() => undefined);
      await invokeArchiveAgentRuntimeSession({ sessionId }).catch(() => undefined);
      await invokeDeleteAgentRuntimeSession({ sessionId }).catch(() => undefined);
    }
    for (const cleanup of cleanups.reverse()) {
      await cleanup().catch(() => undefined);
    }
    root.unmount();
    await getCurrentWindow().close().catch(() => undefined);
  }
}

void runSuite();
