import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { openHostPath } from '@/lib/host/host-navigation';
import { t } from '@/locales';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAppStore } from '@/stores/appStore';
import { isAgentWorkspaceTerminalVisible, useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useProfileStore } from '@/stores/profileStore';
import { useSftpStore } from '@/stores/sftpStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import { useToastStore } from '@/stores/toastStore';
import { useWorkbenchToolsStore } from '@/stores/workbenchToolsStore';
import type { PortForwardKind } from '@/types';
import type { AiProviderPreset } from '@/types/ai';
import { liveAppActionDedupe, type AppActionDedupeSet } from './dedupe';
import {
  isAgentWorkspaceProjectSessionId,
  isAgentWorkspaceTerminalSessionId,
  isTerminalAgentSessionId,
  isWorkbenchAskSessionId,
  resolveAgentWorkspaceSessionLane,
} from '@/lib/ai/session-ownership';
import {
  OPEN_AGENT_SESSION_EVENT,
  OPEN_AI_CATALOG_OVERRIDE_EVENT,
  OPEN_AI_PROVIDER_DRAFT_EVENT,
  OPEN_CONNECTION_DRAFT_EVENT,
  OPEN_PORT_FORWARD_DRAFT_EVENT,
  PREFILL_AGENT_PROMPT_EVENT,
  type AiCatalogOverrideDraft,
  type AiCatalogOverrideEventDetail,
  type AiCatalogOverrideModelDraft,
  type AiProviderDraftEventDetail,
  type AiProviderRouteDraft,
  type AiProviderRouteModelDraft,
  type AppActionDispatchContext,
  type AppActionDispatchResult,
  type AppUiAction,
  type ConnectionDraftEventDetail,
  type ConnectionProfileDraft,
  type PortForwardRuleDraft,
  type PrefillAgentPromptEventDetail,
} from './types';

const ALLOWED_AI_PROVIDER_PRESETS = new Set<AiProviderPreset>([
  'ollama',
  'openai',
  'anthropic',
  'deepseek',
  'minimax',
  'kimi',
  'qwen',
  'glm',
  'volcengine',
  'openrouter',
  'custom',
]);
const ALLOWED_CATALOG_OVERRIDE_PROFILES = new Set<string>([
  'ollama',
  'openai',
  'anthropic',
  'deepseek',
  'minimax',
  'kimi',
  'qwen',
  'glm',
  'volcengine',
]);

export const OPEN_LOCAL_TERMINAL_EVENT = 'shellspan:open-local-terminal';

let pendingAiProviderDraft: AiProviderDraftEventDetail | null = null;
let pendingAiCatalogOverride: AiCatalogOverrideEventDetail | null = null;
let pendingConnectionDraft: ConnectionDraftEventDetail | null = null;
let pendingPrefillPrompt: PrefillAgentPromptEventDetail | null = null;
let pendingLocalTerminalOpen = false;

export function consumePendingAiProviderDraft(): AiProviderDraftEventDetail | null {
  const next = pendingAiProviderDraft;
  pendingAiProviderDraft = null;
  return next;
}

export function consumePendingAiCatalogOverride(): AiCatalogOverrideEventDetail | null {
  const next = pendingAiCatalogOverride;
  pendingAiCatalogOverride = null;
  return next;
}

export function consumePendingConnectionDraft(): ConnectionDraftEventDetail | null {
  const next = pendingConnectionDraft;
  pendingConnectionDraft = null;
  return next;
}

export function consumePendingPrefillPrompt(): PrefillAgentPromptEventDetail | null {
  const next = pendingPrefillPrompt;
  pendingPrefillPrompt = null;
  return next;
}

export function consumePendingLocalTerminalOpen(): boolean {
  if (!pendingLocalTerminalOpen) return false;
  pendingLocalTerminalOpen = false;
  return true;
}

const MAX_LINKED_TERMINAL_ACTIONS = 256;
const linkedTerminalByActionId = new Map<string, string>();
const inFlightConnectCountByActionId = new Map<string, number>();
const terminalLinkListeners = new Set<() => void>();
let terminalLinkVersion = 0;
let terminalStoreLinkSubscribed = false;

function notifyTerminalLinkListeners(): void {
  terminalLinkVersion += 1;
  for (const listener of terminalLinkListeners) {
    listener();
  }
}

function findTerminalSessionById(
  sessions: readonly TerminalSession[],
  targetId: string,
): TerminalSession | undefined {
  return sessions.find((session) => session.sessionId === targetId)
    ?? sessions.find((session) => session.replacesSessionId === targetId)
    ?? sessions.find((session) => Boolean(session.replacedSessionIds?.includes(targetId)));
}

function ensureTerminalLinkSubscription(): void {
  if (terminalStoreLinkSubscribed) return;
  terminalStoreLinkSubscribed = true;
  useTerminalStore.subscribe((state) => {
    if (linkedTerminalByActionId.size === 0) return;
    let changed = false;
    for (const [actionId, trackedId] of linkedTerminalByActionId.entries()) {
      const matched = findTerminalSessionById(state.sessions, trackedId);
      if (matched && matched.sessionId !== trackedId) {
        linkedTerminalByActionId.set(actionId, matched.sessionId);
        changed = true;
      }
    }
    if (changed) {
      notifyTerminalLinkListeners();
    }
  });
}

export function linkAppActionToTerminal(actionId: string, terminalSessionId: string): void {
  if (!actionId || !terminalSessionId) return;
  ensureTerminalLinkSubscription();
  if (linkedTerminalByActionId.get(actionId) === terminalSessionId) return;
  linkedTerminalByActionId.delete(actionId);
  linkedTerminalByActionId.set(actionId, terminalSessionId);
  if (linkedTerminalByActionId.size > MAX_LINKED_TERMINAL_ACTIONS) {
    const oldest = linkedTerminalByActionId.keys().next().value;
    if (oldest !== undefined) linkedTerminalByActionId.delete(oldest);
  }
  notifyTerminalLinkListeners();
}

export function subscribeAppActionTerminalLinks(listener: () => void): () => void {
  ensureTerminalLinkSubscription();
  terminalLinkListeners.add(listener);
  return () => {
    terminalLinkListeners.delete(listener);
  };
}

export function getAppActionTerminalLinksVersion(): number {
  return terminalLinkVersion;
}

export function resetAppActionTerminalLinks(): void {
  inFlightConnectCountByActionId.clear();
  if (linkedTerminalByActionId.size === 0) return;
  linkedTerminalByActionId.clear();
  notifyTerminalLinkListeners();
}

export function resolveConnectTerminalTarget(
  profileId: string,
  actionId?: string,
  sessions: readonly TerminalSession[] = useTerminalStore.getState().sessions,
): { readonly session: TerminalSession | null; readonly hasRecordedLink: boolean } {
  if (actionId && linkedTerminalByActionId.has(actionId)) {
    const trackedId = linkedTerminalByActionId.get(actionId)!;
    return {
      session: findTerminalSessionById(sessions, trackedId) ?? null,
      hasRecordedLink: true,
    };
  }
  for (let index = sessions.length - 1; index >= 0; index -= 1) {
    if (sessions[index].profileId === profileId) {
      return {
        session: sessions[index],
        hasRecordedLink: false,
      };
    }
  }
  return { session: null, hasRecordedLink: false };
}

function focusTerminalSession(
  target: TerminalSession,
  source: AppActionDispatchContext['source'],
  exitedAgentWorkspace: boolean,
): AppActionDispatchResult {
  const terminal = useTerminalStore.getState();
  const app = useAppStore.getState();
  const agentWorkspace = useAgentWorkspaceStore.getState();
  const alreadyInView = !exitedAgentWorkspace
    && !app.settingsDialogOpen
    && app.activeSection === 'terminal'
    && terminal.activeSessionId === target.sessionId
    && isAgentWorkspaceTerminalVisible(agentWorkspace);
  terminal.setActiveSession(target.sessionId);
  if (agentWorkspace.enabled && !isAgentWorkspaceTerminalVisible(agentWorkspace)) {
    agentWorkspace.setTerminalOpen(true);
  }
  app.setActiveSection('terminal');
  if (source !== 'agent') {
    requestAnimationFrame(() => {
      const currentApp = useAppStore.getState();
      if (
        currentApp.settingsDialogOpen
        || currentApp.activeSection !== 'terminal'
        || useTerminalStore.getState().activeSessionId !== target.sessionId
      ) {
        return;
      }
      const currentFocus = useAgentWorkspaceStore.getState();
      if (!isAgentWorkspaceTerminalVisible(currentFocus)) {
        return;
      }
      terminalRegistry.get(target.sessionId)?.focus();
    });
  }
  return alreadyInView
    ? { status: 'applied', exitedAgentWorkspace, alreadyInView: true, targetLabel: target.title }
    : { status: 'applied', exitedAgentWorkspace };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asPort(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535
    ? value
    : undefined;
}

function parseConnectionDraft(raw: Record<string, unknown>): ConnectionProfileDraft | null {
  const host = asString(raw.host);
  if (!host) return null;
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  return {
    name: asString(raw.name),
    host,
    port: asPort(raw.port),
    username: asString(raw.username),
    group: asString(raw.group),
    tags,
    notes: asString(raw.notes),
  };
}

function parsePortForwardDraft(raw: Record<string, unknown>): PortForwardRuleDraft | null {
  const profileId = asString(raw.profileId);
  const name = asString(raw.name);
  const kind = raw.kind;
  const localPort = asPort(raw.localPort);
  if (
    !profileId
    || !name
    || (kind !== 'local' && kind !== 'remote' && kind !== 'dynamic')
    || !localPort
  ) {
    return null;
  }
  const remotePort = asPort(raw.remotePort);
  if (kind !== 'dynamic' && !remotePort) {
    return null;
  }
  return {
    profileId,
    name,
    kind: kind as PortForwardKind,
    localPort,
    remoteHost: asString(raw.remoteHost),
    remotePort,
    autoStart: Boolean(raw.autoStart),
  };
}

function asPositiveSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

function parseAiProviderRouteDraft(raw: Record<string, unknown>): AiProviderRouteDraft | null {
  const routeId = asString(raw.routeId);
  const presetRaw = asString(raw.preset);
  if (presetRaw !== undefined && !ALLOWED_AI_PROVIDER_PRESETS.has(presetRaw as AiProviderPreset)) {
    return null;
  }
  const preset = presetRaw as AiProviderPreset | undefined;
  if (!routeId && !preset) return null;
  let models: AiProviderRouteModelDraft[] | undefined;
  if (raw.models !== undefined) {
    if (!Array.isArray(raw.models)) return null;
    models = [];
    for (const item of raw.models) {
      const record = asRecord(item);
      const id = record ? asString(record.id) : undefined;
      if (!record || !id) return null;
      const contextWindow = record.contextWindow === undefined ? undefined : asPositiveSafeInt(record.contextWindow);
      const maxOutputTokens = record.maxOutputTokens === undefined ? undefined : asPositiveSafeInt(record.maxOutputTokens);
      const requestOutputTokens = record.requestOutputTokens === undefined ? undefined : asPositiveSafeInt(record.requestOutputTokens);
      if (
        (record.contextWindow !== undefined && contextWindow === undefined)
        || (record.maxOutputTokens !== undefined && maxOutputTokens === undefined)
        || (record.requestOutputTokens !== undefined && requestOutputTokens === undefined)
      ) {
        return null;
      }
      models.push({
        id,
        displayName: asString(record.displayName),
        contextWindow,
        maxOutputTokens,
        requestOutputTokens,
      });
    }
  }
  return {
    routeId,
    preset,
    name: asString(raw.name),
    baseUrl: asString(raw.baseUrl),
    model: asString(raw.model),
    models,
  };
}

function asSupport(value: unknown): 'supported' | 'unsupported' | 'unknown' | undefined {
  return value === 'supported' || value === 'unsupported' || value === 'unknown' ? value : undefined;
}

function parseAiCatalogOverrideDraft(raw: Record<string, unknown>): AiCatalogOverrideDraft | null {
  const profile = asString(raw.profile);
  if (!profile || !ALLOWED_CATALOG_OVERRIDE_PROFILES.has(profile)) return null;
  const defaultModel = asString(raw.defaultModel);
  let models: AiCatalogOverrideModelDraft[] | undefined;
  if (raw.models !== undefined) {
    if (!Array.isArray(raw.models)) return null;
    models = [];
    for (const item of raw.models) {
      const record = asRecord(item);
      const id = record ? asString(record.id) : undefined;
      const contextWindow = record ? asPositiveSafeInt(record.contextWindow) : undefined;
      const maxOutputTokens = record ? asPositiveSafeInt(record.maxOutputTokens) : undefined;
      if (!record || !id || !contextWindow || !maxOutputTokens || maxOutputTokens > contextWindow) {
        return null;
      }
      const toolCalling = record.toolCalling === undefined ? undefined : asSupport(record.toolCalling);
      const imageInput = record.imageInput === undefined ? undefined : asSupport(record.imageInput);
      if (
        (record.toolCalling !== undefined && toolCalling === undefined)
        || (record.imageInput !== undefined && imageInput === undefined)
      ) {
        return null;
      }
      models.push({
        id,
        displayName: asString(record.displayName),
        contextWindow,
        maxOutputTokens,
        toolCalling,
        imageInput,
      });
    }
  }
  if (!defaultModel && (!models || models.length === 0)) return null;
  return { profile, defaultModel, models };
}

function normalizeSftpComparablePath(path: string | undefined): string {
  if (!path) return '';
  const trimmed = path.trim();
  if (trimmed === '/' || trimmed === '') return trimmed;
  return trimmed.replace(/\/+$/u, '');
}

function maybeExitAgentWorkspaceFor(action: AppUiAction, source: AppActionDispatchContext['source']): boolean {
  const agentWorkspace = useAgentWorkspaceStore.getState();
  if (!agentWorkspace.enabled) return false;
  if (
    action.type === 'focusTerminal'
    || action.type === 'connectTerminalProfile'
    || action.type === 'openLocalTerminal'
    || action.type === 'openAgentSession'
    || action.type === 'prefillAgentPrompt'
  ) {
    return false;
  }
  if (action.type === 'navigateSection' && action.section === 'terminal') {
    if (!isAgentWorkspaceTerminalVisible(agentWorkspace)) agentWorkspace.setTerminalOpen(true);
    return false;
  }
  agentWorkspace.leave();
  if (source === 'agent') {
    useToastStore.getState().addToast(t('appAction.exitedAgentWorkspace'), 'info');
  }
  return true;
}

export function dispatchAppAction(
  action: AppUiAction,
  context: AppActionDispatchContext,
  dedupe: AppActionDedupeSet = liveAppActionDedupe,
): AppActionDispatchResult {
  if (context.actionId && !dedupe.claim(context.actionId)) {
    return { status: 'deduplicated' };
  }

  const agentWorkspaceBefore = useAgentWorkspaceStore.getState();
  const agentWorkspaceTerminalWasHidden = agentWorkspaceBefore.enabled && !isAgentWorkspaceTerminalVisible(agentWorkspaceBefore);
  let exitedAgentWorkspace = maybeExitAgentWorkspaceFor(action, context.source);

  switch (action.type) {
    case 'navigateSection': {
      const app = useAppStore.getState();
      const alreadyInView = !exitedAgentWorkspace
        && !app.settingsDialogOpen
        && !(action.section === 'terminal' && agentWorkspaceTerminalWasHidden)
        && app.activeSection === action.section
        && (!action.workbenchTab || app.activeWorkbenchTab === action.workbenchTab);
      app.setActiveSection(action.section);
      if (action.workbenchTab) {
        app.setActiveWorkbenchTab(action.workbenchTab);
      }
      return alreadyInView
        ? { status: 'applied', exitedAgentWorkspace, alreadyInView: true }
        : { status: 'applied', exitedAgentWorkspace };
    }
    case 'navigateSettings': {
      useAppStore.getState().openSettings(action.settingsSection);
      return { status: 'applied', exitedAgentWorkspace };
    }
    case 'focusTerminal': {
      const terminal = useTerminalStore.getState();
      const target = findTerminalSessionById(terminal.sessions, action.terminalSessionId);
      if (!target) {
        return {
          status: 'targetNotFound',
          exitedAgentWorkspace,
          detail: `Terminal session ${action.terminalSessionId} not found`,
        };
      }
      return focusTerminalSession(target, context.source, exitedAgentWorkspace);
    }
    case 'connectTerminalProfile': {
      const linkKey = context.linkActionId ?? context.actionId;
      if (context.source === 'user') {
        const { session: existing } = resolveConnectTerminalTarget(action.profileId, linkKey);
        if (existing) {
          if (linkKey && !linkedTerminalByActionId.has(linkKey)) {
            linkAppActionToTerminal(linkKey, existing.sessionId);
          }
          return focusTerminalSession(existing, context.source, exitedAgentWorkspace);
        }
        if (linkKey && (inFlightConnectCountByActionId.get(linkKey) ?? 0) > 0) {
          const agentWorkspace = useAgentWorkspaceStore.getState();
          if (agentWorkspace.enabled && !isAgentWorkspaceTerminalVisible(agentWorkspace)) {
            agentWorkspace.setTerminalOpen(true);
          }
          return { status: 'applied', exitedAgentWorkspace };
        }
      }
      const profile = useProfileStore.getState().getProfile(action.profileId);
      if (!profile) {
        return {
          status: 'targetNotFound',
          exitedAgentWorkspace,
          detail: `Profile ${action.profileId} not found`,
        };
      }
      const agentWorkspace = useAgentWorkspaceStore.getState();
      if (agentWorkspace.enabled && !isAgentWorkspaceTerminalVisible(agentWorkspace)) {
        agentWorkspace.setTerminalOpen(true);
      }
      let connectStarted = false;
      let connectEnded = false;
      document.dispatchEvent(new CustomEvent('shellspan:connect-profile', {
        detail: {
          profileId: action.profileId,
          target: 'terminal',
          initialDirectory: action.initialDirectory,
          onConnectStart: linkKey
            ? () => {
                if (connectStarted) return;
                connectStarted = true;
                inFlightConnectCountByActionId.set(
                  linkKey,
                  (inFlightConnectCountByActionId.get(linkKey) ?? 0) + 1,
                );
              }
            : undefined,
          onConnectEnd: linkKey
            ? () => {
                if (!connectStarted || connectEnded) return;
                connectEnded = true;
                const remaining = (inFlightConnectCountByActionId.get(linkKey) ?? 1) - 1;
                if (remaining <= 0) {
                  inFlightConnectCountByActionId.delete(linkKey);
                } else {
                  inFlightConnectCountByActionId.set(linkKey, remaining);
                }
              }
            : undefined,
          onAttemptStarted: linkKey
            ? (attemptId: string) => {
                linkAppActionToTerminal(linkKey, attemptId);
              }
            : undefined,
        },
      }));
      return { status: 'applied', exitedAgentWorkspace };
    }
    case 'openLocalTerminal': {
      const agentWorkspace = useAgentWorkspaceStore.getState();
      if (agentWorkspace.enabled && !isAgentWorkspaceTerminalVisible(agentWorkspace)) {
        agentWorkspace.setTerminalOpen(true);
      }
      useAppStore.getState().setActiveSection('terminal');
      const event = new CustomEvent(OPEN_LOCAL_TERMINAL_EVENT, { cancelable: true });
      const handled = !document.dispatchEvent(event);
      if (!handled) {
        pendingLocalTerminalOpen = true;
      }
      return { status: 'applied', exitedAgentWorkspace };
    }
    case 'openSftpPath': {
      const profile = useProfileStore.getState().getProfile(action.profileId);
      if (!profile) {
        return {
          status: 'targetNotFound',
          exitedAgentWorkspace,
          detail: `Profile ${action.profileId} not found`,
        };
      }
      const app = useAppStore.getState();
      const sftp = useSftpStore.getState();
      const openConnection = sftp.connections.find((connection) => (
        connection.profileId === profile.id || connection.leftProfileId === profile.id
      ));
      const openSide = openConnection?.profileId === profile.id ? 'remote' : 'local';
      const currentPanePath = openConnection
        ? (openSide === 'remote' ? openConnection.remotePath : openConnection.localPath)
        : undefined;
      const alreadyInView = !exitedAgentWorkspace
        && !app.settingsDialogOpen
        && app.activeSection === 'sftp'
        && Boolean(openConnection)
        && sftp.activeConnectionId === openConnection?.id
        && !openConnection?.pendingConnection
        && !openConnection?.connectionAttemptIds?.[openSide]
        && normalizeSftpComparablePath(currentPanePath) === normalizeSftpComparablePath(action.path);
      if (alreadyInView) {
        return { status: 'applied', exitedAgentWorkspace, alreadyInView: true };
      }
      openHostPath(profile, action.path);
      app.setActiveSection('sftp');
      return { status: 'applied', exitedAgentWorkspace };
    }
    case 'openHostTool': {
      const profile = useProfileStore.getState().getProfile(action.profileId);
      if (!profile) {
        return {
          status: 'targetNotFound',
          exitedAgentWorkspace,
          detail: `Profile ${action.profileId} not found`,
        };
      }
      const app = useAppStore.getState();
      const tools = useWorkbenchToolsStore.getState();
      app.setActiveSection('workbench');
      if (action.tool === 'portForward') {
        tools.selectPortForwardProfile(action.profileId);
        app.setActiveWorkbenchTab('portForwards');
      } else if (action.tool === 'agentSecurity') {
        tools.requestAgentSecurity(action.profileId);
        app.setActiveWorkbenchTab('connections');
      } else {
        tools.openHostOverview(action.profileId);
        app.setActiveWorkbenchTab('connections');
      }
      return { status: 'applied', exitedAgentWorkspace };
    }
    case 'openAgentSession': {
      const sessionId = action.agentSessionId;
      const agentWorkspace = useAgentWorkspaceStore.getState();
      const aiPanel = useAiPanelStore.getState();
      if (isAgentWorkspaceProjectSessionId(sessionId) || isAgentWorkspaceTerminalSessionId(sessionId)) {
        const lane = resolveAgentWorkspaceSessionLane(sessionId);
        if (lane === 'project') {
          agentWorkspace.enterForProject(undefined, sessionId);
        } else {
          agentWorkspace.enterForTerminal(undefined, sessionId);
        }
        aiPanel.requestOpenSession(sessionId);
      } else if (isWorkbenchAskSessionId(sessionId)) {
        if (agentWorkspace.enabled) {
          agentWorkspace.leave();
          exitedAgentWorkspace = true;
        }
        useAppStore.getState().setActiveSection('workbench');
        aiPanel.setOpen(true, 'workbench');
        aiPanel.requestOpenSession(sessionId);
      } else if (isTerminalAgentSessionId(sessionId)) {
        if (agentWorkspace.enabled) {
          agentWorkspace.leave();
          exitedAgentWorkspace = true;
        }
        useAppStore.getState().setActiveSection('terminal');
        aiPanel.setOpen(true, 'terminal');
        aiPanel.requestOpenSession(sessionId);
      } else if (!agentWorkspace.enabled) {
        const activeSection = useAppStore.getState().activeSection;
        const aiSection = activeSection === 'terminal' ? 'terminal' : 'workbench';
        if (activeSection === 'sftp') {
          useAppStore.getState().setActiveSection('workbench');
        }
        aiPanel.setOpen(true, aiSection);
        aiPanel.requestOpenSession(sessionId);
      } else {
        agentWorkspace.leave();
        exitedAgentWorkspace = true;
        useAppStore.getState().setActiveSection('terminal');
        aiPanel.setOpen(true, 'terminal');
        aiPanel.requestOpenSession(sessionId);
      }
      requestAnimationFrame(() => {
        window.dispatchEvent(new CustomEvent(OPEN_AGENT_SESSION_EVENT, {
          detail: { sessionId },
        }));
      });
      return { status: 'applied', exitedAgentWorkspace };
    }
    case 'prefillAgentPrompt': {
      const prompt = action.prompt.trim();
      if (!prompt) {
        return { status: 'invalidPayload', exitedAgentWorkspace, detail: 'Prompt must be non-empty' };
      }
      const agentWorkspace = useAgentWorkspaceStore.getState();
      if (!agentWorkspace.enabled) {
        const activeSection = useAppStore.getState().activeSection;
        const aiSection = activeSection === 'terminal' ? 'terminal' : 'workbench';
        if (activeSection === 'sftp') {
          useAppStore.getState().setActiveSection('workbench');
        }
        useAiPanelStore.getState().setOpen(true, aiSection);
      } else if (agentWorkspace.rightPaneMaximized) {
        agentWorkspace.setRightPaneMaximized(false);
      }
      const detail: PrefillAgentPromptEventDetail = { prompt, profileId: action.profileId };
      pendingPrefillPrompt = detail;
      requestAnimationFrame(() => {
        window.dispatchEvent(new CustomEvent(PREFILL_AGENT_PROMPT_EVENT, {
          detail,
        }));
      });
      if (context.source === 'deepLink') {
        useToastStore.getState().addToast(t('appAction.deepLinkPromptPrefilled'), 'info');
      }
      return { status: 'applied', exitedAgentWorkspace };
    }
    case 'openProposalDraft': {
      const raw = asRecord(action.draft);
      if (!raw) {
        return { status: 'invalidPayload', exitedAgentWorkspace, detail: 'Draft payload must be an object' };
      }
      if (action.kind === 'connectionProfile') {
        const draft = parseConnectionDraft(raw);
        if (!draft) {
          return { status: 'invalidPayload', exitedAgentWorkspace, detail: 'Invalid connectionProfile draft' };
        }
        const detail: ConnectionDraftEventDetail = { proposalId: action.proposalId, draft };
        pendingConnectionDraft = detail;
        const app = useAppStore.getState();
        app.setActiveSection('workbench');
        app.setActiveWorkbenchTab('connections');
        requestAnimationFrame(() => {
          document.dispatchEvent(new CustomEvent(OPEN_CONNECTION_DRAFT_EVENT, {
            detail,
          }));
        });
        return { status: 'applied', exitedAgentWorkspace };
      }
      if (action.kind === 'portForward') {
        const draft = parsePortForwardDraft(raw);
        if (!draft) {
          return { status: 'invalidPayload', exitedAgentWorkspace, detail: 'Invalid portForward draft' };
        }
        const profile = useProfileStore.getState().getProfile(draft.profileId);
        if (!profile) {
          return {
            status: 'targetNotFound',
            exitedAgentWorkspace,
            detail: `Profile ${draft.profileId} not found`,
          };
        }
        const app = useAppStore.getState();
        useWorkbenchToolsStore.getState().requestPortForwardDraft(draft.profileId, {
          name: draft.name,
          kind: draft.kind,
          localPort: draft.localPort,
          remoteHost: draft.remoteHost,
          remotePort: draft.remotePort,
          autoStart: draft.autoStart,
        });
        app.setActiveSection('workbench');
        app.setActiveWorkbenchTab('portForwards');
        requestAnimationFrame(() => {
          document.dispatchEvent(new CustomEvent(OPEN_PORT_FORWARD_DRAFT_EVENT, {
            detail: { proposalId: action.proposalId, draft },
          }));
        });
        return { status: 'applied', exitedAgentWorkspace };
      }
      if (action.kind === 'aiProviderRoute') {
        const draft = parseAiProviderRouteDraft(raw);
        if (!draft) {
          return { status: 'invalidPayload', exitedAgentWorkspace, detail: 'Invalid aiProviderRoute draft' };
        }
        const detail: AiProviderDraftEventDetail = { proposalId: action.proposalId, draft };
        pendingAiProviderDraft = detail;
        useAppStore.getState().openSettings('ai');
        requestAnimationFrame(() => {
          document.dispatchEvent(new CustomEvent(OPEN_AI_PROVIDER_DRAFT_EVENT, { detail }));
        });
        return { status: 'applied', exitedAgentWorkspace };
      }
      if (action.kind === 'aiCatalogOverride') {
        const draft = parseAiCatalogOverrideDraft(raw);
        if (!draft) {
          return { status: 'invalidPayload', exitedAgentWorkspace, detail: 'Invalid aiCatalogOverride draft' };
        }
        const detail: AiCatalogOverrideEventDetail = { proposalId: action.proposalId, draft };
        pendingAiCatalogOverride = detail;
        useAppStore.getState().openSettings('ai');
        requestAnimationFrame(() => {
          document.dispatchEvent(new CustomEvent(OPEN_AI_CATALOG_OVERRIDE_EVENT, { detail }));
        });
        return { status: 'applied', exitedAgentWorkspace };
      }
      return { status: 'invalidPayload', exitedAgentWorkspace, detail: 'Unsupported proposal draft kind' };
    }
  }
}

export function switchSftpConnection(connectionId: string): void {
  useSftpStore.getState().setActiveConnection(connectionId);
  useAppStore.getState().setActiveSection('sftp');
}
