import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useProfileStore } from '@/stores/profileStore';
import {
  projectHostLabel,
  remoteProjectKey,
  resolveProjectDisplayName,
  useWorkbenchWorkspaceStore,
} from '@/stores/workbenchWorkspaceStore';
import {
  ensureManagedSandboxTerminal,
  syncManagedSandboxTerminalTitles,
  useSandboxSessionTitleStore,
  useSessionSandboxDomainsStore,
} from '@/lib/terminal/sandbox-terminal';
import { agentTerminalLeaseState, type AgentTerminalLeaseView } from '@/components/terminal/agent-terminal-lease-state';
import { useTerminalTaskNavigation } from '@/components/terminal/agent-terminal-task-navigation';
import { toast } from 'sonner';
import { latestFailureRecovery } from '@/lib/ai/failure-recovery';
import { aiErrorMessage } from '@/lib/ai/error-message';
import { ApprovalDecisionGuard, approvalIdentityKey } from '@/lib/ai/approval-decision';

import { sharedAgentSessionAdapter, submissionMemoryFor, type AiSubmissionContext } from '@/lib/ai/submission-memory';
import { AiSubmissionQueue } from '@/lib/ai/submission-queue';
import { acknowledgeDetachedImageDraft, holdDetachedImageDraft, restoreCancelledImageDraft } from '@/lib/ai/image-drafts';
import { builtinSkillPreview } from '@/lib/ai/builtin-skills';
import { listProjectDirectories as readProjectDirectories } from '@/lib/ai/project-directory-completion';
import { questionKey } from '@/types/agent-question';
import { QuestionSubmissionError, questionSubmissionIssue, reconcileQuestionSubmission } from '@/lib/ai/question-submission';
import { useImageDraft } from './use-image-draft';
import { useSubagentBudget } from './use-subagent-budget';
import { childBudgetExhausted } from '@/lib/ai/subagent-continuation';
import { sessionProviderConfig } from '@/lib/ai/session-settings';
import { initialSessionIntent } from '@/lib/ai/session-intent';
import { belongsToAiWorkspace, isTopLevelAiSession, listAllAiSessions } from '@/lib/ai/session-list';
import {
  isAgentWorkspaceProjectSessionId,
  isAgentWorkspaceTerminalSessionId,
  isTerminalAgentSessionId,
  isWorkbenchAskSessionId,
} from '@/lib/ai/session-ownership';
import type { AiProviderConfig } from '@/types/ai';
import { requireVision } from '@/lib/ai/vision-contract';
import { loadResolvedModel, requestOutputTokenBudget } from '@/lib/ai/provider-contract';
import { resolveAiSubmission } from '@/lib/ai/submission-policy';
import { recordMemoryBreadcrumb } from '@/lib/host/memory-breadcrumbs';
import {
  createAiComposerState,
  reduceAiComposer,
  type AiComposerEffect,
  type AiComposerEvent,
  type AiComposerState,
} from '@/lib/ai/composer-machine';
import {
  reconcileOptimisticSubmissions,
  withRetainedFailedSubmissions,
  withOptimisticConversationNodes,
  type AiOptimisticSubmission,
} from '@/lib/ai/optimistic-submission';
import { AiPreparationTimeoutError, normalizeAiSessionError, sessionArchiveErrorMessage } from '@/lib/ai/session-error';
import {
  boundTerminalReconnectIntegrationState,
  boundTerminalReconnectUnavailableCopy,
  canContinueBoundTerminalReconnectInDirect,
  canContinueOnReconnectedTerminal,
  canVerifyTerminalContinuation,
  isDirectReconnectedTerminal,
  isRetryableTerminalIntegrationUnavailable,
  terminalReconnectErrorKey,
} from '@/lib/ai/reconnected-terminal';
import {
  type AiConversationNode,
  type AiConversationNodeOf,
} from '@/lib/ai/conversation-node';
import {
  createAiWorkspaceNavigationState,
  sessionRouteKey,
  type AiScrollAnchor,
  type AiWorkspaceNavigationState,
} from '@/lib/ai/panel-route';
import {
  cloneSessionView,
  type AiCreateSessionInput,
  type AiInboxMutationInput,
  type AiInboxItem,
  type AiPendingApproval,
  type AiSessionAdapter,
  type AiSessionSummary,
  type AiSessionView,
  type AiSubmitInput,
} from '@/lib/ai/session-adapter';
import { generateId } from '@/lib/utils';
import { t } from '@/locales';
import {
  OPEN_AGENT_SESSION_EVENT,
  PREFILL_AGENT_PROMPT_EVENT,
  type OpenAgentSessionEventDetail,
  type PrefillAgentPromptEventDetail,
} from '@/lib/app-actions/types';
import { consumePendingPrefillPrompt } from '@/lib/app-actions/registry';
import { useAgentPermissionStore } from '@/stores/agentPermissionStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { flushAiSettingsPreferences, useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useTerminalAgentExecution } from '@/hooks/useTerminalAgentExecution';
import { useAiDraftStore } from '@/stores/aiDraftStore';
import { useAgentQuestionStore } from '@/stores/agentQuestionStore';
import { decodeDocumentMessage, documentMessageSummary, encodeDocumentMessage } from '@/lib/ai/document-message';
import { chatReferenceFile } from '@/lib/ai/chat-reference';
import { routeProviderConfigs, useLlmRoutesStore } from '@/stores/llmRoutesStore';
import { invokeAgentImagePreview, isTauriRuntime, listenToAgentRuntimeSession } from '@/lib/ipc/tauri';
import { imageErrorKey } from '@/lib/ai/image-error';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import { readTerminalCurrentDirectory } from '@/lib/terminal/terminal-current-directory';
import {
  terminalConnectionPresentationState,
  type RealTerminalPresentationState,
  type RemoteGlibcMismatch,
  type WindowsPowerShell7Unavailable,
} from '@/lib/terminal/terminal-surface-semantics';
import { terminalLoginLabel, terminalLoginScopeKey } from '@/lib/ai/terminal-login-scope';
import {
  canContinueHistoricalConversation,
  loadHistoricalSources,
  withHistoricalConversation,
} from '@/lib/ai/historical-continuation';
import { getRecentTerminalOutputSnapshot, truncateAiContext } from '@/lib/terminal/terminal-output-buffer';
import type { AppSection } from '@/types';
import type { AgentPermissionMode } from '@/types/agent-approval';
import type { AgentImageRef, AgentImageUpload, AgentInboxImageEdit } from '@/types/agent-image';
import type {
  AgentExecutionSurface,
  AgentInboxMutation,
  AgentSessionEvent,
  AgentSessionPermissionMode,
  AgentSessionTarget,
  AgentTerminalContextSnapshot,
} from '@/types/agent-session';

const OPTIMISTIC_COMMIT_TIMEOUT_MS = 15_000;
const MAX_AGENT_TERMINAL_SNAPSHOT_BYTES = 32 * 1024;
export const WORKBENCH_AI_TARGET_ID = 'workbench-ai';
type AiAnnouncement = Extract<AiComposerEffect, { type: 'announce' }>['reason'];

function isOwnedTerminalOccupancy(
  occupancy: AgentTerminalLeaseView,
  ownSessionId: string | null | undefined,
  subagents: readonly { readonly sessionId: string }[] | undefined,
): boolean {
  if (!ownSessionId) return false;
  const ownerId = occupancy.rootAgentSessionId ?? occupancy.agentSessionId;
  if (ownerId === ownSessionId || occupancy.agentSessionId === ownSessionId) return true;
  return Boolean(subagents?.some((subagent) => subagent.sessionId === occupancy.agentSessionId));
}

export type AiSessionControllerAdapter = AiSessionAdapter<'agent'>;

export const AI_SESSION_IDLE_HIBERNATION_MS = 60_000;

export interface UseAiSessionControllerInput {
  readonly active?: boolean;
  readonly agentWorkspaceMode?: boolean;
  readonly scope: Extract<AppSection, 'terminal' | 'workbench'>;
  readonly adapter?: AiSessionControllerAdapter;
  readonly idleHibernationMs?: number;
  readonly now?: () => number;
  readonly operationId?: () => string;
  readonly resolveTerminalDirectory?: (session: TerminalSession) => Promise<string | null>;
}

export type AiAvailabilityAction = 'reconnect' | 'continue' | 'continueInDirect' | 'openSettings' | 'none';
export type AiAvailabilityTone = 'info' | 'warning';

export interface AiSessionController {
  readonly selectedProvider?: AiProviderConfig;
  readonly selectedPermission?: AgentPermissionMode;
  readonly selectedExecutionSurface: AgentExecutionSurface;
  readonly sandboxDirectOnly: 'local' | 'remote' | undefined;
  readonly localSandbox: boolean;
  readonly sandboxVisiblePty: boolean;
  readonly canToggleLocalSandbox: boolean;
  readonly localSandboxOptOut: boolean;
  readonly setLocalSandboxOptOut: (optOut: boolean) => void;
  readonly glibcMismatch: RemoteGlibcMismatch | null;
  readonly windowsPowerShell7Fallback: WindowsPowerShell7Unavailable | null;
  readonly settingsBusy: boolean;
  readonly selectModel: (provider: AiProviderConfig) => Promise<void>;
  readonly selectPermission: (mode: AgentPermissionMode) => Promise<void>;
  readonly selectExecutionSurface: (
    surface: AgentExecutionSurface,
    options?: { readonly persistDefault?: boolean },
  ) => void;
  readonly imageDraft: ReturnType<typeof useImageDraft>;
  /** Changes on navigation/reset, but not when a submission creates its session. */
  readonly submissionContext?: object;
  readonly listFileReferences: import('@/types/agent-file-reference').ListFileReferences;
  readonly listProjectDirectories: import('@/types/agent-file-reference').ListProjectDirectories;
  readonly listSkills: (root?: string) => Promise<import('@/types/agent-skill').SkillUserList>;
  readonly skillsScopeKey: string;
  readonly skillsNeedsRoot: boolean;
  readonly projectTargetLabel: string;
  readonly answerQuestion: AiSessionAdapter['answerQuestion'];
  readonly refreshQuestionAnswer: AiSessionAdapter['answerQuestion'];
  readonly resolveSkillProposal: NonNullable<AiSessionAdapter['resolveSkillProposal']>;
  readonly inspectSkillTarget: NonNullable<AiSessionAdapter['inspectSkillTarget']>;
  readonly view: AiSessionView | null;
  readonly restoringSession: boolean;
  readonly contextSettling: boolean;
  readonly pendingNodes: readonly AiConversationNode[];
  readonly composer: AiComposerState;
  readonly providerLabel: string;
  readonly modelLabel: string;
  readonly canStartAgent: boolean;
  readonly canSubmitAgent: boolean;
  readonly realTerminalState: RealTerminalPresentationState;
  readonly agentUnavailableReason: string | null;
  readonly agentUnavailableAction: AiAvailabilityAction;
  readonly agentUnavailableTone: AiAvailabilityTone;
  readonly boundTerminalReconnectUnavailable: boolean;
  readonly continueReconnectedInDirect: (() => void) | null;
  readonly terminalConflict: boolean;
  readonly historyScopeLabel: string | null;
  readonly readOnlySession: boolean;
  readonly historicalTargetUnavailable: boolean;
  readonly announcement: AiAnnouncement | null;
  readonly navigation: AiWorkspaceNavigationState;
  readonly sessions: readonly AiSessionSummary[];
  readonly sessionsLoading: boolean;
  readonly sessionsLoaded: boolean;
  readonly sessionsError: string | null;
  readonly archivingSessionId: string | null;
  readonly deletingSessionId: string | null;
  readonly approvalDecision: 'approve' | 'reject' | null;
  readonly approvalError: string | null;
  readonly approvalArguments: unknown | null;
  readonly approvalArgumentsLoading: boolean;
  readonly approvalArgumentsError: string | null;
  readonly loadingOlder: boolean;
  readonly queueMutation: AiQueueMutationState | null;
  readonly renamingSessionId: string | null;
  readonly renameError: string | null;
  readonly setDraft: (value: string) => void;
  readonly submit: (
    gesture: 'keyboard' | 'primary',
    accelerated?: boolean,
    options?: { readonly draftOverride?: string },
  ) => boolean;
  readonly submitPrompt: (input: { readonly content: string }) => void;
  readonly stop: () => void;
  readonly continueOnReconnectedTerminal: (() => void) | null;
  readonly terminalReconnectBusy: boolean;
  readonly terminalReconnectBusyVisible: boolean;
  readonly historicalContinuationAvailable: boolean;
  readonly historicalContinuationBusy: boolean;
  readonly historicalContinuationError: string | null;
  readonly retryFailedDraft: (failedDraftId: string) => void;
  readonly discardFailedDraft: (failedDraftId: string) => void;
  readonly failedDraftRetryBlockedReason: string | null;
  readonly dismissError: () => void;
  readonly retrySync: () => Promise<void>;
  readonly retryModel: (turnId: string) => void;
  readonly retryingModel: boolean;
  readonly wakeRetry: () => void;
  readonly wakingRetry: boolean;
  readonly compactSession: () => void;
  readonly compacting: boolean;
  readonly messageRewind: {
    readonly canRewind: boolean;
    readonly disabledReason?: string;
    readonly open: boolean;
    readonly loading: boolean;
    readonly submitting: boolean;
    readonly error: string | null;
    readonly preview: import('@/types/agent-session').AgentSessionRewindPreview | null;
    readonly hasCurrentDraft: boolean;
    readonly requestRewind: (node: import('@/lib/ai/conversation-node').AiConversationNodeOf<'userMessage'>) => void;
    readonly cancelRewind: () => void;
    readonly confirmRewind: (rollbackFiles: boolean) => void;
  };
  readonly openSessions: () => void;
  readonly openSession: (summary: AiSessionSummary) => void;
  readonly newSession: () => void;
  readonly refreshSessions: () => void;
  readonly readSessionReference: (summary: AiSessionSummary, signal: AbortSignal) => Promise<File>;
  readonly archiveSession: (summary: AiSessionSummary) => void;
  readonly deleteSession: (summary: AiSessionSummary) => void;
  readonly editQueueItem: (item: AiInboxItem) => Promise<boolean>;
  readonly updateQueueItem: (item: AiInboxItem, content: string, images?: AgentInboxImageEdit) => Promise<boolean>;
  readonly removeQueueItem: (item: AiInboxItem) => void;
  readonly steerQueueItem: (item: AiInboxItem) => void;
  readonly resumeQueueItem: (item: AiInboxItem) => void;
  readonly reorderQueueLane: (lane: AiInboxItem['lane'], orderedItemIds: readonly string[]) => void;
  readonly retryQueueMutation: () => Promise<boolean>;
  readonly dismissQueueMutation: () => void;
  readonly discardQueueEdit: (itemId: string) => void;
  readonly renameSession: (summary: AiSessionSummary, title: string) => void;
  readonly back: () => void;
  readonly openStoredToolOutput: (node: AiConversationNodeOf<'tool'>, artifactId: string) => void;
  readonly openArtifactDetails: (node: AiConversationNodeOf<'artifact'>) => void;
  readonly saveScrollAnchor: (anchor: AiScrollAnchor) => void;
  readonly completeRouteReturn: () => void;
  readonly approve: (options?: { readonly allowForSession?: boolean; readonly allowForHost?: boolean }) => void;
  readonly reject: (reason?: string) => void;
  readonly loadOlder: () => void;
  readonly loadArtifact: AiSessionAdapter['loadArtifact'];
}

export interface AiQueueMutationState {
  readonly intent: AgentInboxMutation;
  readonly status: 'pending' | 'retrying' | 'failed';
  readonly error: string | null;
  readonly conflict: boolean;
}

const TERMINAL_RECONNECT_BUSY_DELAY_MS = 150;

function runtimeTarget(session: TerminalSession, workspaceRoot?: string): AgentSessionTarget {
  const local = session.host === 'local' && session.port === 0;
  return {
    kind: local ? 'local' : 'remote',
    targetId: `terminal-${session.sessionId}`,
    sessionId: session.sessionId,
    label: session.title,
    ...(session.profileId ? { profileId: session.profileId } : {}),
    ...(local ? {} : { host: session.host, port: session.port, username: session.username }),
    ...(workspaceRoot ? local ? { cwd: workspaceRoot } : { rootPath: workspaceRoot } : {}),
  };
}

function normalizedWorkspaceRoot(root: string | undefined): string | null {
  const selectedRoot = root?.trim();
  if (!selectedRoot
    || !(/^(?:\/|[A-Za-z]:[\\/])/.test(selectedRoot))
    || /[\x00-\x1f]/.test(selectedRoot)) return null;
  return selectedRoot;
}

function permissionMode(mode: AgentPermissionMode): AgentSessionPermissionMode {
  if (mode === 'plan') return 'plan';
  if (mode === 'autoApproveReadOnly') return 'scopedAutopilot';
  if (mode === 'fullAccess') return 'operator';
  return 'requestApproval';
}

function permissionModeForUi(mode: AgentSessionPermissionMode | undefined): AgentPermissionMode {
  if (mode === 'plan') return 'plan';
  if (mode === 'scopedAutopilot') return 'autoApproveReadOnly';
  if (mode === 'operator') return 'fullAccess';
  return 'requestApproval';
}

function permissionModeLabelKey(mode: AgentSessionPermissionMode) {
  if (mode === 'plan') return 'agent.permission.plan' as const;
  if (mode === 'scopedAutopilot') return 'agent.permission.autoApproveReadOnly' as const;
  if (mode === 'operator') return 'agent.permission.fullAccessSelected' as const;
  return 'agent.permission.requestApproval' as const;
}

function needsVolatileApprovalArguments(approval: AiPendingApproval): boolean {
  if (approval.toolName !== 'write_terminal_input' && approval.toolName !== 'wait_terminal'
    && approval.toolName !== 'insert_vim_text') {
    return false;
  }
  if (!approval.arguments || typeof approval.arguments !== 'object' || Array.isArray(approval.arguments)) {
    return false;
  }
  const arguments_ = approval.arguments as Record<string, unknown>;
  if (arguments_.contentPersisted !== false) return false;
  if (approval.toolName === 'write_terminal_input') {
    return arguments_.inputKind === 'text' || arguments_.inputKind === 'paste';
  }
  return arguments_.textProvided === true;
}

function matchesActiveTerminalTarget(
  sessionView: AiSessionView | null | undefined,
  terminal: TerminalSession | undefined,
): boolean {
  if (!sessionView || !terminal) return false;
  if (sessionView.snapshot.value.header.target?.sessionId === terminal.sessionId) return true;
  return terminal.ptyInfo?.sandboxBinding?.agentSessionId === sessionView.summary.id;
}

function isDirectRemoteSessionView(
  sessionView: AiSessionView | null | undefined,
): boolean {
  const target = sessionView?.snapshot.value.header.target;
  return Boolean(
    target
    && target.kind === 'remote'
    && target.profileId
    && target.sessionId === `direct-${target.profileId}`,
  );
}

function sameOptimistic(
  left: readonly AiOptimisticSubmission[],
  right: readonly AiOptimisticSubmission[],
): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function mergeSessionSummaries(
  current: readonly AiSessionSummary[],
  incoming: readonly AiSessionSummary[],
): readonly AiSessionSummary[] {
  if (incoming.length === 0) return current;
  const byKey = new Map<string, AiSessionSummary>();
  for (const summary of current) byKey.set(`${summary.kind}:${summary.id}`, summary);
  let changed = false;
  for (const summary of incoming) {
    const key = `${summary.kind}:${summary.id}`;
    const existing = byKey.get(key);
    if (
      !existing
      || existing.title !== summary.title
      || existing.status !== summary.status
      || existing.updatedAt !== summary.updatedAt
      || existing.archived !== summary.archived
      || existing.targetId !== summary.targetId
      || existing.revision !== summary.revision
    ) {
      byKey.set(key, summary);
      changed = true;
    }
  }
  if (!changed) return current;
  return [...byKey.values()].sort((left, right) => (
    right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id)
  ));
}

function patchSessionSummariesFromEvent(
  current: readonly AiSessionSummary[],
  event: AgentSessionEvent,
): { readonly next: readonly AiSessionSummary[]; readonly found: boolean } {
  const index = current.findIndex((summary) => summary.kind === 'agent' && summary.id === event.sessionId);
  if (index < 0) return { next: current, found: false };
  const existing = current[index];
  const updatedAt = new Date(event.timeUnixMs).toISOString();
  let updated: AiSessionSummary | null = null;
  if (event.type === 'agent/status') {
    if (existing.status !== event.data.status || existing.updatedAt !== updatedAt) {
      updated = { ...existing, status: event.data.status, updatedAt };
    }
  } else if (event.type === 'session/ended') {
    if (existing.status !== event.data.status || existing.updatedAt !== updatedAt) {
      updated = { ...existing, status: event.data.status, updatedAt };
    }
  } else if (event.type === 'session/renamed') {
    if (existing.title !== event.data.title || existing.updatedAt !== updatedAt) {
      updated = { ...existing, title: event.data.title, updatedAt };
    }
  } else if (event.type === 'session/terminal_reconnected') {
    if (existing.targetId !== event.data.target.targetId || existing.updatedAt !== updatedAt) {
      updated = { ...existing, targetId: event.data.target.targetId, updatedAt };
    }
  }
  if (!updated) return { next: current, found: true };
  const next = current.slice();
  next[index] = updated;
  next.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
  return { next, found: true };
}

function mergeSavedDraftContent(existing: string, incoming: string): string {
  const left = decodeDocumentMessage(existing);
  const right = decodeDocumentMessage(incoming);
  const text = [left.text, right.text].filter(Boolean).join('\n');
  const seen = new Set(left.documents.map((doc) => doc.id));
  const documents = [
    ...left.documents,
    ...right.documents.filter((doc) => !seen.has(doc.id)),
  ];
  const skills = [...(left.skills ?? []), ...(right.skills ?? [])];
  try {
    return encodeDocumentMessage(text, documents, false, skills);
  } catch {
    return existing;
  }
}

function generateCompactUuid(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

/** Interpret Composer effects against the Agent adapter while committed views stay adapter-owned. */
export function useAiSessionController({
  scope,
  active = true,
  agentWorkspaceMode = false,
  adapter: providedAdapter,
  idleHibernationMs = AI_SESSION_IDLE_HIBERNATION_MS,
  now = Date.now,
  operationId = generateId,
  resolveTerminalDirectory = readTerminalCurrentDirectory,
}: UseAiSessionControllerInput): AiSessionController {
  const terminalAgentWorkspaceMode = scope === 'terminal' && agentWorkspaceMode;
  const projectAgentWorkspaceMode = scope === 'workbench' && agentWorkspaceMode;
  const [adapter] = useState(() => providedAdapter ?? sharedAgentSessionAdapter());
  const submissionMemory = useMemo(() => submissionMemoryFor(adapter), [adapter]);
  const canRestoreWorkbench = providedAdapter !== undefined || isTauriRuntime();
  const agentWorkspaceTargetId = useAgentWorkspaceStore(state => state.targetSessionId);
  const initialAgentWorkspaceSessionId = useRef(
    agentWorkspaceMode
      && useAgentWorkspaceStore.getState().conversationSessionId
      && belongsToAiWorkspace({ id: useAgentWorkspaceStore.getState().conversationSessionId! }, scope, agentWorkspaceMode)
      ? useAgentWorkspaceStore.getState().conversationSessionId
      : null,
  ).current;
  const initialPersistedRestoreRef = useRef<string | null>(initialAgentWorkspaceSessionId);
  const agentWorkspaceRestored = useRef(false);
  const activeTerminalId = useTerminalStore((state) => (
    scope !== 'terminal'
      ? null
      : terminalAgentWorkspaceMode
        ? agentWorkspaceTargetId
        : state.workspace === 'terminal'
          ? state.activeSessionId
          : (state.workspaceViews.terminal?.activeSessionId ?? null)
  ));
  const activeTerminal = useTerminalStore((state) => (
    activeTerminalId
      ? state.sessions.find((item) => item.sessionId === activeTerminalId)
      : undefined
  ));
  const workbenchSelectedRoot = useWorkbenchWorkspaceStore((state) => (
    projectAgentWorkspaceMode ? state.selectedRoot : null
  ));
  const workbenchSelectedProjectKey = useWorkbenchWorkspaceStore((state) => (
    projectAgentWorkspaceMode ? state.selectedProjectKey : null
  ));
  const workbenchSelectedRemoteProject = useWorkbenchWorkspaceStore((state) => {
    if (!projectAgentWorkspaceMode || !state.selectedProjectKey) return null;
    const entry = state.projects.find((item) => item.key === state.selectedProjectKey);
    return entry?.location.kind === 'remote' ? entry.location : null;
  });
  const [view, setView] = useState<AiSessionView | null>(null);
  const [hibernatedSessionId, setHibernatedSessionId] = useState<string | null>(null);
  const resumeAfterHibernateSessionIdRef = useRef<string | null>(null);
  const activeProjectRemoteTarget = projectAgentWorkspaceMode
    && view?.snapshot.value.header.target?.kind === 'remote'
    ? view.snapshot.value.header.target
    : null;
  const isActiveProjectRemote = Boolean(
    activeProjectRemoteTarget || (projectAgentWorkspaceMode && !view && workbenchSelectedRemoteProject),
  );
  const activeProjectRemoteProfileId = activeProjectRemoteTarget?.profileId
    ?? (projectAgentWorkspaceMode && !view ? workbenchSelectedRemoteProject?.profileId : undefined)
    ?? (isDirectRemoteSessionView(view) ? view?.snapshot.value.header.target?.profileId : undefined);
  const [localSandboxOptOutByTerminal, setLocalSandboxOptOutByTerminal] = useState<Readonly<Record<string, boolean>>>({});
  const localSandboxKey = projectAgentWorkspaceMode ? WORKBENCH_AI_TARGET_ID : (activeTerminal?.sessionId ?? '');
  const localSandboxOptOut = Boolean(localSandboxKey && localSandboxOptOutByTerminal[localSandboxKey]);
  const terminalExecution = useTerminalAgentExecution(
    scope === 'terminal' ? activeTerminal : undefined,
    {
      localSandboxOptOut,
      localWorkspace: projectAgentWorkspaceMode && !isActiveProjectRemote,
      remoteProfileId: activeProjectRemoteProfileId,
    },
  );
  const {
    localSandboxPreview, canToggleLocalSandbox: executionCanToggleLocalSandbox,
    localSandboxKind: newLocalSandboxKind, localSandbox: newLocalSandbox,
    localSandboxSupportsVisiblePty,
    profileSandbox: sandboxConfigured, profileSandboxResolved, sandboxChecking, sandboxEnabled: agentSandboxEnabled,
  } = terminalExecution;
  const retainedTerminalConversationId = scope === 'terminal' && !terminalAgentWorkspaceMode ? terminalExecution.conversationId : undefined;
  const browserProviders = useAiSettingsStore((state) => state.providers);
  const routeSnapshot = useLlmRoutesStore((state) => state.snapshot);
  const routeModels = useLlmRoutesStore((state) => state.modelsByRoute);
  const hydrateRoutes = useLlmRoutesStore((state) => state.hydrate);
  useEffect(()=>{if(isTauriRuntime()&&!routeSnapshot)void hydrateRoutes();},[routeSnapshot,hydrateRoutes]);
  const providers = useMemo(()=>routeSnapshot ? routeProviderConfigs(routeSnapshot,routeModels) : isTauriRuntime() ? [] : browserProviders,[routeSnapshot,routeModels,browserProviders]);
  const defaultProviderId = useAiSettingsStore((state) => state.defaultProviderId);
  const agentBusyPreference = useAiSettingsStore((state) => state.agentBusyPreference);
  const defaultAgentPermission = useAiSettingsStore((state) => state.agentPermissionMode);
  const workbenchStoredPermission = useWorkbenchWorkspaceStore((state) => (
    scope === 'workbench' ? state.permissionMode : null
  ));
  const terminalAgentPermission = useAgentPermissionStore((state) =>
    state.preferences[activeTerminalId ?? '']?.mode);
  const preferredAgentPermission = scope === 'workbench'
    ? (workbenchStoredPermission ?? defaultAgentPermission)
    : activeTerminal?.status === 'connected'
      ? (terminalAgentPermission ?? defaultAgentPermission)
      : 'autoApproveReadOnly';
  const provider = useMemo(() => {
    if (routeSnapshot) {
      if (!routeSnapshot.defaultSelection) return undefined;
      try {
        return sessionProviderConfig(routeSnapshot.defaultSelection, providers);
      } catch {
        return undefined;
      }
    }
    return providers.find((item) => item.id === defaultProviderId) ?? providers[0];
  }, [defaultProviderId, providers, routeSnapshot]);
  const activePermissionBinding = useAgentPermissionStore((state) => state.bindings[activeTerminalId ?? '']);
  const historyScopeKey = activeTerminal ? terminalLoginScopeKey(activeTerminal) : null;
  // Session recovery depends on the terminal's durable target identity, not on
  // prompt/integration metadata. Those fields can change rapidly while menus
  // and dialogs resize or refocus the terminal surface.
  const restoreTerminalKey = activeTerminal
    ? JSON.stringify([
        activeTerminal.sessionId,
        activeTerminal.replacesSessionId ?? null,
        activeTerminal.profileId ?? null,
        activeTerminal.host,
        activeTerminal.port,
        activeTerminal.username,
      ])
    : '';
  const [historicalSources, setHistoricalSources] = useState<readonly AiSessionView[]>([]);
  const [historicalContinuationBusy, setHistoricalContinuationBusy] = useState(false);
  const [historicalContinuationError, setHistoricalContinuationError] = useState<string | null>(null);
  const historicalContinuationPendingRef = useRef(false);
  const historicalContinuationAbortRef = useRef<AbortController | null>(null);
  const terminalReconnectAttempt = useRef<string | null>(null);
  const terminalReconnectPending = useRef(false);
  const terminalReconnectBusyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [terminalReconnectBusy, setTerminalReconnectBusy] = useState(false);
  const [terminalReconnectBusyVisible, setTerminalReconnectBusyVisible] = useState(false);
  const clearTerminalReconnectBusyTimer = useCallback((): void => {
    if (terminalReconnectBusyTimerRef.current !== null) {
      clearTimeout(terminalReconnectBusyTimerRef.current);
      terminalReconnectBusyTimerRef.current = null;
    }
  }, []);
  useEffect(() => clearTerminalReconnectBusyTimer, [clearTerminalReconnectBusyTimer]);
  const [directContinuationScope, setDirectContinuationScope] = useState<string | null>(null);
  const [openedSessionId, setOpenedSessionId] = useState<string | null>(initialAgentWorkspaceSessionId);
  const [optimistic, setOptimistic] = useState<readonly AiOptimisticSubmission[]>([]);
  const [announcement, setAnnouncement] = useState<AiAnnouncement | null>(null);
  const [composer, setComposer] = useState(() => createAiComposerState({
    ...(initialAgentWorkspaceSessionId ? submissionMemory.sessionStates.get(initialAgentWorkspaceSessionId) : undefined),
    sessionId: initialAgentWorkspaceSessionId,
    draft: useAiDraftStore.getState().drafts[initialAgentWorkspaceSessionId
      ? sessionRouteKey('agent', initialAgentWorkspaceSessionId)
      : terminalAgentWorkspaceMode
        ? 'new:agent:agent-workspace'
        : projectAgentWorkspaceMode
          ? 'new:agent:agent-workspace-project'
          : `new:agent:${scope}:${activeTerminal?.sessionId ?? 'workspace'}`] ?? '',
    preferredBusyMode: useAiSettingsStore.getState().agentBusyPreference,
  }));
  const [navigation, setNavigation] = useState(() => createAiWorkspaceNavigationState());
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;
  const workspaceVisits = useRef(new Map<string, {
    summary: AiSessionSummary | null;
    navigation: AiWorkspaceNavigationState;
    eligible: boolean;
    sessions: readonly AiSessionSummary[];
    context: AiSubmissionContext;
  }>());
  const pendingCrossTerminalOpenRef = useRef<{
    readonly workspaceKey: string;
    readonly summary: AiSessionSummary;
  } | null>(null);
  const refreshRestoredHistory = useRef(false);
  const scrollAnchorsRef = useRef<Record<string, AiScrollAnchor | undefined>>({});
  const [sessions, setSessions] = useState<readonly AiSessionSummary[]>([]);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  useEffect(() => {
    const entries: { readonly id: string; readonly title?: string | null }[] = sessions.map((item) => ({
      id: item.id,
      title: item.title,
    }));
    if (view?.summary.id) {
      entries.push({ id: view.summary.id, title: view.summary.title });
    }
    syncManagedSandboxTerminalTitles(entries);
  }, [sessions, view?.summary.id, view?.summary.title]);
  const [sessionsLoading, setSessionsLoading] = useState(agentWorkspaceMode);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [archivingSessionId, setArchivingSessionId] = useState<string | null>(null);
  const archivePendingRef = useRef(false);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);
  const deletePendingRef = useRef(false);
  const [approvalDecision, setApprovalDecision] = useState<'approve' | 'reject' | null>(null);
  const [approvalGuard] = useState(() => new ApprovalDecisionGuard());
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [approvalArgumentsPreview, setApprovalArgumentsPreview] = useState<Readonly<{
    key: string;
    status: 'loading' | 'ready' | 'error';
    arguments: unknown | null;
  }> | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [queueMutation, setQueueMutation] = useState<AiQueueMutationState | null>(null);
  const queueOperationRef = useRef<{
    input: AiInboxMutationInput;
    pending: boolean;
    onCommitted?: () => Promise<boolean> | boolean | void;
    onCommittedAway?: () => void;
  } | null>(null);
  const editQueuePendingRef = useRef(false);
  const renamePendingRef = useRef(false);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const composerRef = useRef(composer);
  const viewRef = useRef(view);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [retryingModelSession, setRetryingModelSession] = useState<string | null>(null);
  const [wakingRetrySession, setWakingRetrySession] = useState<string | null>(null);
  const [compactingSessions, setCompactingSessions] = useState<ReadonlySet<string>>(() => new Set());
  const modelRetryPending = useRef(false);
  const wakeRetryPending = useRef(false);
  const compactPendingSessions = useRef<Set<string>>(new Set());
  const [rewindState, setRewindState] = useState<{
    readonly open: boolean;
    readonly sessionId: string | null;
    readonly targetMessageId: string | null;
    readonly loading: boolean;
    readonly submitting: boolean;
    readonly error: string | null;
    readonly preview: import('@/types/agent-session').AgentSessionRewindPreview | null;
  }>({
    open: false,
    sessionId: null,
    targetMessageId: null,
    loading: false,
    submitting: false,
    error: null,
    preview: null,
  });
  const rewindRequestNonceRef = useRef(0);
  const settingsPending = useRef(false);
  const defaultProviderConfig = useCallback((): AiProviderConfig => {
    const routes = useLlmRoutesStore.getState();
    const available = routes.snapshot
      ? routeProviderConfigs(routes.snapshot, routes.modelsByRoute)
      : isTauriRuntime() ? [] : useAiSettingsStore.getState().providers;
    if (routes.snapshot?.defaultSelection) return sessionProviderConfig(routes.snapshot.defaultSelection, available);
    if (isTauriRuntime()) throw new Error('INVALID_MODEL_SELECTION: no default route');
    return useAiSettingsStore.getState().getProviderConfig();
  }, []);
  const currentProviderConfig = useCallback((): AiProviderConfig => {
    const selection = viewRef.current?.snapshot.value.header.modelSelection;
    if (selection) {
      const routes = useLlmRoutesStore.getState();
      const available = routes.snapshot
        ? routeProviderConfigs(routes.snapshot, routes.modelsByRoute)
        : isTauriRuntime() ? [] : useAiSettingsStore.getState().providers;
      return sessionProviderConfig(selection, available);
    }
    return defaultProviderConfig();
  }, [defaultProviderConfig]);
  const lastSentTerminalContextRef = useRef(
    new Map<string, { readonly version: number; readonly maxLines: number; readonly maxBytes: number }>(),
  );
  const captureTerminalContext = (
    model: AiProviderConfig,
    agentSessionId: string | null,
  ): AgentTerminalContextSnapshot | undefined => {
    if (scope !== 'terminal' || activeTerminal?.status !== 'connected') return undefined;
    const boundView = agentSessionId && viewRef.current?.summary.id === agentSessionId
      ? viewRef.current : null;
    if (agentSessionId && !matchesActiveTerminalTarget(boundView, activeTerminal)) return undefined;
    const maxLines = useAiSettingsStore.getState().contextLines;
    const snapshot = getRecentTerminalOutputSnapshot(
      activeTerminal.sessionId,
      maxLines,
    );
    // Spend at most roughly a quarter of the model's input budget on terminal
    // text, leaving room for the task, tools, and existing conversation.
    const modelInputTokens = model.modelDefinition
      ? model.modelDefinition.contextWindow
        - requestOutputTokenBudget(model.modelDefinition)
      : 8_192;
    const maxBytes = Math.min(
      MAX_AGENT_TERMINAL_SNAPSHOT_BYTES,
      Math.max(1_024, Math.floor(modelInputTokens)),
    );
    const content = truncateAiContext(snapshot.content, maxBytes);
    if (!content.trim()) return undefined;
    const previous = [...(boundView?.snapshot.value.surface.messages ?? [])]
      .reverse()
      .find((message) => message.role === 'user'
        && message.source.producerId === 'shellspan.terminal-output.v1'
        && message.source.metadata?.sessionId === activeTerminal.sessionId);
    if (previous?.role === 'user'
      && previous.source.metadata?.version === snapshot.version
      && previous.source.metadata?.maxLines === maxLines
      && previous.source.metadata?.maxBytes === maxBytes) return undefined;
    const dedupeKey = boundView ? `${boundView.summary.id}\u0000${activeTerminal.sessionId}` : null;
    const previousLive = dedupeKey ? lastSentTerminalContextRef.current.get(dedupeKey) : undefined;
    if (previousLive
      && previousLive.version === snapshot.version
      && previousLive.maxLines === maxLines
      && previousLive.maxBytes === maxBytes) return undefined;
    const captured = { sessionId: activeTerminal.sessionId, version: snapshot.version, maxLines, maxBytes, content };
    if (dedupeKey) {
      lastSentTerminalContextRef.current.set(dedupeKey, {
        version: snapshot.version,
        maxLines,
        maxBytes,
      });
    }
    return captured;
  };
  const changeSettings = async (change: (sessionId: string) => Promise<void>): Promise<void> => {
    const sessionId = viewRef.current?.summary.id;
    if (!sessionId || settingsPending.current) return;
    settingsPending.current = true;
    setSettingsBusy(true);
    const context = submissionContextRef.current;
    try {
      await change(sessionId);
    } catch (error) {
      if (mountedRef.current && submissionContextRef.current === context) {
        dispatch({ type: 'error.reported', error: normalizeAiSessionError(error) });
      }
    } finally {
      settingsPending.current = false;
      if (mountedRef.current) setSettingsBusy(false);
    }
  };

  const optimisticRef = useRef(optimistic);
  const mountedRef = useRef(true);
  const timeoutRef = useRef(new Map<string, number>());
  const effectExecutorRef = useRef<(effect: AiComposerEffect, context?: { key: string }) => void>(() => undefined);
  const sessionListRequestRef = useRef(0);

  const workspaceScopeKey = terminalAgentWorkspaceMode
    ? 'agent:agent-workspace'
    : projectAgentWorkspaceMode
      ? 'agent:agent-workspace-project'
      : scope === 'workbench'
        ? 'ask:workbench'
        : `agent:terminal:${activeTerminal?.sessionId ?? 'disconnected'}`;
  const appliedWorkspaceRef = useRef(workspaceScopeKey);
  const workspaceChanging = appliedWorkspaceRef.current !== workspaceScopeKey;
  const retainedOptimistic = useMemo(() => workspaceChanging ? optimistic
    : withRetainedFailedSubmissions(optimistic, {
      sessionId: composer.sessionId, failedDrafts: composer.failedDrafts,
    }, workspaceScopeKey), [composer.failedDrafts, composer.sessionId, optimistic, workspaceChanging, workspaceScopeKey]);
  const submissionContextRef = useRef({ key: workspaceScopeKey });
  const appliedSubmissionContext = useRef(submissionContextRef.current);
  if (appliedWorkspaceRef.current === workspaceScopeKey) {
    appliedSubmissionContext.current = submissionContextRef.current;
  }
  // These handles point to application-owned state and survive panel unmounts.
  const { submissionQueues, sessionSubmissionQueues, submissionLedger, sessionSubmissionStates, submissionInputs, creationInputs } = useMemo(() => ({
    submissionQueues: { current: submissionMemory.queues },
    sessionSubmissionQueues: { current: submissionMemory.sessionQueues },
    submissionLedger: { current: submissionMemory.ledger },
    sessionSubmissionStates: { current: submissionMemory.sessionStates },
    submissionInputs: { current: submissionMemory.inputs },
    creationInputs: { current: submissionMemory.creations },
  }), [submissionMemory]);
  if (submissionContextRef.current.key !== workspaceScopeKey) {
    submissionContextRef.current = { key: workspaceScopeKey };
  }
  // Initial history is only a convenience. It must never claim a workspace after
  // the user has begun a draft, chosen a project, or explicitly navigated.
  const automaticRestore = useRef({ key: workspaceScopeKey, eligible: true });
  const appliedRestore = useRef(automaticRestore.current);
  const [completedRestore, setCompletedRestore] = useState<object | null>(null);
  const [openFailedSessionId, setOpenFailedSessionId] = useState<string | null>(null);
  const retrySyncPendingRef = useRef(false);
  if (automaticRestore.current.key !== workspaceScopeKey) {
    automaticRestore.current = { key: workspaceScopeKey, eligible: true };
  }
  const claimWorkspace = useCallback(() => { automaticRestore.current.eligible = false; }, []);
  const terminalOccupancy = useSyncExternalStore(agentTerminalLeaseState.subscribe, () => agentTerminalLeaseState.get(activeTerminalId));
  // A tab selects its terminal before the corresponding Agent identity is restored.
  // Do not compare the new terminal's owner with the previous (or empty) composer.
  const waitingForTerminalRestore = !view && completedRestore !== automaticRestore.current
    && Boolean(retainedTerminalConversationId || (terminalOccupancy && automaticRestore.current.eligible));
  const openingExplicitSession = Boolean(openedSessionId && !view && openFailedSessionId !== openedSessionId);
  const terminalSessionRestoring = scope === 'terminal' && (workspaceChanging
    || openingExplicitSession
    || waitingForTerminalRestore);
  const currentAgentTarget = view?.snapshot.value.header.target;
  const sameSandboxTarget = scope === 'workbench'
    ? (currentAgentTarget?.targetId === WORKBENCH_AI_TARGET_ID
        && Boolean(currentAgentTarget.localRoot || currentAgentTarget.cwd))
      || (projectAgentWorkspaceMode
        && currentAgentTarget?.kind === 'remote'
        && Boolean(currentAgentTarget.profileId))
    : (matchesActiveTerminalTarget(view, activeTerminal) || isDirectRemoteSessionView(view));
  const sandboxRequired = sameSandboxTarget && currentAgentTarget?.remoteSandboxRequired === true;
  const currentLocalSandboxKind = sameSandboxTarget
    ? currentAgentTarget?.localSandboxRequired
    : undefined;
  const localSandbox = localSandboxPreview
    || Boolean(currentLocalSandboxKind)
    || (!view && newLocalSandbox);
  const effectiveLocalSandboxKind = currentLocalSandboxKind ?? (!view ? newLocalSandboxKind : undefined);
  const sandboxVisiblePty = localSandbox
    && !localSandboxPreview
    && effectiveLocalSandboxKind === 'macNono'
    && localSandboxSupportsVisiblePty;
  const localSandboxDirectOnly = localSandbox && !sandboxVisiblePty;
  const sandboxDirectOnly = localSandboxDirectOnly ? 'local' : sandboxConfigured || sandboxRequired ? 'remote' : undefined;
  const sandboxSessionChanged = sameSandboxTarget && profileSandboxResolved && currentAgentTarget?.remoteSandboxRequired !== undefined
    && currentAgentTarget.remoteSandboxRequired !== sandboxConfigured;
  const sandboxNeedsDirect = (sandboxConfigured || localSandboxDirectOnly) && sameSandboxTarget
    && view?.snapshot.value.header.executionSurface === 'boundTerminal';
  const sandboxUnavailable: { readonly reason: string; readonly action: AiAvailabilityAction } | null =
    localSandbox && !agentSandboxEnabled
      ? { reason: t('ai.error.sandboxDisabled'), action: 'openSettings' }
    : sandboxSessionChanged
      ? { reason: t('ai.error.sandboxSessionPolicyChanged'), action: 'none' }
    : sandboxNeedsDirect
      ? { reason: t(localSandbox ? 'ai.error.localSandboxDirectRequired' : 'ai.error.sandboxDirectRequired'), action: 'none' }
    : null;
  const sandboxUnavailableReason = sandboxUnavailable?.reason ?? null;
  const canStartAgent = !terminalSessionRestoring && (scope === 'workbench'
    || activeTerminal?.status === 'connected'
    || isDirectRemoteSessionView(view));
  const realTerminalState: RealTerminalPresentationState = activeTerminal?.status === 'connected' && activeTerminal.integrationState === 'ready'
    ? activeTerminal.promptReady ? 'ready' : 'busy'
    : activeTerminal?.status === 'connected' && activeTerminal.integrationState === 'initializing'
      ? 'initializing'
      : terminalConnectionPresentationState(activeTerminal?.status);
  const glibcMismatch = activeTerminal?.status === 'connected' ? terminalExecution.glibcMismatch : null;
  const windowsPowerShell7Fallback = activeTerminal?.status === 'connected'
    ? terminalExecution.windowsPowerShell7Fallback
    : null;
  const terminalCreationSurface = terminalExecution.creationSurface;
  const needsDirectFallback = (glibcMismatch !== null || windowsPowerShell7Fallback !== null)
    && view?.snapshot.value.header.executionSurface === 'boundTerminal'
    && view.snapshot.value.header.target?.sessionId === activeTerminal?.sessionId
    && !view.snapshot.value.header.subagent;
  const canSubmitAgent = canStartAgent && !sandboxChecking && !sandboxUnavailableReason && !needsDirectFallback
    && view?.storageFaultAtSeq === undefined;
  const terminalUnavailableReason = scope === 'terminal' && !canStartAgent && !agentWorkspaceMode
    && activeTerminal?.status !== 'connecting'
    && !activeTerminal?.reconnecting
    ? t(activeTerminal ? 'agent.availability.terminalDisconnected' : 'agent.availability.needsTerminal')
    : null;
  const hasProvider = Boolean(
    view?.snapshot.value.header.modelSelection?.modelId.trim()
    || view?.snapshot.value.header.subagent?.provider?.modelId.trim()
    || provider?.model.trim(),
  );

  const updateOptimistic = useCallback((updater: (
    current: readonly AiOptimisticSubmission[],
  ) => readonly AiOptimisticSubmission[]) => {
    setOptimistic((current) => {
      const next = updater(current);
      optimisticRef.current = next;
      return next;
    });
  }, []);

  const dispatch = useCallback((event: AiComposerEvent): void => {
    let previous = composerRef.current;
    if (event.type === 'runtime.synchronized' && event.sessionId && event.sessionId !== previous.sessionId
      && previous.pendingSubmissions.length === 0) {
      const saved = sessionSubmissionStates.current.get(event.sessionId);
      if (saved && (saved.pendingSubmissions.length || saved.failedDrafts.length)) {
        previous = { ...saved, draft: previous.draft, preferredBusyMode: previous.preferredBusyMode };
        updateOptimistic(() => saved.pendingSubmissions.map(item => ({ ...item,
          scopeKey: submissionContextRef.current.key, expectedNextSeq: null,
          delivery: item.state === 'confirming' ? 'confirming' : 'pending' })));
      }
    }
    const transition = reduceAiComposer(previous, event);
    if (transition.state === composerRef.current && transition.effects.length === 0) {
      return;
    }
    composerRef.current = transition.state;
    submissionMemory.remember(submissionContextRef.current, transition.state);
    setComposer(transition.state);
    for (const effect of transition.effects) effectExecutorRef.current(effect);
  }, [submissionMemory, updateOptimistic]);

  const setDraft = useCallback((value: string): void => {
    claimWorkspace();
    dispatch({ type: 'draft.changed', value });
  }, [claimWorkspace, dispatch]);

  const navigationDraftKey = useCallback((sessionId: string | null): string => (
    sessionId
      ? sessionRouteKey('agent', sessionId)
      : terminalAgentWorkspaceMode
        ? 'new:agent:agent-workspace'
        : projectAgentWorkspaceMode
          ? 'new:agent:agent-workspace-project'
          : `new:agent:${scope}:${activeTerminal?.sessionId ?? 'workspace'}`
  ), [activeTerminal?.sessionId, projectAgentWorkspaceMode, scope, terminalAgentWorkspaceMode]);
  // Keep the editor's owner until its draft is saved, even after the active
  // terminal has changed in the store.
  const draftOwnerRef = useRef(navigationDraftKey(initialAgentWorkspaceSessionId));

  const saveCurrentDraft = useCallback((): void => {
    useAiDraftStore.getState().saveDraft(draftOwnerRef.current, composerRef.current.draft);
  }, []);

  const restoreDraft = useCallback((sessionId: string | null): void => {
    const key = navigationDraftKey(sessionId);
    draftOwnerRef.current = key;
    dispatch({
      type: 'draft.changed',
      value: useAiDraftStore.getState().drafts[key] ?? '',
    });
  }, [dispatch, navigationDraftKey]);

  const adoptDraft = useCallback((sessionId: string): void => {
    const key = navigationDraftKey(sessionId);
    if (draftOwnerRef.current === key) return;
    // The new-conversation draft now belongs to the created session. Do not
    // resurrect its submitted text the next time a blank conversation opens.
    useAiDraftStore.getState().saveDraft(draftOwnerRef.current, '');
    draftOwnerRef.current = key;
  }, [navigationDraftKey]);

  const resetComposer = useCallback((summary?: AiSessionSummary, restoreWorkspace = false, restoredSessionId?: string, skipSaveDraft = false): void => {
    approvalGuard.reset();
    setApprovalDecision(null);
    setApprovalError(null);
    if (!skipSaveDraft) saveCurrentDraft();
    const recalled = restoreWorkspace ? submissionMemory.reopen(workspaceScopeKey) : undefined;
    submissionContextRef.current = recalled?.context ?? { key: workspaceScopeKey };
    for (const timeout of timeoutRef.current.values()) window.clearTimeout(timeout);
    timeoutRef.current.clear();
    updateOptimistic(() => []);
    const sessionId = summary?.id ?? restoredSessionId ?? recalled?.state.sessionId ?? null;
    const saved = sessionId ? sessionSubmissionStates.current.get(sessionId) : undefined;
    const key = navigationDraftKey(sessionId);
    draftOwnerRef.current = key;
    const next = createAiComposerState({
      ...saved,
      ...recalled?.state,
      sessionId,
      runtimeStatus: summary?.status ?? saved?.runtimeStatus ?? 'idle',
      terminal: summary !== undefined && (
        summary.subagent?.continuable === false
        || ['completed', 'cancelled', 'failed'].includes(summary.status)
      ),
      waitingApproval: summary?.status === 'waiting',
      draft: useAiDraftStore.getState().drafts[key] ?? '',
      preferredBusyMode: summary?.subagent ? 'queue' : useAiSettingsStore.getState().agentBusyPreference,
    });
    composerRef.current = next;
    submissionMemory.remember(submissionContextRef.current, next);
    updateOptimistic(() => next.pendingSubmissions.map(item => ({ ...item, scopeKey: workspaceScopeKey,
      expectedNextSeq: null, delivery: item.state === 'confirming' ? 'confirming' : 'pending' })));
    setComposer(next);
    setAnnouncement(null);
  }, [approvalGuard, navigationDraftKey, saveCurrentDraft, submissionMemory, updateOptimistic, workspaceScopeKey]);

  const isSubagentSession = Boolean(view?.snapshot.value.header.subagent);
  useEffect(() => {
    const targetBusyMode = isSubagentSession ? 'queue' : agentBusyPreference;
    if (composerRef.current.preferredBusyMode !== targetBusyMode) {
      dispatch({ type: 'preference.changed', value: targetBusyMode });
    }
  }, [agentBusyPreference, dispatch, isSubagentSession]);

  const coldSkillSession = useRef<Promise<AiSessionView> | null>(null);
  const terminalDirectory = useRef<{
    epoch: { key: string };
    promise: Promise<string | null>;
  } | null>(null);
  const predecessorTerminalKey = scope === 'terminal' && activeTerminal
    && (activeTerminal.replacesSessionId || activeTerminal.replacedSessionIds?.length)
    ? JSON.stringify([
        activeTerminal.sessionId,
        activeTerminal.replacesSessionId ?? null,
        activeTerminal.replacedSessionIds ?? [],
      ])
    : '';
  const predecessorTerminalIds = useMemo<readonly string[]>(() => {
    if (!predecessorTerminalKey) return [];
    const [currentId, replacesId, replacedIds] = JSON.parse(predecessorTerminalKey) as [
      string,
      string | null,
      readonly string[],
    ];
    return [
      ...new Set([
        ...(replacesId ? [replacesId] : []),
        ...[...replacedIds].reverse(),
      ]),
    ].filter((id) => id !== currentId);
  }, [predecessorTerminalKey]);
  const activeDraftSessionId = openedSessionId ?? view?.summary.id ?? null;
  const imageDraftFallbackOwners = useMemo<readonly string[]>(() => (
    activeDraftSessionId === null
      ? predecessorTerminalIds.map((id) => `new:agent:terminal:${id}`)
      : []
  ), [activeDraftSessionId, predecessorTerminalIds]);
  const imageDraft = useImageDraft(
    navigationDraftKey(activeDraftSessionId),
    workspaceChanging ? '' : composer.draft,
    value => { claimWorkspace(); dispatch({ type: 'draft.changed', value }); },
    id => submissionInputs.current.has(id),
    imageDraftFallbackOwners,
  );
  const [skillNavigation, setSkillNavigation] = useState(0);
  const [skillRoot, setSkillRoot] = useState<string | null>(null);
  useEffect(() => {
    coldSkillSession.current = null;
    terminalDirectory.current = null;
    setSkillRoot(null);
  }, [
    workspaceScopeKey,
    openedSessionId,
    projectAgentWorkspaceMode ? workbenchSelectedProjectKey : null,
    agentWorkspaceMode ? activeTerminal?.sessionId : null,
  ]);

  const createInput = useCallback((
    content: string,
    workspaceRoot?: string,
  ): Extract<AiCreateSessionInput, { kind: 'agent' }> => {
    const intent = initialSessionIntent(content, t('ai.workspace.images.noTextGoal'));
    if (scope === 'workbench') {
      if (projectAgentWorkspaceMode) {
        const wsState = useWorkbenchWorkspaceStore.getState();
        const selectedEntry = wsState.selectedProjectKey
          ? wsState.projects.find((entry) => entry.key === wsState.selectedProjectKey)
          : undefined;
        if (selectedEntry?.location.kind === 'remote') {
          const loc = selectedEntry.location;
          const profile = useProfileStore.getState().getProfile(loc.profileId);
          if (!profile) {
            throw new Error(t('agentWorkspace.remoteProject.profileMissing'));
          }
          if (
            profile.host !== loc.host
            || profile.port !== loc.port
            || profile.username !== loc.username
          ) {
            throw new Error(t('agentWorkspace.remoteProject.profileChanged'));
          }
          const sessionId = `agent-workspace-project-${generateCompactUuid()}`;
          const targetId = `project-remote-${profile.id}`;
          const targetSessionId = `direct-${profile.id}`;
          return {
            kind: 'agent',
            request: {
              sessionId,
              taskId: `task-${generateCompactUuid()}`,
              goal: intent.goal,
              target: {
                kind: 'remote',
                targetId,
                sessionId: targetSessionId,
                label: `${resolveProjectDisplayName(wsState.projects, remoteProjectKey(loc.profileId, loc.path))} · ${projectHostLabel(loc)}`,
                profileId: profile.id,
                host: profile.host,
                port: profile.port,
                username: profile.username,
                rootPath: workspaceRoot ?? loc.path,
              },
              permissionMode: permissionMode(
                wsState.permissionMode ?? useAiSettingsStore.getState().agentPermissionMode,
              ),
              executionSurface: 'direct',
              successCriteria: intent.successCriteria,
            },
          };
        }
        if (wsState.selectedProjectKey?.startsWith('remote:')) {
          throw new Error(t('agentWorkspace.remoteProject.profileMissing'));
        }
        const mountedRoot = workspaceRoot ?? workbenchSelectedRoot ?? undefined;
        const sessionId = `agent-workspace-project-${generateCompactUuid()}`;
        return {
          kind: 'agent',
          request: {
            sessionId,
            taskId: `task-${generateCompactUuid()}`,
            goal: intent.goal,
            target: {
              kind: 'local',
              targetId: WORKBENCH_AI_TARGET_ID,
              sessionId: WORKBENCH_AI_TARGET_ID,
              label: mountedRoot
                ? resolveProjectDisplayName(wsState.projects, mountedRoot)
                : (wsState.generalGroupName ?? t('agentWorkspace.sidebar.general')),
              ...(mountedRoot ? { cwd: mountedRoot, localRoot: mountedRoot } : {}),
              ...(newLocalSandboxKind && { localSandboxRequired: newLocalSandboxKind }),
            },
            permissionMode: permissionMode(
              wsState.permissionMode ?? useAiSettingsStore.getState().agentPermissionMode,
            ),
            executionSurface: 'direct',
            successCriteria: intent.successCriteria,
            ...(localSandboxOptOut && executionCanToggleLocalSandbox ? { bypassLocalSandbox: true } : {}),
          },
        };
      }
      const sessionId = `ask-workbench-${generateCompactUuid()}`;
      return {
        kind: 'agent',
        request: {
          sessionId,
          taskId: `conversation-${generateCompactUuid()}`,
          goal: intent.goal,
          target: {
            kind: 'local',
            targetId: WORKBENCH_AI_TARGET_ID,
            sessionId: WORKBENCH_AI_TARGET_ID,
            label: t('ai.workbench.title'),
          },
          permissionMode: 'requestApproval',
          executionSurface: 'direct',
          capabilityScope: {
            toolNames: ['ask_user_question'],
            effects: ['none'],
            targetIds: [WORKBENCH_AI_TARGET_ID],
          },
        },
      };
    }
    if (scope !== 'terminal' || !activeTerminal || activeTerminal.status !== 'connected') {
      throw new Error(t('ai.workspace.error.connectedTerminalRequired'));
    }
    const sessionId = `${agentWorkspaceMode ? 'agent-workspace-agent' : 'agent'}-${generateCompactUuid()}`;
    return {
      kind: 'agent',
      request: {
        sessionId,
        taskId: `task-${generateCompactUuid()}`,
        goal: intent.goal,
        target: {
          ...runtimeTarget(activeTerminal, localSandboxPreview ? undefined : workspaceRoot),
          ...(newLocalSandboxKind && { localSandboxRequired: newLocalSandboxKind }),
        },
        permissionMode: permissionMode(
          useAgentPermissionStore.getState().getMode(activeTerminal.sessionId),
        ),
        executionSurface: terminalCreationSurface,
        successCriteria: intent.successCriteria,
        ...(localSandboxOptOut && executionCanToggleLocalSandbox ? { bypassLocalSandbox: true } : {}),
      },
    };
  }, [activeTerminal, executionCanToggleLocalSandbox, agentWorkspaceMode, localSandboxOptOut, localSandboxPreview, newLocalSandboxKind, projectAgentWorkspaceMode, scope, t, terminalCreationSurface, workbenchSelectedRoot]);

  const projectKey = `${workspaceScopeKey}:${openedSessionId ?? 'new'}:${projectAgentWorkspaceMode && !openedSessionId ? (workbenchSelectedProjectKey ?? '') : ''}:${skillNavigation}:${agentWorkspaceMode ? activeTerminal?.sessionId ?? '' : ''}`;
  const projectEpoch = useRef({ key: projectKey });
  if (projectEpoch.current.key !== projectKey) projectEpoch.current = { key: projectKey };
  const resolveProjectRoot = useCallback(async (root?: string): Promise<string | null> => {
    const epoch = projectEpoch.current;
    let selectedRoot = normalizedWorkspaceRoot(root);
    if (!selectedRoot && scope === 'workbench') {
      selectedRoot = normalizedWorkspaceRoot(
        workbenchSelectedRemoteProject?.path ?? workbenchSelectedRoot ?? undefined,
      );
    } else if (!selectedRoot && scope === 'terminal' && activeTerminal?.status === 'connected') {
      if (terminalDirectory.current?.epoch !== epoch) {
        terminalDirectory.current = {
          epoch,
          promise: resolveTerminalDirectory(activeTerminal),
        };
      }
      selectedRoot = normalizedWorkspaceRoot(await terminalDirectory.current.promise ?? undefined);
    }
    if (projectEpoch.current !== epoch) throw new Error('Cancelled');
    return selectedRoot;
  }, [activeTerminal, resolveTerminalDirectory, scope, workbenchSelectedRemoteProject?.path, workbenchSelectedRoot]);
  const createInputWithFrozenTargetRoot = useCallback(async (
    content: string,
  ): Promise<Extract<AiCreateSessionInput, { kind: 'agent' }>> => {
    const input = createInput(documentMessageSummary(content));
    const target = input.request.target;
    if (!target || (target.kind !== 'local' && target.kind !== 'remote')) return input;
    if (target.kind === 'local' && newLocalSandbox) {
      // Preview builds use a fixed managed root and must not override it.
      if (localSandboxPreview) return input;
      // Pass the terminal's current working directory so the backend can
      // automatically import a real project into the managed sandbox copy
      // (non-project dirs like $HOME or / fall back to an empty workspace).
      const root = await resolveProjectRoot();
      if (!root) return input;
      return {
        ...input,
        request: {
          ...input.request,
          target: { ...target, cwd: root },
        },
      };
    }
    if (input.request.permissionMode !== 'operator'
      || (target.kind === 'remote' && (!target.profileId || target.rootPath))) return input;
    const root = await resolveProjectRoot();
    if (!root) {
      // The directory enables structured file tools; full-access shell execution
      // does not require a workspace sandbox or a successful directory probe.
      return input;
    }
    return {
      ...input,
      request: {
        ...input.request,
        target: target.kind === 'local'
          ? { ...target, cwd: root }
          : { ...target, rootPath: root },
      },
    };
  }, [createInput, localSandboxPreview, newLocalSandbox, resolveProjectRoot]);
  const ensureProjectSession = useCallback(async (root?: string): Promise<string> => {
    if (terminalAgentWorkspaceMode && viewRef.current && !matchesActiveTerminalTarget(viewRef.current, activeTerminal)) {
      throw new Error(t('agentWorkspace.continueFirst'));
    }
    const epoch = projectEpoch.current;
    let sessionId = viewRef.current?.summary.id ?? openedSessionId;
    if (sessionId && root !== undefined) {
      const selectedRoot = normalizedWorkspaceRoot(root.trim());
      if (!selectedRoot) throw new Error(`InvalidRequest: ${t('ai.workspace.skills.absoluteRoot')}`);
      if (!adapter.bindProjectRoot) throw new Error('Unavailable');
      await adapter.bindProjectRoot(sessionId, selectedRoot);
      if (projectEpoch.current !== epoch) throw new Error('Cancelled');
      setSkillRoot(selectedRoot);
    }
    if (!sessionId) {
      if (!coldSkillSession.current) {
        const explicitRoot = root?.trim();
        const selectedRoot = explicitRoot
          ? normalizedWorkspaceRoot(explicitRoot)
          : await resolveProjectRoot();
        if (!selectedRoot) throw new Error(`RootRequired: ${t('ai.workspace.skills.absoluteRoot')}`);
        if (projectEpoch.current !== epoch) throw new Error('Cancelled');
        const concurrentSession = coldSkillSession.current as Promise<AiSessionView> | null;
        if (concurrentSession) {
          const concurrentSessionId = (await concurrentSession).summary.id;
          if (projectEpoch.current !== epoch) throw new Error('Cancelled');
          return concurrentSessionId;
        }
        claimWorkspace();
        const input = createInput(
          composerRef.current.draft.trim() || t('ai.workspace.skills.title'),
          selectedRoot,
        );
        coldSkillSession.current = adapter.create(input);
        setSkillRoot(selectedRoot);
      }
      const pending = coldSkillSession.current;
      try { sessionId = (await pending).summary.id; } catch (error) {
        if (coldSkillSession.current === pending) { coldSkillSession.current = null; setSkillRoot(null); }
        throw error;
      }
      if (coldSkillSession.current !== pending) throw new Error(t('ai.workspace.skills.unavailable'));
    }
    if (projectEpoch.current !== epoch) throw new Error('Cancelled');
    return sessionId;
  }, [activeTerminal?.sessionId, adapter, claimWorkspace, createInput, agentWorkspaceMode, openedSessionId, resolveProjectRoot, skillNavigation, t]);

  const listSkills = useCallback(async (root?: string): Promise<import('@/types/agent-skill').SkillUserList> => {
    // Browsing bundled instructions must not create a cold Session or freeze a directory.
    if (root === undefined && !viewRef.current && !openedSessionId && !coldSkillSession.current) {
      if (scope === 'workbench') {
        if (!projectAgentWorkspaceMode && !workbenchSelectedRoot) throw new Error(t('ai.workspace.skills.unavailable'));
        return builtinSkillPreview;
      }
      if (scope !== 'terminal' || !activeTerminal || activeTerminal.status !== 'connected') throw new Error(t('ai.workspace.error.connectedTerminalRequired'));
      return builtinSkillPreview;
    }
    if (!adapter.listSkills) throw new Error(t('ai.workspace.skills.unavailable'));
    const sessionId = await ensureProjectSession(root);
    return adapter.listSkills(sessionId);
  }, [activeTerminal, adapter, ensureProjectSession, openedSessionId, scope, t, workbenchSelectedRoot]);
  const listProjectDirectories = useCallback<import('@/types/agent-file-reference').ListProjectDirectories>(async (query, signal) => {
    if (scope !== 'terminal' || activeTerminal?.status !== 'connected') return [];
    return readProjectDirectories(activeTerminal, query, signal);
  }, [scope, activeTerminal]);
  const listFileReferences = useCallback<import('@/types/agent-file-reference').ListFileReferences>(async (query, signal, root) => {
    const epoch = projectEpoch.current;
    if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    if (!adapter.listFileReferences) throw new Error('Unavailable');
    const target = viewRef.current?.snapshot.value.header.target;
    if (root === undefined && !skillRoot && target && !target.cwd && !target.rootPath
      && scope === 'terminal' && activeTerminal?.status === 'connected'
      && target.sessionId === activeTerminal.sessionId) {
      root = await resolveProjectRoot() ?? undefined;
      if (signal.aborted || epoch !== projectEpoch.current) throw new DOMException('Cancelled', 'AbortError');
      if (!root) throw new Error(`RootRequired: ${t('ai.workspace.skills.absoluteRoot')}`);
    }
    const sessionId = await ensureProjectSession(root);
    if (signal.aborted || epoch !== projectEpoch.current) throw new DOMException('Cancelled', 'AbortError');
    const result = await adapter.listFileReferences(sessionId, query, signal);
    if (signal.aborted || epoch !== projectEpoch.current) throw new DOMException('Cancelled', 'AbortError');
    return result;
  }, [activeTerminal, adapter, ensureProjectSession, resolveProjectRoot, scope, skillRoot, t]);

  effectExecutorRef.current = (effect, capturedContext): void => {
    const context = capturedContext ?? submissionContextRef.current;
    const isCurrent = (): boolean => mountedRef.current && submissionContextRef.current === context;
    if (effect.type === 'focusEditor') return;
    if (effect.type === 'announce') {
      setAnnouncement(effect.reason);
      return;
    }
    if (effect.type === 'stop') {
      void imageDraft.cancel(true);
      (submissionQueues.current.get(context) ?? sessionSubmissionQueues.current.get(effect.sessionId))?.pause();
      const settleStop = (event: Extract<AiComposerEvent, { type: 'stop.succeeded' | 'stop.failed' }>): void => {
        if (mountedRef.current && submissionContextRef.current.key === context.key
          && composerRef.current.sessionId === effect.sessionId) {
          dispatch(event);
        } else {
          submissionMemory.settleSession(context, effect.sessionId, event);
        }
      };
      void adapter.stop(effect.sessionId).then(
        () => settleStop({ type: 'stop.succeeded' }),
        (error: unknown) => settleStop({ type: 'stop.failed', error: normalizeAiSessionError(error) }),
      );
      return;
    }

    const payload = effect.payload;
    const settle = (event: AiComposerEvent): void => {
      if (isCurrent() || (mountedRef.current && composerRef.current.pendingSubmissions.some(item => item.clientOperationId === payload.clientOperationId))) {
        dispatch(event);
        return;
      }
      const previous = (event.type === 'submit.accepted' ? sessionSubmissionStates.current.get(event.receipt.sessionId) : undefined)
        ?? submissionMemory.stateFor(context);
      if (!previous) return;
      const next = reduceAiComposer(previous, event).state;
      submissionMemory.remember(context, next);
    };
    const expectedNextSeq = viewRef.current?.throughSeq === null || viewRef.current?.throughSeq === undefined
      ? null
      : viewRef.current.throughSeq + 1;
    const submission: AiOptimisticSubmission = {
      ...payload,
      startsTurn: (submissionLedger.current.get(context) ?? composerRef.current).pendingSubmissions.find(
        item => item.clientOperationId === payload.clientOperationId,
      )?.startsTurn,
      scopeKey: workspaceScopeKey,
      expectedNextSeq,
      delivery: 'pending',
    };
    if (isCurrent()) updateOptimistic((current) => [
      ...current.filter((item) => (
        item.clientOperationId !== payload.clientOperationId
        && item.clientOperationId !== payload.retryOf
      )),
      submission,
    ]);

    let queue = (payload.sessionId ? sessionSubmissionQueues.current.get(payload.sessionId) : undefined)
      ?? submissionQueues.current.get(context);
    if (!queue) {
      queue = new AiSubmissionQueue(payload.sessionId, (sessionId, input) => adapter.submit(sessionId, input),
        sessionId => adapter.stop(sessionId), (sessionId, error) => {
          submissionMemory.settleSession(context, sessionId, { type: 'error.reported', error: normalizeAiSessionError(error) });
        });
    }
    submissionQueues.current.set(context, queue);
    if (payload.sessionId) sessionSubmissionQueues.current.set(payload.sessionId, queue);
    // Capture provider, target and terminal context at the send gesture, before
    // another draft or navigation can change them. Retry reuses the queue entry.
    let frozenInput: AiSubmitInput<'agent'> | undefined;
    const prepared = (async (): Promise<AiSubmitInput<'agent'>> => {
        const bound = submissionInputs.current.get(payload.clientOperationId);
        if (bound) return bound;
        const currentProvider = currentProviderConfig();
        const terminalContext = captureTerminalContext(currentProvider, payload.sessionId);
        const targetTurnId = [...(viewRef.current?.nodes ?? [])].reverse().find(node => node.turnId)?.turnId ?? undefined;
        let creating = payload.sessionId === null && !coldSkillSession.current ? creationInputs.current.get(context) : undefined;
        if (!creating && payload.sessionId === null && !coldSkillSession.current) {
          creating = createInputWithFrozenTargetRoot(payload.content);
          creationInputs.current.set(context, creating);
          void creating.catch(() => { if (creationInputs.current.get(context) === creating) creationInputs.current.delete(context); });
        }
        const base = {
          content: payload.content,
          mode: payload.mode,
          clientOperationId: payload.clientOperationId,
          provider: currentProvider,
          terminalContext,
          queued: submission.startsTurn === false,
          ...(payload.mode === 'nextStep' && targetTurnId ? { targetTurnId } : {}),
        };
        frozenInput = base;
        const cold = payload.sessionId === null ? await coldSkillSession.current : null;
        if (cold) queue.bindSession(cold.summary.id);
        if (
          cold
          && cold.snapshot.value.header.target?.localSandboxRequired === 'macNono'
          && cold.snapshot.value.header.executionSurface === 'boundTerminal'
        ) {
          await ensureManagedSandboxTerminal(cold.summary.id, {
            insertAfterId: activeTerminalId ?? undefined,
            formatTitle: (shell) => t('terminal.sandbox.tabTitle', { shell }),
          });
        }
        const create = await creating;
        if (
          payload.sessionId === null
          && !cold
          && create?.request.target?.localSandboxRequired === 'macNono'
          && create.request.executionSurface === 'boundTerminal'
          && adapter.create
        ) {
          const created = await adapter.create(create);
          queue.bindSession(created.summary.id);
          syncManagedSandboxTerminalTitles([created.summary]);
          await ensureManagedSandboxTerminal(created.summary.id, {
            insertAfterId: activeTerminalId ?? undefined,
            formatTitle: (shell) => t('terminal.sandbox.tabTitle', { shell }),
          });
          return base;
        }
        if (
          payload.sessionId !== null
          && viewRef.current?.snapshot.value.header.target?.localSandboxRequired === 'macNono'
          && viewRef.current.snapshot.value.header.executionSurface === 'boundTerminal'
        ) {
          await ensureManagedSandboxTerminal(payload.sessionId, {
            insertAfterId: activeTerminalId ?? undefined,
            formatTitle: (shell) => t('terminal.sandbox.tabTitle', { shell }),
          });
        }
        return {
          ...base,
          ...(create ? { create } : {}),
        };
    })();
    void prepared.catch(() => undefined);
    const releaseImage = payload.hasImages ? holdDetachedImageDraft(payload.clientOperationId) : undefined;
    let confirming: number | undefined;
    const started = (): void => {
      settle({ type: 'submit.started', clientOperationId: payload.clientOperationId });
      confirming = window.setTimeout(() => {
        settle({ type: 'submit.timedOut', clientOperationId: payload.clientOperationId,
          error: normalizeAiSessionError(new Error(t('ai.workspace.error.commitTimeout'))) });
        if (isCurrent()) {
          updateOptimistic(current => current.map(item => item.clientOperationId === payload.clientOperationId
            ? { ...item, delivery: 'confirming' } : item));
        }
      }, OPTIMISTIC_COMMIT_TIMEOUT_MS);
    };
    void (async () => {
      try {
        const receipt = await queue.enqueue(payload.clientOperationId,
          () => queue.boundSessionId && frozenInput ? Promise.resolve(frozenInput) : prepared,
          started, (sessionId, committed) => (
          adapter.subscribe(sessionId, next => {
            if (!next.committedOperationIds?.includes(payload.clientOperationId)) return;
            queueMicrotask(() => {
              const pausedInInbox = next.inbox.some((item) => (
                item.paused
                && (item.clientSubmissionId === payload.clientOperationId || item.id === payload.clientOperationId)
              ));
              committed(next.status === 'failed' || pausedInInbox);
              settle({ type: 'submit.committed', clientOperationId: payload.clientOperationId, sessionId });
              if (submissionInputs.current.get(payload.clientOperationId)?.images?.length) {
                void acknowledgeDetachedImageDraft(payload.clientOperationId).catch(() => undefined).finally(() => {
                  submissionInputs.current.delete(payload.clientOperationId);
                });
              }
              if (isCurrent()) {
                setOpenedSessionId(sessionId);
                adoptDraft(sessionId);
              }
            });
          })
        ), receipt => {
          sessionSubmissionQueues.current.set(receipt.sessionId, queue);
          settle({ type: 'submit.committed', clientOperationId: payload.clientOperationId, sessionId: receipt.sessionId });
          if (submissionInputs.current.get(payload.clientOperationId)?.images?.length) {
            void acknowledgeDetachedImageDraft(payload.clientOperationId).catch(() => undefined).finally(() => {
              submissionInputs.current.delete(payload.clientOperationId);
            });
          }
          if (!isCurrent()) return;
          updateOptimistic(current => current.filter(item => item.clientOperationId !== payload.clientOperationId));
          setOpenedSessionId(receipt.sessionId);
          adoptDraft(receipt.sessionId);
        });
        window.clearTimeout(confirming);
        sessionSubmissionQueues.current.set(receipt.sessionId, queue);
        settle({ type: 'submit.accepted', receipt });
        if (submissionInputs.current.get(payload.clientOperationId)?.images?.length) {
          // A cleanup failure must not turn a durable admission into a failed send.
          // The retained record can be reconciled with the same operation ID later.
          await acknowledgeDetachedImageDraft(payload.clientOperationId).catch(() => undefined);
          submissionInputs.current.delete(payload.clientOperationId);
        }
        if (!isCurrent()) return;
        updateOptimistic((current) => current.map((item) => (
          item.clientOperationId === payload.clientOperationId
            ? { ...item, sessionId: receipt.sessionId, delivery: 'accepted' }
            : item
        )));
        setOpenedSessionId(receipt.sessionId);
        adoptDraft(receipt.sessionId);
        setNavigation((current) => current.route.kind === 'conversation' ? ({
          ...current,
          route: { kind: 'conversation', sessionId: receipt.sessionId },
        }) : current);
        const timeout = window.setTimeout(() => {
          timeoutRef.current.delete(payload.clientOperationId);
          if (!isCurrent()) return;
          const pending = optimisticRef.current.find((item) => (
            item.clientOperationId === payload.clientOperationId
          ));
          if (!pending || pending.delivery !== 'accepted') return;
          const error = normalizeAiSessionError(new Error(t('ai.workspace.error.commitTimeout')));
          updateOptimistic(current => current.map(item => item.clientOperationId === payload.clientOperationId
            ? { ...item, delivery: 'confirming' } : item));
          dispatch({ type: 'submit.timedOut', clientOperationId: payload.clientOperationId, error });
          void adapter.refresh(receipt.sessionId).catch(() => undefined);
        }, OPTIMISTIC_COMMIT_TIMEOUT_MS);
        timeoutRef.current.set(payload.clientOperationId, timeout);
      } catch (error) {
        window.clearTimeout(confirming);
        if (error instanceof AiPreparationTimeoutError) {
          creationInputs.current.delete(context);
          if (isCurrent()) terminalDirectory.current = null;
        }
        const normalized = normalizeAiSessionError(error);
        if (!normalized.retryable) {
          queue.discard(payload.clientOperationId);
          submissionInputs.current.delete(payload.clientOperationId);
        }
        settle({ type: 'submit.failed', clientOperationId: payload.clientOperationId, error: normalized });
        if (!isCurrent()) return;
        updateOptimistic((current) => current.map((item) => (
          item.clientOperationId === payload.clientOperationId
            ? { ...item, delivery: normalized.deliveryUnknown ? 'unconfirmed' : 'failed', error: normalized.message }
            : item
        )));
      } finally {
        releaseImage?.();
      }
    })();
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      saveCurrentDraft();
      mountedRef.current = false;
      submissionMemory.remember(appliedSubmissionContext.current, composerRef.current);
      for (const timeout of timeoutRef.current.values()) window.clearTimeout(timeout);
      timeoutRef.current.clear();
      submissionMemory.close(appliedSubmissionContext.current);
    };
  }, [submissionMemory, saveCurrentDraft]);

  useEffect(() => submissionMemory.subscribe((context, state) => {
    if (!mountedRef.current || state === composerRef.current || context.key !== submissionContextRef.current.key) return;
    if (context !== submissionContextRef.current
      && (!state.sessionId || state.sessionId !== composerRef.current.sessionId)) return;
    // Receipts can arrive from a worker created by a previous mounted panel.
    // Keep the new editor draft while adopting that worker's admission state.
    const previousSessionId = composerRef.current.sessionId;
    const next = { ...state, draft: composerRef.current.draft };
    composerRef.current = next;
    setComposer(next);
    updateOptimistic(() => next.pendingSubmissions.map(item => ({ ...item,
      scopeKey: context.key, expectedNextSeq: null,
      delivery: item.state === 'confirming' ? 'confirming' : item.state === 'accepted' ? 'accepted' : 'pending' })));
    if (next.sessionId && previousSessionId !== next.sessionId) {
      setOpenedSessionId(next.sessionId);
      adoptDraft(next.sessionId);
      setNavigation(current => current.route.kind === 'conversation'
        ? { ...current, route: { kind: 'conversation', sessionId: next.sessionId } } : current);
    }
  }), [adoptDraft, submissionMemory, updateOptimistic]);

  useEffect(() => {
    const previous = viewRef.current;
    if (agentWorkspaceMode && appliedWorkspaceRef.current === workspaceScopeKey) {
      if (agentWorkspaceRestored.current) return;
      agentWorkspaceRestored.current = true;
    }
    if (scope === 'terminal' && previous?.snapshot.kind === 'agent'
      && isDirectReconnectedTerminal(previous.snapshot.value, activeTerminal)) {
      appliedWorkspaceRef.current = workspaceScopeKey;
      claimWorkspace();
      appliedRestore.current = automaticRestore.current;
      appliedSubmissionContext.current = submissionContextRef.current;
      setSkillNavigation((generation) => generation + 1);
      return;
    }
    if (appliedWorkspaceRef.current !== workspaceScopeKey) {
      submissionMemory.remember(appliedSubmissionContext.current, composerRef.current);
      submissionMemory.close(appliedSubmissionContext.current);
      workspaceVisits.current.set(appliedWorkspaceRef.current, {
        summary: previous?.summary ?? null,
        navigation: navigationRef.current,
        eligible: appliedRestore.current.eligible && !previous,
        sessions: sessionsRef.current,
        context: appliedSubmissionContext.current,
      });
      while (workspaceVisits.current.size > 32) {
        const oldest = workspaceVisits.current.keys().next().value;
        if (oldest !== undefined) workspaceVisits.current.delete(oldest);
      }
    }
    let visit = workspaceVisits.current.get(workspaceScopeKey);
    let predecessorTerminalId: string | null = null;
    if (visit) {
      workspaceVisits.current.delete(workspaceScopeKey);
    } else if (predecessorTerminalIds.length > 0) {
      for (const predecessor of predecessorTerminalIds) {
        const predecessorKey = `agent:terminal:${predecessor}`;
        const predecessorVisit = workspaceVisits.current.get(predecessorKey);
        if (predecessorVisit) {
          workspaceVisits.current.delete(predecessorKey);
          visit = predecessorVisit;
          predecessorTerminalId = predecessor;
          break;
        }
      }
    }
    if (visit) {
      automaticRestore.current.eligible = visit.eligible;
    }
    const pendingCrossOpen = pendingCrossTerminalOpenRef.current?.workspaceKey === workspaceScopeKey
      ? pendingCrossTerminalOpenRef.current
      : null;
    pendingCrossTerminalOpenRef.current = null;
    const rememberedSessionId = pendingCrossOpen
      ? undefined
      : visit ? submissionMemory.stateFor(visit.context)?.sessionId : undefined;
    const restoredSessionId = pendingCrossOpen?.summary.id
      ?? rememberedSessionId
      ?? visit?.summary?.id
      ?? initialAgentWorkspaceSessionId
      ?? undefined;
    const restoredSummary = pendingCrossOpen?.summary
      ?? (restoredSessionId === visit?.summary?.id
        ? visit?.summary
        : restoredSessionId ? adapter.peek?.(restoredSessionId)?.summary : undefined);
    let savedDraftBeforeReset = false;
    const draftPredecessors = predecessorTerminalId
      ? [predecessorTerminalId, ...predecessorTerminalIds.filter((id) => id !== predecessorTerminalId)]
      : predecessorTerminalIds;
    if (draftPredecessors.length > 0 && !pendingCrossOpen && !restoredSessionId && activeTerminal) {
      saveCurrentDraft();
      savedDraftBeforeReset = true;
      const newDraftKey = `new:agent:terminal:${activeTerminal.sessionId}`;
      const draftStore = useAiDraftStore.getState();
      if (!draftStore.drafts[newDraftKey]) {
        for (const predecessor of draftPredecessors) {
          const oldDraftKey = `new:agent:terminal:${predecessor}`;
          const oldDraft = draftStore.drafts[oldDraftKey];
          if (oldDraft) {
            draftStore.saveDraft(newDraftKey, oldDraft);
            draftStore.saveDraft(oldDraftKey, '');
            if (draftOwnerRef.current === oldDraftKey) {
              draftOwnerRef.current = newDraftKey;
            }
            break;
          }
        }
      }
    }
    resetComposer(restoredSummary ?? undefined, !pendingCrossOpen, restoredSessionId, savedDraftBeforeReset);
    appliedRestore.current = automaticRestore.current;
    sessionListRequestRef.current++;
    const willRefreshHistory = agentWorkspaceMode || (!pendingCrossOpen && visit?.navigation.route.kind === 'sessions');
    setSessions(visit?.sessions ?? []);
    setSessionsLoading(willRefreshHistory);
    if (!visit) setSessionsLoaded(false);
    setSessionsError(null);
    refreshRestoredHistory.current = willRefreshHistory;
    appliedSubmissionContext.current = submissionContextRef.current;
    appliedWorkspaceRef.current = workspaceScopeKey;
    if (pendingCrossOpen || composerRef.current.draft || composerRef.current.pendingSubmissions.length || composerRef.current.failedDrafts.length) claimWorkspace();
    setOpenedSessionId(composerRef.current.sessionId);
    const retained = composerRef.current.sessionId ? adapter.peek?.(composerRef.current.sessionId) ?? null : null;
    setView(retained);
    setQueueMutation(null);
    setRenameError(null);
    setHistoricalContinuationError(null);
    setHistoricalSources([]);
    queueOperationRef.current = null;
    viewRef.current = retained;
    setNavigation(pendingCrossOpen
      ? {
          ...createAiWorkspaceNavigationState(),
          route: { kind: 'conversation', sessionId: pendingCrossOpen.summary.id },
        }
      : visit?.navigation ?? createAiWorkspaceNavigationState());
  }, [activeTerminal?.sessionId, adapter, claimWorkspace, agentWorkspaceMode, initialAgentWorkspaceSessionId, predecessorTerminalIds, resetComposer, saveCurrentDraft, scope, submissionMemory, workspaceScopeKey]);

  const activeSessionId = openedSessionId ?? view?.summary.id ?? null;
  const hibernated = !active
    && hibernatedSessionId !== null
    && (openedSessionId === null || openedSessionId === hibernatedSessionId);
  if (
    hibernatedSessionId !== null
    && (active || (openedSessionId !== null && openedSessionId !== hibernatedSessionId))
  ) {
    setHibernatedSessionId(null);
  }

  useEffect(() => {
    if (active || hibernated || !activeSessionId) return;
    if (idleHibernationMs <= 0) return;
    const targetSessionId = activeSessionId;
    const timer = window.setTimeout(() => {
      const current = viewRef.current;
      if (current) {
        if (current.status === 'running' || current.status === 'waiting') return;
        if (current.pendingApproval || current.inbox.length > 0) return;
      }
      const composer = composerRef.current;
      if (
        composer.draft.trim().length > 0
        || composer.pendingSubmissions.length > 0
        || composer.failedDrafts.length > 0
      ) {
        return;
      }
      if (imageDraft.busy || Boolean(imageDraft.draft?.images.length)) {
        return;
      }
      resumeAfterHibernateSessionIdRef.current = targetSessionId;
      recordMemoryBreadcrumb('agent.session_hibernate', {
        scope,
        agentWorkspaceMode,
      });
      setHibernatedSessionId(targetSessionId);
    }, idleHibernationMs);
    return () => window.clearTimeout(timer);
  }, [
    active,
    activeSessionId,
    agentWorkspaceMode,
    hibernated,
    idleHibernationMs,
    imageDraft.busy,
    imageDraft.draft?.images.length,
    scope,
    view?.inbox.length,
    view?.pendingApproval,
    view?.status,
  ]);

  useEffect(() => {
    // Wait for the old workspace's state to clear before choosing its successor.
    if (workspaceChanging) return;
    if (hibernated) {
      if (viewRef.current !== null) {
        viewRef.current = null;
        setView(null);
      }
      adapter.trimToBudget?.();
      return;
    }
    let alive = true;
    let unsubscribe = (): void => undefined;
    const restore = automaticRestore.current;
    const context = submissionContextRef.current;
    const resumeSessionId = resumeAfterHibernateSessionIdRef.current;
    resumeAfterHibernateSessionIdRef.current = null;
    const retainedConversation = scope === 'terminal' && !agentWorkspaceMode && activeTerminalId && !openedSessionId && !resumeSessionId
      ? useAgentPermissionStore.getState().conversationSurfaces[activeTerminalId] : undefined;
    let established = false;
    const canPublish = (): boolean => alive && submissionContextRef.current === context && (Boolean(openedSessionId || resumeSessionId)
      || (automaticRestore.current === restore && (established || restore.eligible)));
    const resetStaleRestoredSession = (staleSessionId: string): void => {
      initialPersistedRestoreRef.current = null;
      if (useAgentWorkspaceStore.getState().conversationSessionId === staleSessionId) {
        useAgentWorkspaceStore.getState().setConversation(null);
      }
      resetComposer(undefined, false, undefined, true);
      setOpenFailedSessionId(null);
      setOpenedSessionId(null);
      setView(null);
      viewRef.current = null;
      setNavigation((current) => ({
        ...current,
        route: { kind: 'conversation', sessionId: null },
        returnFocus: null,
      }));
    };
    const open = async (): Promise<void> => {
      let sessionId = openedSessionId ?? resumeSessionId;
      if (!sessionId && !agentWorkspaceMode && scope === 'terminal' && activeTerminal?.ptyInfo?.sandboxBinding?.agentSessionId) {
        sessionId = activeTerminal.ptyInfo.sandboxBinding.agentSessionId;
      }
      if (!sessionId && !agentWorkspaceMode && ((scope === 'workbench' && canRestoreWorkbench) || activeTerminal)) {
        if (!canPublish()) return;
        let summaries = await listAllAiSessions(adapter, {
          ...(scope === 'workbench'
            ? { scopeKey: WORKBENCH_AI_TARGET_ID }
            : { targetId: `terminal-${activeTerminal!.sessionId}` }),
          archived: false,
          limit: 100,
        }, canPublish);
        if (!summaries?.length && scope === 'terminal' && activeTerminal?.replacesSessionId) {
          // A closed panel may not have observed the transport replacement.
          // Restore the latest predecessor conversation before rebinding it.
          for (const predecessor of [...new Set([activeTerminal.replacesSessionId, ...(activeTerminal.replacedSessionIds ?? []).slice().reverse()])]) {
            if (!canPublish()) return;
            summaries = await listAllAiSessions(adapter, { targetId: `terminal-${predecessor}`, archived: false, limit: 100 }, canPublish);
            if (summaries?.length) break;
          }
        }
        if (summaries?.length) {
          const scopedSummaries = summaries.filter((summary) => belongsToAiWorkspace(summary, scope, agentWorkspaceMode, summaries));
          if (scopedSummaries.length > 0 && canPublish()) {
            setSessions((current) => mergeSessionSummaries(current, scopedSummaries));
          }
        }
        sessionId = summaries?.find((summary) => belongsToAiWorkspace(summary, scope, agentWorkspaceMode, summaries)
          && isTopLevelAiSession(summary, summaries))?.id ?? null;
      }
      if (!canPublish() || !sessionId) return;
      const isPersistedRestore = agentWorkspaceMode && initialPersistedRestoreRef.current === sessionId;
      let validatedPersistedRestore = !isPersistedRestore;
      const publish = (next: AiSessionView): void => {
        if (!canPublish() || !validatedPersistedRestore) return;
        const current = viewRef.current;
        if (
          current
          && current.summary.id === next.summary.id
          && current.throughSeq !== null
          && next.throughSeq !== null
          && next.throughSeq < current.throughSeq
        ) return;
        established = true;
        setOpenFailedSessionId(null);
        viewRef.current = next;
        setView(next);
      };
      unsubscribe = adapter.subscribe(sessionId, publish);
      const opened = await adapter.open(sessionId);
      if (!canPublish()) return;
      if (isPersistedRestore) {
        initialPersistedRestoreRef.current = null;
        if (
          opened.summary.archived
          || opened.snapshot.value.archived
          || !belongsToAiWorkspace(opened.summary, scope, agentWorkspaceMode)
        ) {
          unsubscribe();
          unsubscribe = () => undefined;
          resetStaleRestoredSession(sessionId);
          return;
        }
        validatedPersistedRestore = true;
      }
      publish(opened);
      recordMemoryBreadcrumb('agent.session_open', {
        scope,
        agentWorkspaceMode,
        nodeCount: opened.nodes.length,
      });
    };
    void open().catch((error: unknown) => {
      if (!canPublish()) return;
      if (agentWorkspaceMode && openedSessionId && initialPersistedRestoreRef.current === openedSessionId) {
        unsubscribe();
        unsubscribe = () => undefined;
        resetStaleRestoredSession(openedSessionId);
        return;
      }
      if (openedSessionId) setOpenFailedSessionId(openedSessionId);
      dispatch({ type: 'error.reported', error: normalizeAiSessionError(error) });
    }).finally(() => {
      if (!alive || automaticRestore.current !== restore) return;
      if (retainedConversation && activeTerminalId && submissionContextRef.current === context && !viewRef.current) {
        const permissions = useAgentPermissionStore.getState();
        if (permissions.conversationSurfaces[activeTerminalId] === retainedConversation) {
          permissions.setConversationSurface(activeTerminalId);
        }
      }
      setCompletedRestore(restore);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [
    activeTerminalId,
    adapter,
    canRestoreWorkbench,
    dispatch,
    agentWorkspaceMode,
    hibernated,
    openedSessionId,
    resetComposer,
    restoreTerminalKey,
    scope,
    skillNavigation,
    workspaceChanging,
  ]);

  useEffect(() => {
    // An explicit history selection already owns the composer. A missing view
    // here means its transcript is loading, not that a new session was opened.
    if (!view && (openedSessionId || composerRef.current.sessionId)) return;
    if (view && viewRef.current !== view) return;
    if (view && draftOwnerRef.current !== navigationDraftKey(view.summary.id)) {
      saveCurrentDraft();
      if (composerRef.current.pendingSubmissions.some((item) => item.sessionId === null)) {
        adoptDraft(view.summary.id);
      } else {
        restoreDraft(view.summary.id);
      }
    }
    dispatch({
      type: 'runtime.synchronized',
      sessionId: view?.summary.id ?? null,
      status: view?.status ?? 'idle',
      terminal: view !== null
        && (view.summary.archived
          || view.snapshot.value.header.subagent?.continuable === false
          || (scope === 'terminal'
            && !matchesActiveTerminalTarget(view, activeTerminal))),
      waitingApproval: view?.pendingApproval !== null && view?.pendingApproval !== undefined,
      waitingQuestion: Boolean(view?.pendingQuestion || view?.pendingSkillProposal),
    });
  }, [activeTerminal?.sessionId, adoptDraft, dispatch, navigationDraftKey, openedSessionId, restoreDraft, saveCurrentDraft, scope, view]);

  useEffect(() => {
    const onSkillsUpdated = (): void => setSkillNavigation((count) => count + 1);
    window.addEventListener('shellspan:skills-updated', onSkillsUpdated);
    return () => window.removeEventListener('shellspan:skills-updated', onSkillsUpdated);
  }, []);

  useEffect(() => {
    if (!view) return;
    setNavigation((current) => current.route.kind === 'conversation'
      && current.route.sessionId !== view.summary.id
      ? { ...current, route: { kind: 'conversation', sessionId: view.summary.id } }
      : current);
  }, [view]);

  useEffect(() => {
    if (!view) return;
    const result = reconcileOptimisticSubmissions(retainedOptimistic, view.nodes, view.inbox, view.committedOperationIds);
    if (!sameOptimistic(result.remaining, optimisticRef.current)) {
      updateOptimistic(() => result.remaining);
    }
    const known = new Set([
      ...result.committedOperationIds,
      ...(view.committedOperationIds ?? []).filter(id => composerRef.current.pendingSubmissions.some(item => item.clientOperationId === id)
        || composerRef.current.failedDrafts.some(item => item.id === id)),
    ]);
    for (const clientOperationId of known) {
      const failed = composerRef.current.failedDrafts.find(item => item.id === clientOperationId);
      if (failed) {
        const committedInbox = view.inbox.find(item => item.clientSubmissionId === clientOperationId || item.id === clientOperationId);
        (sessionSubmissionQueues.current.get(view.summary.id) ?? submissionQueues.current.get(submissionContextRef.current))?.acknowledge({
          sessionId: view.summary.id,
          clientOperationId,
          mode: failed.mode,
          ...(committedInbox?.paused ? { paused: true } : {}),
        });
      }
      const timeout = timeoutRef.current.get(clientOperationId);
      if (timeout !== undefined) window.clearTimeout(timeout);
      timeoutRef.current.delete(clientOperationId);
      dispatch({ type: 'submit.committed', clientOperationId });
    }
  }, [dispatch, retainedOptimistic, updateOptimistic, view]);

  const visibleView = useMemo<AiSessionView | null>(() => {
    if (!view) return null;
    const nodes = withOptimisticConversationNodes(
      view.nodes,
      retainedOptimistic,
      workspaceScopeKey,
      view.summary.id,
      view.inbox,
    );
    if (nodes === view.nodes) return view;
    return cloneSessionView(view, { nodes });
  }, [retainedOptimistic, view, workspaceScopeKey]);
  const continuationSourceId = view?.snapshot.value.header.continuedFromSessionId;
  useEffect(() => {
    if (!continuationSourceId) return;
    let alive = true;
    void loadHistoricalSources(adapter, view!).then((sources) => {
      if (alive) setHistoricalSources(sources);
    }).catch((error: unknown) => {
      if (alive) dispatch({ type: 'error.reported', error: normalizeAiSessionError(error) });
    });
    return () => { alive = false; };
  }, [adapter, continuationSourceId, dispatch, view?.summary.id]);
  const displayView = useMemo(() => (
    visibleView && continuationSourceId
      && historicalSources[historicalSources.length - 1]?.summary.id === continuationSourceId
      ? withHistoricalConversation(visibleView, historicalSources)
      : visibleView
  ), [continuationSourceId, historicalSources, visibleView]);
  const sessionProviderResolution = useMemo(() => {
    const selection = visibleView?.snapshot.value.header.modelSelection
      ?? visibleView?.snapshot.value.header.subagent?.provider;
    if (!selection) return { provider: undefined, error: null };
    try {
      return { provider: sessionProviderConfig(selection, providers), error: null };
    } catch (error) {
      return { provider: undefined, error: normalizeAiSessionError(error).message };
    }
  }, [providers, visibleView]);
  const oneShotSubagent = visibleView?.snapshot.value.header.subagent?.continuable === false;
  const isSubagent = Boolean(visibleView?.snapshot.value.header.subagent);
  const subagentBudgetExhausted = useSubagentBudget(visibleView?.snapshot.value, now);
  const endedSubagent = isSubagent && Boolean(visibleView?.snapshot.value.ended
    || visibleView?.summary.archived || visibleView?.snapshot.value.archived
    || ['completed', 'cancelled', 'failed'].includes(visibleView?.status ?? 'idle'));
  const historicalTargetUnavailable = scope === 'terminal' && Boolean(visibleView
    && !isDirectRemoteSessionView(visibleView)
    && !matchesActiveTerminalTarget(visibleView, activeTerminal));
  const readOnlySession = oneShotSubagent || endedSubagent || historicalTargetUnavailable;
  const canContinueReconnectedView = scope === 'terminal' && visibleView?.snapshot.kind === 'agent'
    && canContinueOnReconnectedTerminal(visibleView.snapshot.value, activeTerminal)
    && Boolean(adapter.reconnectTerminal);
  const canVerifyTerminalIdentity = scope === 'terminal' && visibleView?.snapshot.kind === 'agent'
    && canVerifyTerminalContinuation(visibleView.snapshot.value, activeTerminal)
    && Boolean(adapter.reconnectTerminal);
  const boundTerminalIntegrationStatus = canVerifyTerminalIdentity
    ? boundTerminalReconnectIntegrationState(visibleView.snapshot.value, activeTerminal)
    : null;
  const boundTerminalReconnectInitializing = boundTerminalIntegrationStatus === 'initializing';
  const boundTerminalReconnectUnavailableRaw = boundTerminalIntegrationStatus === 'unavailable';
  const directContinuationScopeKey = visibleView && activeTerminal
    ? `${visibleView.summary.id}:${activeTerminal.sessionId}`
    : null;
  const canOfferDirectContinuation = Boolean(
    boundTerminalReconnectUnavailableRaw
    && provider
    && !sandboxChecking
    && visibleView?.snapshot.kind === 'agent'
    && canContinueBoundTerminalReconnectInDirect(visibleView.snapshot.value, activeTerminal),
  );
  const directContinuationOptedIn = Boolean(
    directContinuationScopeKey
    && directContinuationScope === directContinuationScopeKey
    && canOfferDirectContinuation,
  );
  const boundTerminalReconnectUnavailable = boundTerminalReconnectUnavailableRaw && !directContinuationOptedIn;
  const boundTerminalReconnectRetryable = boundTerminalReconnectUnavailable
    && isRetryableTerminalIntegrationUnavailable(activeTerminal?.integrationReason);
  const canVerifyCurrentTerminal = boundTerminalIntegrationStatus === 'ready';
  const directTerminalReconnect = scope === 'terminal'
    && isDirectReconnectedTerminal(visibleView?.snapshot.value, activeTerminal);
  const directTerminalReconnecting = directTerminalReconnect
    && Boolean(activeTerminal?.reconnecting || activeTerminal?.status === 'connecting');
  const boundTerminalReconnectBlocked = boundTerminalReconnectInitializing || boundTerminalReconnectUnavailable;
  const canContinueHistoricalView = scope === 'terminal' && historicalTargetUnavailable
    && (directContinuationOptedIn || (!directTerminalReconnect && !canVerifyCurrentTerminal && !boundTerminalReconnectBlocked))
    && visibleView?.snapshot.kind === 'agent'
    && Boolean(provider)
    && canContinueHistoricalConversation(visibleView.snapshot.value, activeTerminal);
  const continueReconnectedInDirect = useCallback((): void => {
    if (!directContinuationScopeKey || !canOfferDirectContinuation) return;
    dispatch({ type: 'error.dismissed' });
    setHistoricalContinuationError(null);
    setDirectContinuationScope(directContinuationScopeKey);
  }, [canOfferDirectContinuation, directContinuationScopeKey, dispatch]);
  const reconnectAgentTerminal = useCallback((): void => {
    const current = viewRef.current;
    if (!adapter.reconnectTerminal || !current || !activeTerminal || terminalReconnectPending.current
      || !canVerifyTerminalContinuation(current.snapshot.value, activeTerminal)) return;
    const terminalId = activeTerminal.sessionId;
    const previousId = current.snapshot.value.header.target!.sessionId;
    const previousPermission = current.snapshot.value.header.permissionMode;
    terminalReconnectPending.current = true;
    setTerminalReconnectBusy(true);
    clearTerminalReconnectBusyTimer();
    terminalReconnectBusyTimerRef.current = setTimeout(() => {
      terminalReconnectBusyTimerRef.current = null;
      if (mountedRef.current && terminalReconnectPending.current) {
        setTerminalReconnectBusyVisible(true);
      }
    }, TERMINAL_RECONNECT_BUSY_DELAY_MS);
    const reconnect = adapter.reconnectTerminal;
    const restore = async (): Promise<AiSessionView> => {
      await flushAiSettingsPreferences().catch(() => undefined);
      for (let attempt = 0; ; attempt++) {
        try { return await reconnect(current.summary.id, previousId, terminalId); }
        catch (error: unknown) {
          if (attempt >= 4 || !normalizeAiSessionError(error).message.includes('TERMINAL_RECONNECT_BUSY')) throw error;
          await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt));
          const state = useTerminalStore.getState();
          const selected = agentWorkspaceMode ? useAgentWorkspaceStore.getState().targetSessionId : state.activeSessionId;
          if (!mountedRef.current || viewRef.current?.summary.id !== current.summary.id || selected !== terminalId) throw error;
        }
      }
    };
    void restore().then((updated) => {
      if (!mountedRef.current || viewRef.current?.summary.id !== current.summary.id) return;
      const state = useTerminalStore.getState();
      const selected = agentWorkspaceMode ? useAgentWorkspaceStore.getState().targetSessionId : state.activeSessionId;
      if (selected !== terminalId) return;
      viewRef.current = updated;
      setView(updated);
      dispatch({ type: 'error.dismissed' });
      const nextPermission = updated.snapshot.value.header.permissionMode;
      if (previousPermission && nextPermission && nextPermission !== previousPermission) {
        toast.info(
          t('ai.workspace.reconnectPermissionReset', { mode: t(permissionModeLabelKey(nextPermission)) }),
          { id: `reconnect-permission:${current.summary.id}:${terminalId}` },
        );
      }
    }).catch((error: unknown) => {
      const state = useTerminalStore.getState();
      const selected = agentWorkspaceMode ? useAgentWorkspaceStore.getState().targetSessionId : state.activeSessionId;
      if (mountedRef.current && viewRef.current?.summary.id === current.summary.id && selected === terminalId) {
        const normalized = normalizeAiSessionError(error);
        dispatch({ type: 'error.reported', error: { ...normalized, message: t(terminalReconnectErrorKey(normalized.message)) } });
      }
    }).finally(() => {
      clearTerminalReconnectBusyTimer();
      terminalReconnectPending.current = false;
      if (mountedRef.current) {
        setTerminalReconnectBusy(false);
        setTerminalReconnectBusyVisible(false);
      }
    });
  }, [activeTerminal, adapter, clearTerminalReconnectBusyTimer, dispatch, agentWorkspaceMode, t]);
  useEffect(() => {
    if (!active || terminalReconnectBusy || !canContinueReconnectedView || !visibleView || !activeTerminal) return;
    const key = JSON.stringify([visibleView.summary.id, activeTerminal.sessionId]);
    if (terminalReconnectAttempt.current === key) return;
    terminalReconnectAttempt.current = key;
    reconnectAgentTerminal();
  }, [active, activeTerminal, canContinueReconnectedView, reconnectAgentTerminal, terminalReconnectBusy, visibleView]);
  useLayoutEffect(() => {
    if (!agentWorkspaceMode || !active) return;
    useAgentWorkspaceStore.getState().setConversation(openedSessionId);
  }, [active, agentWorkspaceMode, openedSessionId]);
  const sessionSurface = visibleView?.snapshot.value.header.executionSurface;
  const visibleSessionId = visibleView?.summary.id;
  const activeConversationId = !workspaceChanging && !readOnlySession && !isSubagent
    && !visibleView?.summary.archived && !visibleView?.snapshot.value.archived
    && matchesActiveTerminalTarget(visibleView, activeTerminal)
    ? visibleSessionId : undefined;
  useLayoutEffect(() => {
    if (scope !== 'terminal' || agentWorkspaceMode || workspaceChanging || !activeTerminalId || !visibleSessionId) return;
    const permissions = useAgentPermissionStore.getState();
    if (activeConversationId && sessionSurface) {
      permissions.setConversationSurface(activeTerminalId, { agentSessionId: activeConversationId, surface: sessionSurface });
    } else if (permissions.conversationSurfaces[activeTerminalId]?.agentSessionId === visibleSessionId) {
      permissions.setConversationSurface(activeTerminalId);
    }
  }, [scope, agentWorkspaceMode, workspaceChanging, activeTerminalId, activeConversationId, visibleSessionId, sessionSurface]);
  const historicalSurface = activeConversationId ? undefined : sessionSurface;
  const selectedExecutionSurface = canContinueHistoricalView
    ? terminalCreationSurface
    : terminalAgentWorkspaceMode
      ? (sessionSurface ?? terminalCreationSurface)
      : (historicalSurface ?? terminalExecution.executionSurface);
  const ownTerminalSessionId = visibleView?.summary.id ?? composer.sessionId;
  const terminalOwnedByCurrentSession = Boolean(
    terminalOccupancy
    && isOwnedTerminalOccupancy(terminalOccupancy, ownTerminalSessionId, visibleView?.subagents),
  );
  const terminalConflict = !terminalSessionRestoring && !isSubagent && scope === 'terminal' && selectedExecutionSurface === 'boundTerminal'
    && Boolean(terminalOccupancy && !terminalOwnedByCurrentSession);
  const boundTerminalUnavailableNotice: {
    readonly reason: string;
    readonly action: AiAvailabilityAction;
    readonly tone: AiAvailabilityTone;
  } | null = boundTerminalReconnectUnavailable
    ? (() => {
      const copy = boundTerminalReconnectUnavailableCopy(activeTerminal?.integrationReason);
      const reason = 'params' in copy ? t(copy.key, copy.params) : t(copy.key);
      const action: AiAvailabilityAction = boundTerminalReconnectRetryable && activeTerminal
        ? 'reconnect'
        : canOfferDirectContinuation
          ? 'continueInDirect'
          : 'none';
      return { reason, action, tone: 'warning' };
    })()
    : null;
  const activeTurnOnDisconnectedTerminal = Boolean(
    activeTerminal
    && terminalUnavailableReason
    && !readOnlySession
    && !isSubagent
    && visibleView
    && composer.sessionId
    && (
      visibleView.status === 'running'
      || visibleView.status === 'waiting'
      || composer.phase === 'submitting'
      || composer.phase === 'stopping'
    ),
  );
  const terminalUnavailable: {
    readonly reason: string;
    readonly action: AiAvailabilityAction;
    readonly tone?: AiAvailabilityTone;
  } | null =
    terminalUnavailableReason
      ? {
        reason: activeTurnOnDisconnectedTerminal
          ? t('agent.availability.terminalDisconnectedActive')
          : terminalUnavailableReason,
        action: activeTerminal ? 'reconnect' : 'none',
        ...(activeTurnOnDisconnectedTerminal ? { tone: 'warning' as const } : {}),
      }
      : null;
  const agentUnavailable: {
    readonly reason: string | null;
    readonly action: AiAvailabilityAction;
    readonly tone?: AiAvailabilityTone;
  } =
    terminalSessionRestoring
      ? { reason: null, action: 'none' }
    : sandboxUnavailable
      ? sandboxUnavailable
    : terminalConflict
      ? { reason: t('terminal.occupancy.submitBlocked'), action: 'none', tone: 'warning' }
    : oneShotSubagent
      ? { reason: t('ai.workspace.subagents.oneShotReadOnly'), action: 'none' }
    : subagentBudgetExhausted
      ? { reason: t('ai.error.childRecoveryBudgetExhausted'), action: 'none' }
    : directTerminalReconnecting
      ? { reason: t('ai.workspace.reconnectConnecting'), action: 'none' }
    : boundTerminalReconnectInitializing
      ? { reason: t('ai.workspace.reconnectInitializing'), action: 'none' }
    : boundTerminalUnavailableNotice
      ? boundTerminalUnavailableNotice
    : canVerifyCurrentTerminal
      ? { reason: t('ai.workspace.reconnectAvailable'), action: 'continue' }
    : canContinueHistoricalView
      ? (terminalUnavailable ?? { reason: null, action: 'none' })
    : sessionProviderResolution.error
      ? { reason: sessionProviderResolution.error, action: readOnlySession ? 'none' : 'openSettings' }
    : historicalTargetUnavailable && !canContinueReconnectedView
      ? { reason: t('ai.workspace.sessions.previousTerminalReadOnly'), action: 'none' }
    : terminalUnavailable ?? { reason: null, action: 'none' };
  const agentUnavailableReason = agentUnavailable.reason;
  const agentUnavailableAction = agentUnavailable.action;
  const agentUnavailableTone: AiAvailabilityTone = agentUnavailable.tone ?? (terminalConflict ? 'warning' : 'info');
  const pendingNodes = useMemo(() => (
    view ? [] : withOptimisticConversationNodes([], retainedOptimistic, workspaceScopeKey, null)
  ), [retainedOptimistic, view, workspaceScopeKey]);
  const pendingApprovalKey = view?.pendingApproval
    ? approvalIdentityKey(view.pendingApproval)
    : null;

  useLayoutEffect(() => {
    approvalGuard.reset();
    setApprovalDecision(null);
    setApprovalError(null);
    return () => { approvalGuard.reset(); };
  }, [approvalGuard, pendingApprovalKey, workspaceScopeKey, openedSessionId]);

  useEffect(() => {
    const approval = view?.pendingApproval;
    if (!approval || !needsVolatileApprovalArguments(approval)) {
      setApprovalArgumentsPreview(null);
      return;
    }
    const key = approvalIdentityKey(approval);
    if (!adapter.loadApprovalArguments) {
      setApprovalArgumentsPreview({ key, status: 'error', arguments: null });
      return;
    }
    setApprovalArgumentsPreview({ key, status: 'loading', arguments: null });
    let stale = false;
    void adapter.loadApprovalArguments(approval).then((arguments_) => {
      const current = viewRef.current?.pendingApproval;
      if (stale || !current || approvalIdentityKey(current) !== key) return;
      if (arguments_ === null) {
        setApprovalArgumentsPreview({ key, status: 'error', arguments: null });
      } else {
        setApprovalArgumentsPreview({ key, status: 'ready', arguments: arguments_ });
      }
    }, () => {
      if (!stale && viewRef.current?.pendingApproval
        && approvalIdentityKey(viewRef.current.pendingApproval) === key) {
        setApprovalArgumentsPreview({ key, status: 'error', arguments: null });
      }
    });
    return () => { stale = true; };
  }, [adapter, pendingApprovalKey]);

  const approvalArgumentsPreviewForCurrent = approvalArgumentsPreview?.key === pendingApprovalKey
    ? approvalArgumentsPreview
    : null;

  const refreshSessions = useCallback(async (): Promise<void> => {
    const matchesScope = (): boolean => {
      if (agentWorkspaceMode) return true;
      if (scope === 'workbench') return true;
      const terminals = useTerminalStore.getState();
      const terminal = terminals.sessions.find(item => item.sessionId === terminals.activeSessionId);
      return (terminal ? terminalLoginScopeKey(terminal) : null) === historyScopeKey;
    };
    if (!matchesScope()) return;
    const requestId = ++sessionListRequestRef.current;
    const canPublish = (): boolean => mountedRef.current && requestId === sessionListRequestRef.current && matchesScope();
    setSessionsLoading(true);
    setSessionsError(null);
    try {
      const scopeKey = scope === 'workbench'
        ? WORKBENCH_AI_TARGET_ID
        : historyScopeKey ?? '__no-terminal__';
      const summaries = await listAllAiSessions(
        adapter,
        { ...(terminalAgentWorkspaceMode ? {} : { scopeKey }), limit: 200 },
        canPublish,
      );
      if (summaries && canPublish()) {
        setSessions(summaries.filter(summary => belongsToAiWorkspace(summary, scope, agentWorkspaceMode, summaries)));
      }
    } catch (error) {
      if (canPublish()) {
        setSessionsError(normalizeAiSessionError(error).message);
      }
    } finally {
      if (canPublish()) {
        setSessionsLoading(false);
        setSessionsLoaded(true);
      }
    }
  }, [adapter, agentWorkspaceMode, historyScopeKey, scope]);

  const triggerRefreshSessions = useCallback((): void => {
    void refreshSessions();
  }, [refreshSessions]);

  const openSessions = useCallback((): void => {
    claimWorkspace();
    setNavigation((current) => ({ ...current, route: { kind: 'sessions' } }));
    void refreshSessions();
  }, [claimWorkspace, refreshSessions]);

  useEffect(() => {
    if (workspaceChanging || !refreshRestoredHistory.current) return;
    refreshRestoredHistory.current = false;
    void refreshSessions();
  }, [refreshSessions, workspaceChanging, workspaceScopeKey]);

  const subagentDirectoryKey = view
    ? [
        view.snapshot.value.header.parentSessionId ?? '',
        ...(view.subagents ?? []).map((subagent) => `${subagent.sessionId}:${subagent.status}`),
      ].join('\u0000')
    : '';
  useEffect(() => {
    if (!subagentDirectoryKey) return;
    void refreshSessions();
  }, [refreshSessions, subagentDirectoryKey]);

  useEffect(() => {
    if (!view || workspaceChanging) return;
    const liveSummary: AiSessionSummary = {
      ...view.summary,
      status: view.status,
      archived: view.summary.archived || view.snapshot.value.archived,
      targetId: view.summary.targetId ?? view.snapshot.value.header.target?.targetId,
    };
    if (!belongsToAiWorkspace(liveSummary, scope, agentWorkspaceMode, sessionsRef.current)) return;
    setSessions((current) => mergeSessionSummaries(current, [liveSummary]));
  }, [
    agentWorkspaceMode,
    scope,
    view?.snapshot.value.archived,
    view?.snapshot.value.header.target?.targetId,
    view?.status,
    view?.summary.archived,
    view?.summary.id,
    view?.summary.status,
    view?.summary.targetId,
    view?.summary.title,
    workspaceChanging,
  ]);

  useEffect(() => {
    if (workspaceChanging || !isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let refreshTimer: number | undefined;
    const scheduleRefresh = (): void => {
      if (disposed || refreshTimer !== undefined) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined;
        if (!disposed) void refreshSessions();
      }, 150);
    };
    void listenToAgentRuntimeSession(({ payload }) => {
      if (disposed || payload.type === 'assistant/chunk') return;
      const hasKnownPrefix = isAgentWorkspaceProjectSessionId(payload.sessionId)
        || isAgentWorkspaceTerminalSessionId(payload.sessionId)
        || isWorkbenchAskSessionId(payload.sessionId)
        || isTerminalAgentSessionId(payload.sessionId);
      if (hasKnownPrefix && !belongsToAiWorkspace({ id: payload.sessionId }, scope, agentWorkspaceMode)) {
        return;
      }
      if (
        payload.type === 'agent/status'
        || payload.type === 'session/ended'
        || payload.type === 'session/renamed'
        || payload.type === 'session/terminal_reconnected'
      ) {
        const foundInCurrent = sessionsRef.current.some(
          (summary) => summary.kind === 'agent' && summary.id === payload.sessionId,
        );
        setSessions((current) => patchSessionSummariesFromEvent(current, payload).next);
        for (const [key, visit] of workspaceVisits.current) {
          const patched = patchSessionSummariesFromEvent(visit.sessions, payload);
          if (patched.next !== visit.sessions) {
            workspaceVisits.current.set(key, { ...visit, sessions: patched.next });
          }
        }
        if (
          !foundInCurrent
          && (
            (payload.type === 'agent/status' && (payload.data.status === 'running' || payload.data.status === 'waiting'))
            || payload.type === 'session/terminal_reconnected'
          )
        ) {
          scheduleRefresh();
        }
        return;
      }
      if (payload.type === 'session/created' || payload.type === 'session/resumed') {
        scheduleRefresh();
      }
    }).then((disposeListener) => {
      if (disposed) disposeListener();
      else unlisten = disposeListener;
    }).catch(() => undefined);
    return () => {
      disposed = true;
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      unlisten?.();
    };
  }, [refreshSessions, workspaceChanging]);

  const openSession = useCallback((summary: AiSessionSummary): void => {
    if (!belongsToAiWorkspace(summary, scope, agentWorkspaceMode, sessionsRef.current)) return;
    initialPersistedRestoreRef.current = null;
    if (scope === 'terminal' && summary.targetId?.startsWith('terminal-')) {
      const boundTerminalId = summary.targetId.slice('terminal-'.length);
      const terminalStore = useTerminalStore.getState();
      const boundLiveTerminal = terminalStore.sessions.find((item) => item.sessionId === boundTerminalId);
      if (boundLiveTerminal && boundTerminalId !== activeTerminalId) {
        if (agentWorkspaceMode) {
          useAgentWorkspaceStore.getState().alignTargetForSession(boundTerminalId);
        } else {
          pendingCrossTerminalOpenRef.current = {
            workspaceKey: `agent:terminal:${boundTerminalId}`,
            summary,
          };
          terminalStore.setActiveSession(boundTerminalId);
          return;
        }
      }
    }
    claimWorkspace();
    setHistoricalContinuationError(null);
    const retainedView = viewRef.current?.summary.id === summary.id
      ? viewRef.current
      : adapter.peek?.(summary.id) ?? null;
    resetComposer(summary);
    // Selecting the current history entry is a new visit too; renew its
    // subscription even when the session ID itself has not changed.
    setSkillNavigation((generation) => generation + 1);
    setOpenedSessionId(summary.id);
    // Refreshing the visible session must not unmount its transcript/scroller.
    setView(retainedView);
    setQueueMutation(null);
    queueOperationRef.current = null;
    viewRef.current = retainedView;
    setNavigation((current) => ({
      ...current,
      route: { kind: 'conversation', sessionId: summary.id },
      returnFocus: null,
    }));
  }, [activeTerminalId, adapter, claimWorkspace, agentWorkspaceMode, resetComposer, scope]);

  const newSession = useCallback((): void => {
    initialPersistedRestoreRef.current = null;
    claimWorkspace();
    setHistoricalSources([]);
    setHistoricalContinuationError(null);
    automaticRestore.current = { ...automaticRestore.current, eligible: false };
    coldSkillSession.current = null;
    setSkillNavigation((generation) => generation + 1);
    setSkillRoot(null);
    resetComposer();
    const optOutKey = scope === 'workbench'
      ? WORKBENCH_AI_TARGET_ID
      : activeTerminalId;
    if (scope === 'terminal' && !agentWorkspaceMode && activeTerminalId) {
      useAgentPermissionStore.getState().setConversationSurface(activeTerminalId);
    }
    if (optOutKey) {
      setLocalSandboxOptOutByTerminal((prev) => {
        if (!prev[optOutKey]) return prev;
        const next = { ...prev };
        delete next[optOutKey];
        return next;
      });
    }
    setOpenedSessionId(null);
    setView(null);
    setQueueMutation(null);
    queueOperationRef.current = null;
    viewRef.current = null;
    setNavigation((current) => ({
      ...current,
      route: { kind: 'conversation', sessionId: null },
      returnFocus: null,
    }));
  }, [scope, agentWorkspaceMode, activeTerminalId, claimWorkspace, resetComposer]);

  const startHistoricalContinuation = useCallback((content: string, includeImages = true): void => {
    const message = content.trim();
    const hasImages = includeImages && Boolean(imageDraft.draft?.images.length);
    const current = viewRef.current;
    const terminalState = useTerminalStore.getState();
    const terminalNow = terminalState.sessions.find((session) => session.sessionId === (agentWorkspaceMode ? useAgentWorkspaceStore.getState().targetSessionId : terminalState.activeSessionId));
    if ((!message && !hasImages) || historicalContinuationPendingRef.current
      || imageDraft.busy || (hasImages && imageDraft.locked)
      || terminalNow?.sessionId !== activeTerminal?.sessionId || !provider
      || current?.snapshot.kind !== 'agent'
      || !canContinueHistoricalConversation(current.snapshot.value, terminalNow)) return;
    let imageProvider: AiProviderConfig | undefined;
    if (hasImages) {
      try {
        imageProvider = defaultProviderConfig();
      } catch (error) {
        imageDraft.reportError(String(error));
        return;
      }
    }
    // The prior transcript is context, not the new task. In particular, do not
    // carry its goal into the new session's success criteria.
    const abort = new AbortController();
    historicalContinuationAbortRef.current = abort;
    const onAbort = (): void => {
      if (historicalContinuationAbortRef.current === abort) {
        historicalContinuationAbortRef.current = null;
        historicalContinuationPendingRef.current = false;
        if (mountedRef.current) setHistoricalContinuationBusy(false);
      }
    };
    abort.signal.addEventListener('abort', onAbort, { once: true });
    historicalContinuationPendingRef.current = true;
    setHistoricalContinuationBusy(true);
    setHistoricalContinuationError(null);
    const context = submissionContextRef.current;
    const isStillActive = (): boolean => !abort.signal.aborted
      && mountedRef.current
      && submissionContextRef.current === context
      && viewRef.current?.summary.id === current.summary.id;
    void (async () => {
      if (hasImages && imageProvider) {
        try {
          await loadResolvedModel(imageProvider);
          if (!isStillActive()) return;
          requireVision(imageProvider);
        } catch (error) {
          if (isStillActive()) {
            imageDraft.reportError(String(error));
          }
          return;
        }
      }
      const input = await createInputWithFrozenTargetRoot(hasImages ? content : message);
      if (!isStillActive()) return;
      const created = await adapter.create({
        ...input,
        request: {
          ...input.request,
          continuedFromSessionId: current.summary.id,
        },
      });
      if (!isStillActive()) return;
      let detached: import('@/lib/ai/image-drafts').ImageDraft | null = null;
      if (hasImages && imageProvider) {
        const opId = operationId();
        detached = await imageDraft.detach(async () => ({
          id: opId,
          sessionId: created.summary.id,
          mode: 'start',
        }), {
          text: content,
          originOwner: navigationDraftKey(created.summary.id),
        });
        if (!detached?.operation) return;
        if (!isStillActive()) {
          void restoreCancelledImageDraft(detached, {
            editorOwner: navigationDraftKey(current.summary.id),
          }).catch(() => undefined);
          return;
        }
      }
      const latestDraft = composerRef.current.draft;
      openSession(created.summary);
      viewRef.current = created;
      setView(created);
      const sourceId = current.snapshot.value.header.continuedFromSessionId;
      const inherited = sourceId && historicalSources[historicalSources.length - 1]?.summary.id === sourceId
        ? historicalSources : [];
      setHistoricalSources([...inherited, current]);
      useAiDraftStore.getState().saveDraft(navigationDraftKey(current.summary.id), '');
      if (detached?.operation && imageProvider) {
        if (latestDraft !== detached.text) dispatch({ type: 'draft.changed', value: latestDraft });
        const terminalContext = captureTerminalContext(imageProvider, created.summary.id);
        const op = detached.operation;
        submissionInputs.current.set(op.id, {
          clientOperationId: op.id,
          mode: op.mode,
          content: detached.text,
          images: detached.images,
          provider: imageProvider,
          terminalContext,
          queued: false,
        });
        dispatch({
          type: 'submit.requested',
          gesture: 'primary',
          accelerated: false,
          content: detached.text,
          hasImages: true,
          clientOperationId: op.id,
          now: now(),
          hasProvider: true,
          canCreateSession: true,
        });
        return;
      }
      if (latestDraft !== content) dispatch({ type: 'draft.changed', value: latestDraft });
      dispatch({ type: 'submit.requested', gesture: 'primary', accelerated: false,
        content: message, clientOperationId: operationId(),
        now: now(), hasProvider: true, canCreateSession: true });
    })().catch((error: unknown) => {
      if (!abort.signal.aborted && mountedRef.current && submissionContextRef.current === context) {
        setHistoricalContinuationError(normalizeAiSessionError(error).message);
      }
    }).finally(() => {
      abort.signal.removeEventListener('abort', onAbort);
      if (historicalContinuationAbortRef.current === abort) {
        historicalContinuationAbortRef.current = null;
        historicalContinuationPendingRef.current = false;
        if (mountedRef.current) setHistoricalContinuationBusy(false);
      }
    });
  }, [activeTerminal?.sessionId, adapter, captureTerminalContext, createInputWithFrozenTargetRoot, defaultProviderConfig, dispatch, agentWorkspaceMode,
    historicalSources, imageDraft, navigationDraftKey, now, openSession, operationId, provider, submissionInputs]);

  const forgetSessionVisits = useCallback((sessionId: string): void => {
    submissionMemory.forgetClosedSession(sessionId);
    const permissions = useAgentPermissionStore.getState();
    for (const [terminalId, conversation] of Object.entries(permissions.conversationSurfaces)) {
      if (conversation?.agentSessionId === sessionId) permissions.setConversationSurface(terminalId);
    }
    for (const [key, visit] of workspaceVisits.current) {
      const restoredSessionId = submissionMemory.stateFor(visit.context)?.sessionId ?? visit.summary?.id;
      if (restoredSessionId === sessionId) workspaceVisits.current.delete(key);
      else workspaceVisits.current.set(key, { ...visit, sessions: visit.sessions.filter(session => session.id !== sessionId) });
    }
  }, [submissionMemory]);

  useEffect(() => {
    const onSessionDeleted = (event: Event): void => {
      const sessionId = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (!sessionId) return;
      adapter.evict?.(sessionId);
      forgetSessionVisits(sessionId);
      useSessionSandboxDomainsStore.getState().clearSessionDomains(sessionId);
      useSandboxSessionTitleStore.getState().removeSessionTitle(sessionId);
      delete scrollAnchorsRef.current[sessionRouteKey('agent', sessionId)];
      setSessions((current) => current.filter((session) => session.id !== sessionId));
      if (agentWorkspaceMode && useAgentWorkspaceStore.getState().conversationSessionId === sessionId) {
        useAgentWorkspaceStore.getState().setConversation(null);
      }
      if (viewRef.current?.summary.id === sessionId || openedSessionId === sessionId) newSession();
      useAiDraftStore.getState().saveDraft(sessionRouteKey('agent', sessionId), '');
    };
    window.addEventListener('shellspan:ai-session-deleted', onSessionDeleted);
    return () => window.removeEventListener('shellspan:ai-session-deleted', onSessionDeleted);
  }, [adapter, forgetSessionVisits, newSession, openedSessionId]);

  const pendingOpenSessionId = useAiPanelStore((state) => state.pendingOpenSessionId);
  const inFlightOpenIdsRef = useRef(new Set<string>());
  const lastHandledPendingOpenRef = useRef<string | null>(null);
  const lastAppliedPrefillRef = useRef<string | null>(null);
  const openSessionById = useCallback((sessionId: string, aliveRef: { current: boolean }): void => {
    if (!sessionId || inFlightOpenIdsRef.current.has(sessionId)) return;
    const hasKnownPrefix = isAgentWorkspaceProjectSessionId(sessionId)
      || isAgentWorkspaceTerminalSessionId(sessionId)
      || isWorkbenchAskSessionId(sessionId)
      || isTerminalAgentSessionId(sessionId);
    if (hasKnownPrefix && !belongsToAiWorkspace({ id: sessionId }, scope, agentWorkspaceMode)) {
      return;
    }
    if (viewRef.current?.summary.id === sessionId) {
      useAiPanelStore.getState().consumePendingOpenSession(sessionId);
      return;
    }
    const cached = sessionsRef.current.find((session) => session.id === sessionId);
    if (cached) {
      if (!belongsToAiWorkspace(cached, scope, agentWorkspaceMode, sessionsRef.current)) return;
      useAiPanelStore.getState().consumePendingOpenSession(sessionId);
      openSession(cached);
      return;
    }
    if (!hasKnownPrefix && !active) return;
    inFlightOpenIdsRef.current.add(sessionId);
    void adapter.open(sessionId).then((loaded) => {
      if (!aliveRef.current) return;
      const summary = loaded.summary;
      const nextSessions = sessionsRef.current.some((item) => item.id === summary.id)
        ? sessionsRef.current
        : [summary, ...sessionsRef.current];
      if (!belongsToAiWorkspace(summary, scope, agentWorkspaceMode, nextSessions)) return;
      useAiPanelStore.getState().consumePendingOpenSession(sessionId);
      setSessions(nextSessions);
      openSession(summary);
    }).catch(() => {
      if (hasKnownPrefix || active) {
        useAiPanelStore.getState().consumePendingOpenSession(sessionId);
      }
    }).finally(() => {
      inFlightOpenIdsRef.current.delete(sessionId);
    });
  }, [active, adapter, agentWorkspaceMode, openSession, scope]);

  useEffect(() => {
    if (!pendingOpenSessionId) return;
    const aliveRef = { current: true };
    lastHandledPendingOpenRef.current = pendingOpenSessionId;
    openSessionById(pendingOpenSessionId, aliveRef);
    return () => { aliveRef.current = false; };
  }, [openSessionById, pendingOpenSessionId]);

  useEffect(() => {
    const aliveRef = { current: true };
    const onOpenAgentSession = (event: Event): void => {
      const sessionId = (event as CustomEvent<OpenAgentSessionEventDetail>).detail?.sessionId;
      if (!sessionId) return;
      if (sessionId === lastHandledPendingOpenRef.current) {
        lastHandledPendingOpenRef.current = null;
        return;
      }
      openSessionById(sessionId, aliveRef);
    };
    window.addEventListener(OPEN_AGENT_SESSION_EVENT, onOpenAgentSession);
    const applyPrefillPrompt = (rawPrompt: string | undefined): void => {
      const prompt = rawPrompt?.trim();
      if (!prompt) return;
      claimWorkspace();
      dispatch({ type: 'draft.changed', value: prompt });
    };
    if (active) {
      const pendingPrompt = consumePendingPrefillPrompt();
      if (pendingPrompt) {
        lastAppliedPrefillRef.current = pendingPrompt.prompt.trim();
        applyPrefillPrompt(pendingPrompt.prompt);
      }
    }
    const onPrefillPrompt = (event: Event): void => {
      if (!active) return;
      const pending = consumePendingPrefillPrompt();
      const rawPrompt = pending?.prompt ?? (event as CustomEvent<PrefillAgentPromptEventDetail>).detail?.prompt;
      const trimmed = rawPrompt?.trim();
      if (!pending && trimmed && lastAppliedPrefillRef.current === trimmed) {
        lastAppliedPrefillRef.current = null;
        return;
      }
      lastAppliedPrefillRef.current = null;
      applyPrefillPrompt(rawPrompt);
    };
    window.addEventListener(PREFILL_AGENT_PROMPT_EVENT, onPrefillPrompt);
    return () => {
      aliveRef.current = false;
      window.removeEventListener(OPEN_AGENT_SESSION_EVENT, onOpenAgentSession);
      window.removeEventListener(PREFILL_AGENT_PROMPT_EVENT, onPrefillPrompt);
    };
  }, [active, claimWorkspace, dispatch, openSessionById]);

  const archiveSession = useCallback((summary: AiSessionSummary): void => {
    if (archivePendingRef.current || summary.archived) return;
    const current = viewRef.current?.summary.id === summary.id
      ? viewRef.current.summary
      : sessions.find(session => session.id === summary.id) ?? summary;
    setSessionsError(null);
    if (current.status === 'running' || current.status === 'waiting') {
      setSessionsError(t('ai.workspace.sessions.archiveBusy'));
      return;
    }
    archivePendingRef.current = true;
    setArchivingSessionId(summary.id);
    void adapter.archive(summary.id).then(
      () => {
        forgetSessionVisits(summary.id);
        if (viewRef.current?.summary.id === summary.id) newSession();
        void refreshSessions();
      },
      async (error: unknown) => {
        const message = sessionArchiveErrorMessage(error, t);
        await refreshSessions();
        if (mountedRef.current) setSessionsError(message);
      },
    ).finally(() => {
      archivePendingRef.current = false;
      if (mountedRef.current) setArchivingSessionId(null);
    });
  }, [adapter, forgetSessionVisits, newSession, refreshSessions, sessions, t]);

  const deleteSession = useCallback((summary: AiSessionSummary): void => {
    if (deletePendingRef.current || !summary.archived) return;
    deletePendingRef.current = true;
    setDeletingSessionId(summary.id);
    setSessionsError(null);
    void adapter.delete(summary.id).then(
      () => {
        forgetSessionVisits(summary.id);
        useSessionSandboxDomainsStore.getState().clearSessionDomains(summary.id);
        setSessions((current) => current.filter((session) => session.id !== summary.id));
        if (viewRef.current?.summary.id === summary.id) newSession();
        void refreshSessions();
      },
      async () => {
        await refreshSessions();
        if (mountedRef.current) setSessionsError(t('ai.workspace.sessions.deleteFailed'));
      },
    ).finally(() => {
      deletePendingRef.current = false;
      if (mountedRef.current) setDeletingSessionId(null);
    });
  }, [adapter, forgetSessionVisits, newSession, refreshSessions, t]);

  const executeQueueMutation = useCallback(async (
    intent: AgentInboxMutation,
    retry = false,
    callbacks?: {
      readonly onCommitted?: () => Promise<boolean> | boolean | void;
      readonly onCommittedAway?: () => void;
    },
  ): Promise<boolean> => {
    // React state alone cannot guard two clicks within the same render.
    if (queueOperationRef.current?.pending) return false;
    const previousOperation = retry ? queueOperationRef.current : null;
    if (!retry) queueOperationRef.current = null;
    const current = viewRef.current;
    const previous = previousOperation?.input;
    const onCommitted = callbacks?.onCommitted ?? previousOperation?.onCommitted;
    const onCommittedAway = callbacks?.onCommittedAway ?? previousOperation?.onCommittedAway;
    if (current?.summary.kind !== 'agent' || current.revision == null) {
      setQueueMutation({ intent, status: 'failed', error: t('ai.workspace.queue.errorUnavailable'), conflict: false });
      return false;
    }
    if (previous && previous.sessionId !== current.summary.id) return false;
    if (previous && current.committedOperationIds?.includes(previous.clientOperationId)) {
      queueOperationRef.current = null;
      setQueueMutation(null);
      await onCommitted?.();
      return true;
    }
    // A retry must reach the durable receipt lookup even if the item has since
    // been consumed. New requests can be rejected immediately from the view.
    const terminal = ['completed', 'failed', 'cancelled'].includes(current.status);
    const steerable = intent.type !== 'steer' || (current.status === 'running'
      && current.inbox.some((item) => item.id === intent.itemId && item.state === 'queued'
        && item.source === 'user' && item.lane === 'nextTurn'));
    const resumingFailure = intent.type === 'resume' && current.status === 'failed';
    if (!previous && (current.summary.archived || (!resumingFailure && (current.snapshot.value.ended || terminal)) || !steerable)) {
      setQueueMutation({ intent, status: 'failed', error: t('ai.workspace.queue.errorNotActionable'), conflict: false });
      return false;
    }
    const input: AiInboxMutationInput = {
      ...intent,
      sessionId: current.summary.id,
      expectedRevision: current.revision,
      clientOperationId: previous?.clientOperationId ?? operationId(),
    };
    const operation = { input, pending: true, onCommitted, onCommittedAway };
    queueOperationRef.current = operation;
    const isCurrent = (): boolean => mountedRef.current && queueOperationRef.current === operation
      && viewRef.current?.summary.id === input.sessionId;
    setQueueMutation(failure => retry && failure?.status === 'failed'
      ? { ...failure, status: 'retrying' }
      : { intent, status: 'pending', error: null, conflict: false });
    return adapter.mutateInbox(input).then(
      async () => {
        if (!isCurrent()) {
          operation.onCommittedAway?.();
          return false;
        }
        queueOperationRef.current = null;
        setQueueMutation(null);
        await operation.onCommitted?.();
        return true;
      },
      async (error: unknown) => {
        const normalized = normalizeAiSessionError(error);
        if (normalized.kind === 'conflict' && isCurrent()) {
          try {
            const refreshed = await adapter.refresh(input.sessionId);
            if (isCurrent()) {
              viewRef.current = refreshed;
              setView(refreshed);
            }
          } catch {
            // Keep the recognizable conflict; retry remains available.
          }
        }
        if (!isCurrent()) return false;
        if (viewRef.current?.committedOperationIds?.includes(input.clientOperationId)) {
          queueOperationRef.current = null;
          setQueueMutation(null);
          await operation.onCommitted?.();
          return true;
        }
        operation.pending = false;
        setQueueMutation({ intent, status: 'failed', error: normalized.message, conflict: normalized.kind === 'conflict' });
        return false;
      },
    );
  }, [adapter, operationId, t]);

  const renameSession = useCallback((summary: AiSessionSummary, rawTitle: string): void => {
    if (renamePendingRef.current) return;
    const title = rawTitle.trim();
    if (!title) {
      setRenameError(t('ai.workspace.sessions.renameRequired'));
      return;
    }
    renamePendingRef.current = true;
    setRenamingSessionId(summary.id);
    setRenameError(null);
    void (async () => {
      try {
        let revision = summary.revision;
        if (revision === null || revision === undefined) {
          revision = (await adapter.refresh(summary.id)).revision;
        }
        if (revision === null || revision === undefined) {
          throw new Error(t('ai.workspace.sessions.renameRevisionUnavailable'));
        }
        await adapter.rename({
          sessionId: summary.id,
          expectedRevision: revision,
          clientOperationId: operationId(),
          title,
        });
        await refreshSessions();
      } catch (error) {
        const normalized = normalizeAiSessionError(error);
        if (normalized.kind === 'conflict') {
          try {
            await adapter.refresh(summary.id);
            await refreshSessions();
          } catch {
            // The committed list refresh can be retried from the rename dialog.
          }
        }
        if (mountedRef.current) setRenameError(normalized.message);
      } finally {
        renamePendingRef.current = false;
        if (mountedRef.current) setRenamingSessionId(null);
      }
    })();
  }, [adapter, operationId, refreshSessions, t]);

  const back = useCallback((): void => {
    setNavigation((current) => {
      if (current.route.kind === 'sessions') {
        return {
          ...current,
          route: { kind: 'conversation', sessionId: viewRef.current?.summary.id ?? null },
        };
      }
      if (current.route.kind === 'artifactDetails') {
        return {
          ...current,
          route: { kind: 'conversation', sessionId: viewRef.current?.summary.id ?? current.route.sessionId },
        };
      }
      return current;
    });
  }, []);

  const openStoredToolOutput = useCallback((node: AiConversationNodeOf<'tool'>, artifactId: string): void => {
    setNavigation((current) => ({
      ...current,
      route: { kind: 'artifactDetails', sessionId: node.sessionId, artifactId, sourceToolKey: node.key },
      returnFocus: { sessionId: node.sessionId, nodeKey: node.key },
    }));
  }, []);

  const openArtifactDetails = useCallback((node: AiConversationNodeOf<'artifact'>): void => {
    setNavigation((current) => ({
      ...current,
      route: { kind: 'artifactDetails', sessionId: node.sessionId, artifactId: node.artifactId },
      returnFocus: { sessionId: node.sessionId, nodeKey: node.key },
    }));
  }, []);

  const saveScrollAnchor = useCallback((anchor: AiScrollAnchor): void => {
    const session = viewRef.current?.summary;
    if (!session) return;
    const key = sessionRouteKey(session.kind, session.id);
    // Reading position is navigation bookkeeping, not rendered UI state.
    scrollAnchorsRef.current[key] = anchor;
  }, []);

  const decideApproval = useCallback((
    decision: 'approve' | 'reject',
    reason?: string,
    allowOptions?: { readonly allowForSession?: boolean; readonly allowForHost?: boolean },
  ): void => {
    const approval = viewRef.current?.pendingApproval;
    if (!approval) return;
    const request = approvalGuard.begin(submissionContextRef.current, approvalIdentityKey(approval), decision);
    if (!request) return;
    setApprovalDecision(decision);
    setApprovalError(null);
    const failed = (error: unknown): void => {
      const current = viewRef.current?.pendingApproval;
      if (!mountedRef.current || !approvalGuard.fail(request, submissionContextRef.current,
        current ? approvalIdentityKey(current) : null)) return;
      setApprovalDecision(null);
      setApprovalError(normalizeAiSessionError(error).message);
    };
    try {
      const trimmedReason = reason?.trim();
      const operation = decision === 'approve'
        ? adapter.approve({
          ...approval,
          ...(allowOptions?.allowForSession ? { allowForSession: true } : {}),
          ...(allowOptions?.allowForHost ? { allowForHost: true } : {}),
        })
        : adapter.reject(trimmedReason ? { ...approval, rejectionReason: trimmedReason } : approval);
      void operation.catch(failed);
    } catch (error) {
      failed(error);
    }
  }, [adapter, approvalGuard]);

  const loadingOlderRef = useRef<string | null>(null);
  const loadOlder = useCallback((): void => {
    const initial = viewRef.current;
    if (!initial?.canLoadOlder || loadingOlderRef.current === initial.summary.id) return;
    const sessionId = initial.summary.id;
    loadingOlderRef.current = sessionId;
    setLoadingOlder(true);
    const firstSeq = initial.nodes[0]?.firstSeq ?? 0;
    void adapter.loadOlder(sessionId, String(firstSeq)).then(
      (older) => {
        const latest = viewRef.current;
        if (!mountedRef.current || older.length === 0 || latest?.summary.id !== sessionId) return;
        const keys = new Set(latest.nodes.map((node) => node.key));
        const next = { ...latest, nodes: [...older.filter((node) => !keys.has(node.key)), ...latest.nodes] };
        viewRef.current = next;
        setView(next);
      },
      (error: unknown) => {
        if (mountedRef.current && viewRef.current?.summary.id === sessionId) {
          dispatch({ type: 'error.reported', error: normalizeAiSessionError(error) });
        }
      },
    ).finally(() => {
      if (loadingOlderRef.current === sessionId) {
        loadingOlderRef.current = null;
        if (mountedRef.current) setLoadingOlder(false);
      }
    });
  }, [adapter, dispatch]);

  const loadArtifact = useCallback<AiSessionAdapter['loadArtifact']>((sessionId, artifactId, maxBytes) => (
    adapter.loadArtifact(sessionId, artifactId, maxBytes)
  ), [adapter]);

  const terminalInsertions = useAiDraftStore(state => state.terminalInsertions);
  useEffect(() => {
    if (composer.lastError?.message === 'TERMINAL_AGENT_CONFLICT'
      && (isSubagent || terminalConflict || !terminalOccupancy || terminalOwnedByCurrentSession)) {
      dispatch({ type: 'error.dismissed' });
    }
  }, [composer.lastError, dispatch, isSubagent, terminalConflict, terminalOccupancy, terminalOwnedByCurrentSession]);
  const taskRequest = useTerminalTaskNavigation(state => state.request);
  useEffect(() => {
    if (!taskRequest || scope !== 'terminal' || workspaceChanging
      || taskRequest.workspace !== (agentWorkspaceMode ? 'agentWorkspace' : 'terminal')
      || taskRequest.terminalSessionId !== activeTerminalId) return;
    let alive = true;
    const navigationContext = submissionContextRef.current;
    const isCurrentTaskRequest = (): boolean => alive
      && useTerminalTaskNavigation.getState().request === taskRequest
      && submissionContextRef.current === navigationContext;
    void (async () => {
      let next = await adapter.open(taskRequest.agentSessionId);
      const visited = new Set<string>();
      while (next.summary.parentSessionId) {
        if (!isCurrentTaskRequest()) return;
        if (visited.has(next.summary.id)) throw new Error('Agent task ancestry contains a cycle');
        visited.add(next.summary.id);
        next = await adapter.open(next.summary.parentSessionId);
      }
      if (!isCurrentTaskRequest()) return;
      openSession(next.summary);
      useTerminalTaskNavigation.getState().setRequest(null);
    })().catch(() => {
      if (!isCurrentTaskRequest()) return;
      useTerminalTaskNavigation.getState().setRequest(null);
      toast.error(t('terminal.occupancy.openFailed'));
    }).finally(() => {
      if (alive && useTerminalTaskNavigation.getState().request === taskRequest
        && submissionContextRef.current !== navigationContext) {
        useTerminalTaskNavigation.getState().setRequest(null);
      }
    });
    return () => { alive = false; };
  }, [activeTerminalId, adapter, agentWorkspaceMode, openSession, scope, taskRequest, workspaceChanging]);
  useEffect(() => {
    if (workspaceChanging || !active) return;
    let owner: string | undefined;
    if (projectAgentWorkspaceMode) {
      if (terminalInsertions['agent-workspace-project']) owner = 'agent-workspace-project';
    } else if (scope === 'terminal') {
      const prefix = agentWorkspaceMode ? 'agentWorkspace' : 'terminal';
      const candidateKeys = [
        ...(activeTerminalId ? [activeTerminalId, ...predecessorTerminalIds].map((id) => `${prefix}:${id}`) : []),
        ...(agentWorkspaceMode ? ['agent-workspace-terminal'] : []),
      ];
      owner = candidateKeys.find((key) => Boolean(terminalInsertions[key]));
    }
    if (!owner) return;
    const text = useAiDraftStore.getState().takeTerminalText(owner);
    if (!text) return;
    claimWorkspace();
    dispatch({ type: 'draft.changed', value: [composerRef.current.draft, text].filter(Boolean).join('\n\n') });
    requestAnimationFrame(() => document.dispatchEvent(new Event('shellspan:focus-ai-composer')));
  }, [active, activeTerminalId, claimWorkspace, dispatch, agentWorkspaceMode, predecessorTerminalIds, projectAgentWorkspaceMode, scope, terminalInsertions, workspaceChanging]);

  const retrySync = async (): Promise<void> => {
    if (retrySyncPendingRef.current) return;
    const existingSessionId = viewRef.current?.summary.id;
    const sessionId = existingSessionId ?? openedSessionId;
    const context = submissionContextRef.current;
    if (!sessionId) return;
    retrySyncPendingRef.current = true;
    try {
      const refreshed = existingSessionId
        ? await (adapter.retrySync ? adapter.retrySync(sessionId) : adapter.refresh(sessionId))
        : await adapter.open(sessionId);
      if (
        mountedRef.current
        && submissionContextRef.current === context
        && (existingSessionId ? viewRef.current?.summary.id === sessionId : openedSessionId === sessionId)
      ) {
        setOpenFailedSessionId(null);
        viewRef.current = refreshed;
        setView(refreshed);
      }
    } catch (error) {
      // Stream failures remain in the persistent synchronization notice.
      if (mountedRef.current && submissionContextRef.current === context && !viewRef.current?.syncError) {
        dispatch({ type: 'error.reported', error: normalizeAiSessionError(error) });
      }
    } finally {
      retrySyncPendingRef.current = false;
    }
  };

  const wakeRetry = useCallback(() => {
    const current = viewRef.current;
    const context = submissionContextRef.current;
    if (!current || current.status !== 'waiting' || current.statusReason !== 'waitingForNetwork'
      || readOnlySession || historicalTargetUnavailable
      || wakeRetryPending.current || !adapter.wakeRetry) return;
    const sessionId = current.summary.id;
    wakeRetryPending.current = true;
    setWakingRetrySession(sessionId);
    void adapter.wakeRetry(sessionId).catch(error => {
      if (mountedRef.current && submissionContextRef.current === context) {
        toast.error(aiErrorMessage(normalizeAiSessionError(error).message, t));
      }
    }).finally(() => {
      wakeRetryPending.current = false;
      if (mountedRef.current) setWakingRetrySession(null);
    });
  }, [adapter, historicalTargetUnavailable, readOnlySession, t]);

  const triggerCompactSession = useCallback((): boolean => {
    const current = viewRef.current;
    const context = submissionContextRef.current;
    if (!current || !adapter.compactSession) {
      toast.info(t('ai.workspace.contextUsage.compactUnavailable'), { id: 'ai-compact-unavailable' });
      return false;
    }
    if (readOnlySession || historicalTargetUnavailable || current.snapshot.value.header.subagent) {
      toast.info(t('ai.error.compactRequiresIdleSession'), { id: `ai-compact-unavailable:${current.summary.id}` });
      return false;
    }
    if (current.status !== 'idle' || current.snapshot.value.ended || current.summary.archived) {
      toast.info(t('ai.error.compactRequiresIdleSession'), { id: `ai-compact-busy:${current.summary.id}` });
      return false;
    }
    const sessionId = current.summary.id;
    if (compactPendingSessions.current.has(sessionId)) {
      toast.info(t('ai.error.compactRequiresIdleSession'), { id: `ai-compact-busy:${sessionId}` });
      return false;
    }
    compactPendingSessions.current.add(sessionId);
    setCompactingSessions((previous) => {
      const next = new Set(previous);
      next.add(sessionId);
      return next;
    });
    void adapter.compactSession(sessionId).then((updated) => {
      if (!mountedRef.current || submissionContextRef.current !== context || viewRef.current?.summary.id !== sessionId) return;
      viewRef.current = updated;
      setView(updated);
      toast.success(t('ai.workspace.contextUsage.compactedToast'), { id: `ai-compact-ok:${sessionId}` });
    }).catch((error: unknown) => {
      if (mountedRef.current && submissionContextRef.current === context) {
        toast.error(aiErrorMessage(normalizeAiSessionError(error).message, t), { id: `ai-compact-err:${sessionId}` });
      }
    }).finally(() => {
      compactPendingSessions.current.delete(sessionId);
      if (mountedRef.current) {
        setCompactingSessions((previous) => {
          if (!previous.has(sessionId)) return previous;
          const next = new Set(previous);
          next.delete(sessionId);
          return next;
        });
      }
    });
    return true;
  }, [adapter, historicalTargetUnavailable, readOnlySession, t]);

  const compactSession = useCallback((): void => {
    void triggerCompactSession();
  }, [triggerCompactSession]);

  const cancelRewind = useCallback((): void => {
    rewindRequestNonceRef.current += 1;
    setRewindState({
      open: false,
      sessionId: null,
      targetMessageId: null,
      loading: false,
      submitting: false,
      error: null,
      preview: null,
    });
  }, []);

  const requestRewind = useCallback((node: import('@/lib/ai/conversation-node').AiConversationNodeOf<'userMessage'>): void => {
    const current = viewRef.current;
    if (!current || !adapter.previewRewind || !adapter.rewindSession) {
      toast.info(t('ai.workspace.rewind.unavailable'), { id: 'ai-rewind-unavailable' });
      return;
    }
    if (readOnlySession || historicalTargetUnavailable || current.snapshot.value.header.subagent
      || current.snapshot.value.ended || current.summary.archived) {
      toast.info(t('ai.workspace.rewind.unavailable'), { id: `ai-rewind-unavailable:${current.summary.id}` });
      return;
    }
    if (current.status !== 'idle') {
      toast.info(t('ai.workspace.rewind.disabledRunning'), { id: `ai-rewind-running:${current.summary.id}` });
      return;
    }
    if (compactPendingSessions.current.has(current.summary.id)) {
      toast.info(t('ai.workspace.rewind.disabledBusy'), { id: `ai-rewind-busy:${current.summary.id}` });
      return;
    }
    const sessionId = current.summary.id;
    const nonce = ++rewindRequestNonceRef.current;
    setRewindState({
      open: true,
      sessionId,
      targetMessageId: node.messageId,
      loading: true,
      submitting: false,
      error: null,
      preview: null,
    });
    void adapter.previewRewind(sessionId, node.messageId).then((preview) => {
      if (!mountedRef.current || rewindRequestNonceRef.current !== nonce) return;
      setRewindState({
        open: true,
        sessionId,
        targetMessageId: node.messageId,
        loading: false,
        submitting: false,
        error: null,
        preview,
      });
    }).catch((error: unknown) => {
      if (!mountedRef.current || rewindRequestNonceRef.current !== nonce) return;
      setRewindState({
        open: true,
        sessionId,
        targetMessageId: node.messageId,
        loading: false,
        submitting: false,
        error: aiErrorMessage(normalizeAiSessionError(error).message, t),
        preview: null,
      });
    });
  }, [adapter, historicalTargetUnavailable, readOnlySession, t]);

  const confirmRewind = useCallback((rollbackFiles: boolean): void => {
    const { sessionId, targetMessageId, preview, submitting } = rewindState;
    if (!sessionId || !targetMessageId || !preview || submitting || !adapter.rewindSession) return;
    const context = submissionContextRef.current;
    const nonce = rewindRequestNonceRef.current;
    setRewindState(prev => ({ ...prev, submitting: true, error: null }));
    void (async () => {
      let recalledImages: AgentImageUpload[] = [];
      let imageRecallFailed = false;
      if (preview.restorableDraft.images?.length) {
        try {
          recalledImages = await Promise.all(preview.restorableDraft.images.map(async (image: AgentImageRef) => {
            const url = await invokeAgentImagePreview({ sessionId, sha256: image.sha256 });
            const comma = url.indexOf(',');
            if (comma < 0) throw new Error('IMAGE_DECODE_FAILED');
            return { mediaType: image.mediaType, data: url.slice(comma + 1), name: image.name };
          }));
        } catch (error) {
          imageRecallFailed = true;
          if (mountedRef.current && rewindRequestNonceRef.current === nonce) {
            toast.error(t(imageErrorKey(String(error))));
          }
          recalledImages = [];
        }
      }
      const { view: updated, result } = await adapter.rewindSession!(sessionId, targetMessageId, rollbackFiles);
      if (!mountedRef.current || submissionContextRef.current !== context || viewRef.current?.summary.id !== sessionId) return;
      viewRef.current = updated;
      setView(updated);
      claimWorkspace();
      dispatch({ type: 'draft.changed', value: result.restoredDraft.content });
      useAiDraftStore.getState().saveDraft(navigationDraftKey(sessionId), result.restoredDraft.content);
      if (!imageRecallFailed && !imageDraft.busy && !imageDraft.locked && (recalledImages.length > 0 || imageDraft.draft?.images?.length)) {
        await imageDraft.replace(recalledImages, result.restoredDraft.content);
      }
      cancelRewind();
      requestAnimationFrame(() => document.dispatchEvent(new Event('shellspan:focus-ai-composer')));
      const restoredCount = result.fileRollback?.restoredCount ?? 0;
      const skippedCount = result.skippedConflictPaths.length;
      if (skippedCount > 0) {
        toast.warning(
          t('ai.workspace.rewind.partialFilesToast', { restored: restoredCount, skipped: skippedCount }),
          { id: `ai-rewind-partial:${result.rewindId}` },
        );
      } else {
        toast.success(
          restoredCount > 0
            ? t('ai.workspace.rewind.successWithFilesToast', { count: restoredCount })
            : t('ai.workspace.rewind.successToast'),
          { id: `ai-rewind-ok:${result.rewindId}` },
        );
      }
    })().catch((error: unknown) => {
      if (!mountedRef.current || rewindRequestNonceRef.current !== nonce) return;
      const message = aiErrorMessage(normalizeAiSessionError(error).message, t);
      setRewindState(prev => ({ ...prev, submitting: false, error: message }));
    });
  }, [adapter, cancelRewind, claimWorkspace, dispatch, imageDraft, navigationDraftKey, rewindState, t]);

  const canRewindSession = Boolean(
    view
    && adapter.previewRewind
    && adapter.rewindSession
    && !readOnlySession
    && !historicalTargetUnavailable
    && !view.snapshot.value.header.subagent
    && !view.snapshot.value.ended
    && !view.summary.archived
    && view.status === 'idle'
    && !compactingSessions.has(view.summary.id),
  );
  const rewindDisabledReason = !view ? undefined
    : view.status !== 'idle' ? t('ai.workspace.rewind.disabledRunning')
    : compactingSessions.has(view.summary.id) ? t('ai.workspace.rewind.disabledBusy')
    : undefined;

  const waitingForNetworkSessionId = view?.status === 'waiting' && view.statusReason === 'waitingForNetwork'
    ? view.summary.id
    : null;
  useEffect(() => {
    if (!waitingForNetworkSessionId || !adapter.wakeRetry) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const handleOnline = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        if (viewRef.current?.summary.id === waitingForNetworkSessionId) {
          wakeRetry();
        }
      }, 300);
    };
    window.addEventListener('online', handleOnline);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener('online', handleOnline);
    };
  }, [adapter, wakeRetry, waitingForNetworkSessionId]);

  return {
    submissionContext: submissionContextRef.current,
    imageDraft: {
      ...imageDraft,
      busy: imageDraft.busy || historicalContinuationBusy,
      add: files => {
        if (historicalContinuationPendingRef.current) return Promise.resolve();
        claimWorkspace();
        return imageDraft.add(files);
      },
      remove: index => {
        if (historicalContinuationPendingRef.current) return Promise.resolve();
        claimWorkspace();
        return imageDraft.remove(index);
      },
      cancel: () => {
        historicalContinuationAbortRef.current?.abort();
        claimWorkspace();
        return imageDraft.cancel();
      },
    },
    listFileReferences,
    listProjectDirectories,
    listSkills,
    projectTargetLabel: (() => {
      const target = visibleView?.snapshot.kind === 'agent' ? visibleView.snapshot.value.header.target : null;
      if (target) return `${target.label ?? target.targetId} (${target.kind === 'local' ? 'local' : `${target.username}@${target.host}:${target.port}`}) · ${target.kind === 'local' ? target.cwd ?? '' : target.rootPath ?? ''}`;
      if (scope === 'workbench') {
        if (projectAgentWorkspaceMode && workbenchSelectedProjectKey) {
          const entry = useWorkbenchWorkspaceStore.getState().projects.find(
            (item) => item.key === workbenchSelectedProjectKey,
          );
          if (entry?.location.kind === 'remote') {
            const loc = entry.location;
            const displayName = resolveProjectDisplayName(useWorkbenchWorkspaceStore.getState().projects, entry.key);
            return `${displayName} · ${projectHostLabel(loc)} (${loc.username}@${loc.host}:${loc.port}) · ${loc.path}`;
          }
        }
        const workbenchRoot = skillRoot ?? workbenchSelectedRoot;
        return workbenchRoot ? `Workbench (local) · ${workbenchRoot}` : '';
      }
      return activeTerminal ? `${activeTerminal.title} (${activeTerminal.host === 'local' ? 'local' : `${activeTerminal.username}@${activeTerminal.host}:${activeTerminal.port}`})${skillRoot ? ` · ${skillRoot}` : ''}` : '';
    })(),
    skillsNeedsRoot: !skillRoot && !(visibleView?.snapshot.value.header.target?.cwd || visibleView?.snapshot.value.header.target?.rootPath)
      && !(projectAgentWorkspaceMode && !openedSessionId && !visibleView)
      && !(scope === 'terminal' && activeTerminal?.status === 'connected'
        && (!openedSessionId && !visibleView
          || matchesActiveTerminalTarget(visibleView, activeTerminal))),
    skillsScopeKey: `${workspaceScopeKey}:${projectAgentWorkspaceMode && !openedSessionId ? (workbenchSelectedProjectKey ?? '') : ''}:${openedSessionId ?? "new"}:${skillNavigation}`,
    view: displayView,
    restoringSession: scope === 'workbench' && !agentWorkspaceMode && canRestoreWorkbench && !displayView
      && automaticRestore.current.eligible && completedRestore !== automaticRestore.current,
    contextSettling: workspaceChanging || terminalSessionRestoring || openingExplicitSession
      || (scope === 'workbench' && !agentWorkspaceMode && canRestoreWorkbench && !displayView
        && automaticRestore.current.eligible && completedRestore !== automaticRestore.current),
    answerQuestion: async (input) => {
      const current = viewRef.current?.pendingQuestion;
      if (!current || questionKey(current.identity) !== questionKey(input.identity)) throw new Error('Question is no longer active');
      await adapter.answerQuestion(input);
    },
    resolveSkillProposal: async (input) => {
      const current = viewRef.current?.pendingSkillProposal;
      if (!current || current.identity.proposalId !== input.identity.proposalId) {
        throw new Error('Skill proposal is no longer active');
      }
      if (!adapter.resolveSkillProposal) throw new Error('Skill proposals are unavailable');
      await adapter.resolveSkillProposal(input);
      if (input.action === 'save') {
        setSkillNavigation((count) => count + 1);
      }
    },
    inspectSkillTarget: async (input) => {
      if (!adapter.inspectSkillTarget) throw new Error('Skill inspection is unavailable');
      return adapter.inspectSkillTarget(input);
    },
    refreshQuestionAnswer: async (input) => {
      const key = questionKey(input.identity) + (input.action ? ':action' : '');
      const previous = useAgentQuestionStore.getState().drafts[key]?.issue;
      let refreshed: AiSessionView;
      try { refreshed = await adapter.refresh(input.identity.sessionId); }
      catch (error) { throw new QuestionSubmissionError(questionSubmissionIssue(error, 'confirm')); }
      // A still-pending question does not invalidate an explicit answer rejection.
      // State changes and failed synchronization still take precedence.
      const issue = reconcileQuestionSubmission(input, refreshed, previous?.editable ? previous : undefined);
      if (issue) throw new QuestionSubmissionError(issue);
    },
    pendingNodes,
    composer,
    selectedProvider: canContinueHistoricalView ? provider : sessionProviderResolution.provider,
    selectedPermission: canContinueHistoricalView || !visibleView
      ? scope === 'workbench'
        ? preferredAgentPermission
        : activeTerminal && activePermissionBinding
          ? useAgentPermissionStore.getState().getMode(activeTerminal.sessionId)
          : preferredAgentPermission
      : permissionModeForUi(visibleView.snapshot.value.header.permissionMode),
    selectedExecutionSurface,
    sandboxDirectOnly,
    localSandbox,
    sandboxVisiblePty,
    canToggleLocalSandbox: (scope === 'terminal' || projectAgentWorkspaceMode)
      && !visibleView
      && !openedSessionId
      && executionCanToggleLocalSandbox,
    localSandboxOptOut,
    setLocalSandboxOptOut: (optOut: boolean) => {
      if (!localSandboxKey) return;
      setLocalSandboxOptOutByTerminal((prev) => ({ ...prev, [localSandboxKey]: optOut }));
    },
    glibcMismatch,
    windowsPowerShell7Fallback,
    settingsBusy,
    selectModel: (provider) => changeSettings(async (sessionId) => {
      if (!adapter.selectModel) throw new Error('Model selection is unavailable');
      await adapter.selectModel(sessionId, provider);
    }),
    selectPermission: async (mode) => {
      if (scope === 'workbench' && (!viewRef.current || canContinueHistoricalView)) {
        useWorkbenchWorkspaceStore.getState().setPermissionMode(mode);
        return;
      }
      await changeSettings(async (sessionId) => {
        if (!adapter.setPermission) throw new Error('Permission selection is unavailable');
        await adapter.setPermission(sessionId, permissionMode(mode));
        if (scope === 'workbench' && viewRef.current?.summary.id === sessionId) {
          useWorkbenchWorkspaceStore.getState().setPermissionMode(mode);
          return;
        }
        const terminalSessionId = activeTerminal?.sessionId;
        if (scope === 'terminal' && viewRef.current?.summary.id === sessionId
          && terminalSessionId
          && matchesActiveTerminalTarget(viewRef.current, activeTerminal)) {
          useAgentPermissionStore.getState().setMode(terminalSessionId, mode);
        }
      });
    },
    selectExecutionSurface: (surface: AgentExecutionSurface, options?: { readonly persistDefault?: boolean }) => {
      if (scope !== 'terminal' || !activeTerminalId || (surface === 'boundTerminal' && sandboxDirectOnly)) return;
      if (!canContinueHistoricalView && viewRef.current) {
        if (viewRef.current.summary.id !== activeConversationId) return;
        void changeSettings(async (sessionId) => {
          if (!adapter.setExecutionSurface) throw new Error('Execution surface selection is unavailable');
          await adapter.setExecutionSurface(sessionId, surface);
          const permissions = useAgentPermissionStore.getState();
          if (!agentWorkspaceMode && permissions.conversationSurfaces[activeTerminalId]?.agentSessionId === sessionId) {
            permissions.setConversationSurface(activeTerminalId, { agentSessionId: sessionId, surface });
          }
          if (viewRef.current?.summary.id === sessionId) permissions.setExecutionSurface(activeTerminalId, surface, options);
          if (
            surface === 'boundTerminal'
            && viewRef.current?.snapshot.value.header.target?.localSandboxRequired === 'macNono'
          ) {
            await ensureManagedSandboxTerminal(sessionId, {
              insertAfterId: activeTerminalId,
              formatTitle: (shell) => t('terminal.sandbox.tabTitle', { shell }),
            });
          }
        });
        return;
      }
      if (!canContinueHistoricalView && composerRef.current.sessionId) return;
      claimWorkspace();
      const permissions = useAgentPermissionStore.getState();
      permissions.setExecutionSurface(activeTerminalId, surface, options);
      if (!agentWorkspaceMode && canContinueHistoricalView) permissions.setConversationSurface(activeTerminalId);
    },
    providerLabel: routeSnapshot?.routes.find((route) => route.id === (
      (canContinueHistoricalView ? undefined : visibleView?.snapshot.value.header.modelSelection?.routeId) ?? provider?.id
    ))?.displayName ?? browserProviders.find((item) => item.id === (
      (canContinueHistoricalView ? undefined : visibleView?.snapshot.value.header.modelSelection?.routeId) ?? provider?.id
    ))?.name ?? '',
    modelLabel: (canContinueHistoricalView ? undefined : visibleView?.snapshot.value.header.modelSelection?.modelId)
      ?? provider?.model ?? '',
    canStartAgent,
    canSubmitAgent,
    realTerminalState,
    agentUnavailableReason,
    agentUnavailableAction,
    agentUnavailableTone,
    boundTerminalReconnectUnavailable,
    continueReconnectedInDirect: boundTerminalReconnectUnavailable && canOfferDirectContinuation
      ? continueReconnectedInDirect : null,
    terminalConflict,
    historyScopeLabel: scope === 'terminal' && activeTerminal
      ? terminalLoginLabel(activeTerminal) : null,
    readOnlySession,
    historicalTargetUnavailable,
    announcement,
    navigation: { ...navigation, scrollAnchorBySession: scrollAnchorsRef.current },
    sessions,
    sessionsLoading,
    sessionsLoaded,
    sessionsError,
    archivingSessionId,
    deletingSessionId,
    approvalDecision,
    approvalError,
    approvalArguments: approvalArgumentsPreviewForCurrent?.status === 'ready'
      ? approvalArgumentsPreviewForCurrent.arguments
      : null,
    approvalArgumentsLoading: Boolean(view?.pendingApproval
      && needsVolatileApprovalArguments(view.pendingApproval)
      && approvalArgumentsPreviewForCurrent?.status !== 'ready'
      && approvalArgumentsPreviewForCurrent?.status !== 'error'),
    approvalArgumentsError: approvalArgumentsPreviewForCurrent?.status === 'error'
      ? t('ai.workspace.approval.previewUnavailable')
      : null,
    loadingOlder,
    queueMutation,
    renamingSessionId,
    renameError,
    setDraft,
    submit: (gesture, accelerated = false, options) => {
      if (terminalSessionRestoring || sandboxChecking || sandboxUnavailableReason || needsDirectFallback
        || viewRef.current?.storageFaultAtSeq !== undefined) return false;
      const rawDraftAtSubmit = composerRef.current.draft;
      const effectiveDraft = options?.draftOverride ?? rawDraftAtSubmit;
      const child = viewRef.current?.snapshot.value.header.subagent;
      if (child && readOnlySession) return false;
      if (child && childBudgetExhausted(viewRef.current?.snapshot.value, now())
        && effectiveDraft.trim()) return false;
      const owner = agentTerminalLeaseState.get(activeTerminal?.sessionId ?? null);
      const ownSession = viewRef.current?.summary.id ?? composerRef.current.sessionId;
      // Child follow-ups use sendChildInput; they do not acquire a terminal lease.
      if (!child && scope === 'terminal' && selectedExecutionSurface === 'boundTerminal'
        && owner && !isOwnedTerminalOccupancy(owner, ownSession, viewRef.current?.subagents)) {
        dispatch({ type: 'error.reported', error: { kind: 'conflict', message: 'TERMINAL_AGENT_CONFLICT', retryable: true } });
        return false;
      }
      claimWorkspace();
      const context = submissionContextRef.current;
      const effectiveAccelerated = accelerated
        && !viewRef.current?.snapshot.value.header.subagent;
      if (scope === 'terminal' && !isDirectRemoteSessionView(viewRef.current)
        && !matchesActiveTerminalTarget(viewRef.current, activeTerminal)
        && viewRef.current?.snapshot.kind === 'agent'
        && canContinueHistoricalView
        && viewRef.current.summary.id === visibleView?.summary.id
        && canContinueHistoricalConversation(viewRef.current.snapshot.value, activeTerminal)) {
        startHistoricalContinuation(effectiveDraft);
        return true;
      }
      if (scope === 'terminal' && ((openedSessionId && !viewRef.current)
        || (viewRef.current && !isDirectRemoteSessionView(viewRef.current)
          && !matchesActiveTerminalTarget(viewRef.current, activeTerminal)))) {
        setAnnouncement('sessionUnavailable');
        return false;
      }
      if (!canStartAgent) {
        setAnnouncement('sessionUnavailable');
        return false;
      }
      if (!imageDraft.draft?.images.length && effectiveDraft.trim() === '/compact') {
        if (triggerCompactSession()) {
          dispatch({ type: 'draft.changed', value: '' });
          return true;
        }
        return false;
      }
      if (viewRef.current && compactPendingSessions.current.has(viewRef.current.summary.id)) {
        toast.info(t('ai.error.compactRequiresIdleSession'), { id: `ai-compact-busy:${viewRef.current.summary.id}` });
        return false;
      }
      if (imageDraft.draft?.images.length) {
        const decision = resolveAiSubmission({ sessionId: composer.sessionId, sessionStatus: composer.runtimeStatus,
          terminal: composer.terminal, waitingApproval: composer.waitingApproval, waitingQuestion: composer.waitingQuestion,
          hasProvider, canCreateSession: canStartAgent, draft: effectiveDraft, hasImages: true, gesture,
          accelerated, preferredBusyMode: composer.preferredBusyMode, submitting: imageDraft.busy, stopping: composer.phase === 'stopping' });
        if (decision.kind !== 'submit') { imageDraft.reportError(decision.kind === 'reject' ? decision.reason : 'sessionUnavailable'); return false; }
        // Use the same model for vision preflight and submission, even if navigation
        // changes the current Session while native creation is pending.
        let imageProvider: AiProviderConfig;
        try {
          imageProvider = currentProviderConfig();
        }
        catch (e) { imageDraft.reportError(String(e)); return false; }
        const terminalContext = captureTerminalContext(imageProvider, composer.sessionId);
        const imageTargetTurnId = decision.mode === 'nextStep'
          ? [...(viewRef.current?.nodes ?? [])].reverse().find(node => node.turnId)?.turnId ?? undefined : undefined;
        const capturedText = effectiveDraft;
        const cold = coldSkillSession.current;
        let creating = composer.sessionId === null && !cold ? creationInputs.current.get(context) : undefined;
        if (!creating && composer.sessionId === null && !cold) {
          creating = createInputWithFrozenTargetRoot(capturedText);
          creationInputs.current.set(context, creating);
          void creating.catch(() => { if (creationInputs.current.get(context) === creating) creationInputs.current.delete(context); });
        }
        void imageDraft.detach(async () => {
          await loadResolvedModel(imageProvider);
          requireVision(imageProvider);
          const sessionId = composer.sessionId ?? (await cold)?.summary.id;
          const create = await creating;
          return { id: operationId(), sessionId: sessionId ?? create!.request.sessionId, mode: decision.mode, create, targetTurnId: imageTargetTurnId };
        }, { text: capturedText }).then(value => {
          if (!value?.operation) return;
          const op = value.operation;
          const liveComposer = composerRef.current;
          submissionInputs.current.set(op.id, { clientOperationId: op.id, mode: op.mode, content: value.text,
            images: value.images, provider: imageProvider, terminalContext, create: op.create,
            targetTurnId: op.targetTurnId,
            queued: liveComposer.runtimeStatus === 'running' || liveComposer.runtimeStatus === 'waiting' });
          if (!op.create) {
            const queue = sessionSubmissionQueues.current.get(op.sessionId)
              ?? submissionQueues.current.get(context)
              ?? new AiSubmissionQueue(op.sessionId, (sessionId, input) => adapter.submit(sessionId, input),
                sessionId => adapter.stop(sessionId), (sessionId, error) => {
                  submissionMemory.settleSession(context, sessionId, { type: 'error.reported', error: normalizeAiSessionError(error) });
                });
            queue.bindSession(op.sessionId);
            submissionQueues.current.set(context, queue);
            sessionSubmissionQueues.current.set(op.sessionId, queue);
          }
          const event: AiComposerEvent = { type: 'submit.requested', content: value.text, hasImages: true, gesture,
            accelerated: effectiveAccelerated, clientOperationId: op.id, now: now(), hasProvider, canCreateSession: canStartAgent };
          if (!mountedRef.current || submissionContextRef.current !== context) {
            const transition = reduceAiComposer(submissionLedger.current.get(context) ?? liveComposer, event);
            submissionMemory.remember(context, transition.state);
            const executeImageEffect = effectExecutorRef.current;
            for (const effect of transition.effects) if (effect.type === 'submit') executeImageEffect(effect, context);
            return;
          }
          const willSubmit = reduceAiComposer(liveComposer, event).effects.some(effect => effect.type === 'submit');
          if (!willSubmit) {
            submissionInputs.current.delete(op.id);
            void restoreCancelledImageDraft(value).catch(() => undefined);
            imageDraft.reportError('sessionUnavailable');
            return;
          }
          if (composerRef.current.draft === rawDraftAtSubmit) dispatch({ type: 'draft.changed', value: '' });
          if (!queueOperationRef.current?.pending && !editQueuePendingRef.current) {
            queueOperationRef.current = null;
            setQueueMutation(null);
          }
          dispatch(event);
        });
        return true;
      }
      const clientOperationId = operationId();
      const submitEvent: AiComposerEvent = {
        type: 'submit.requested',
        ...(options?.draftOverride !== undefined ? { content: options.draftOverride } : {}),
        gesture,
        accelerated: effectiveAccelerated,
        clientOperationId,
        now: now(),
        hasProvider,
        canCreateSession: canStartAgent,
      };
      const willSubmit = reduceAiComposer(composerRef.current, submitEvent).effects.some(
        (effect) => effect.type === 'submit',
      );
      if (willSubmit && !queueOperationRef.current?.pending && !editQueuePendingRef.current) {
        queueOperationRef.current = null;
        setQueueMutation(null);
      }
      if (options?.draftOverride !== undefined && willSubmit) {
        dispatch({ type: 'draft.changed', value: '' });
      }
      dispatch(submitEvent);
      return willSubmit;
    },
    submitPrompt: (input) => {
      const content = input.content.trim();
      if (!content) return;
      if (content === '/compact') {
        triggerCompactSession();
        return;
      }
      if (viewRef.current && compactPendingSessions.current.has(viewRef.current.summary.id)) {
        toast.info(t('ai.error.compactRequiresIdleSession'), { id: `ai-compact-busy:${viewRef.current.summary.id}` });
        return;
      }
      if (terminalSessionRestoring || sandboxChecking || sandboxUnavailableReason || needsDirectFallback
        || viewRef.current?.storageFaultAtSeq !== undefined) return;
      const child = viewRef.current?.snapshot.value.header.subagent;
      if (child && readOnlySession) return;
      if (child && childBudgetExhausted(viewRef.current?.snapshot.value, now())) return;
      const owner = agentTerminalLeaseState.get(activeTerminal?.sessionId ?? null);
      const ownSession = viewRef.current?.summary.id ?? composerRef.current.sessionId;
      if (!child && scope === 'terminal' && selectedExecutionSurface === 'boundTerminal'
        && owner && !isOwnedTerminalOccupancy(owner, ownSession, viewRef.current?.subagents)) {
        dispatch({ type: 'error.reported', error: { kind: 'conflict', message: 'TERMINAL_AGENT_CONFLICT', retryable: true } });
        return;
      }
      claimWorkspace();
      if (scope === 'terminal' && !isDirectRemoteSessionView(viewRef.current)
        && !matchesActiveTerminalTarget(viewRef.current, activeTerminal)
        && viewRef.current?.snapshot.kind === 'agent'
        && canContinueHistoricalView
        && viewRef.current.summary.id === visibleView?.summary.id
        && canContinueHistoricalConversation(viewRef.current.snapshot.value, activeTerminal)) {
        startHistoricalContinuation(content, false);
        return;
      }
      if (scope === 'terminal' && ((openedSessionId && !viewRef.current)
        || (viewRef.current && !isDirectRemoteSessionView(viewRef.current)
          && !matchesActiveTerminalTarget(viewRef.current, activeTerminal)))) {
        setAnnouncement('sessionUnavailable');
        return;
      }
      if (!canStartAgent) {
        setAnnouncement('sessionUnavailable');
        return;
      }
      dispatch({
        type: 'submit.requested',
        content,
        gesture: 'primary',
        accelerated: false,
        clientOperationId: operationId(),
        now: now(),
        hasProvider,
        canCreateSession: canStartAgent,
      });
    },
    stop: () => dispatch({ type: 'stop.requested' }),
    continueOnReconnectedTerminal: canVerifyCurrentTerminal ? reconnectAgentTerminal : null,
    terminalReconnectBusy,
    terminalReconnectBusyVisible,
    historicalContinuationAvailable: canContinueHistoricalView,
    historicalContinuationBusy,
    historicalContinuationError,
    retryFailedDraft: (failedDraftId) => {
      const failed = composerRef.current.failedDrafts.find(item => item.id === failedDraftId);
      if (!failed?.error.retryable) return;
      if (sandboxChecking || sandboxUnavailableReason) {
        if (failed.error.deliveryUnknown) void retrySync();
        return;
      }
      if (childBudgetExhausted(viewRef.current?.snapshot.value, now())) {
        if (failed.error.deliveryUnknown) void retrySync();
        else toast.error(t('ai.error.childRecoveryBudgetExhausted'));
        return;
      }
      if (!canStartAgent) {
        setAnnouncement('sessionUnavailable');
        return;
      }
      const clientOperationId = operationId();
      dispatch({
        type: 'retry.requested',
        failedDraftId,
        clientOperationId,
        now: now(),
        hasProvider,
        canCreateSession: canStartAgent,
      });
    },
    discardFailedDraft: (failedDraftId) => {
      const failed = composerRef.current.failedDrafts.find(item => item.id === failedDraftId);
      if (!failed || failed.error.deliveryUnknown) return;
      const context = submissionContextRef.current;
      const sessionId = viewRef.current?.summary.id ?? composerRef.current.sessionId;
      const queue = (sessionId ? sessionSubmissionQueues.current.get(sessionId) : undefined)
        ?? submissionQueues.current.get(context);
      queue?.discard(failed.id);
      submissionInputs.current.delete(failed.id);
      updateOptimistic((current) => current.filter(item => item.clientOperationId !== failed.id));
      const timeout = timeoutRef.current.get(failed.id);
      if (timeout !== undefined) window.clearTimeout(timeout);
      timeoutRef.current.delete(failed.id);
      dispatch({ type: 'failedDraft.discarded', failedDraftId: failed.id });
    },
    failedDraftRetryBlockedReason: subagentBudgetExhausted ? t('ai.error.childRecoveryBudgetExhausted')
      : sandboxUnavailableReason ?? (sandboxChecking ? t('connection.sandbox.loading') : null),
    dismissError: () => dispatch({ type: 'error.dismissed' }),
    retryingModel: retryingModelSession === view?.summary.id,
    wakingRetry: wakingRetrySession === view?.summary.id,
    wakeRetry,
    compacting: view?.summary.id !== undefined && compactingSessions.has(view.summary.id),
    compactSession,
    messageRewind: {
      canRewind: canRewindSession,
      disabledReason: rewindDisabledReason,
      open: rewindState.open,
      loading: rewindState.loading,
      submitting: rewindState.submitting,
      error: rewindState.error,
      preview: rewindState.preview,
      hasCurrentDraft: composer.draft.trim().length > 0 || Boolean(imageDraft.draft?.images?.length),
      requestRewind,
      cancelRewind,
      confirmRewind,
    },
    retryModel: (turnId) => {
      const current = viewRef.current;
      const recovery = current && latestFailureRecovery(current);
      const context = submissionContextRef.current;
      if (!current || recovery?.kind !== 'retry' || recovery.turnId !== turnId
        || (recovery.retryAt ?? 0) > now() || (readOnlySession && !current.snapshot.value.childFailureRecovery)
        || historicalTargetUnavailable || !canSubmitAgent
        || modelRetryPending.current || settingsPending.current
        || ['submitting', 'stopping'].includes(composerRef.current.phase) || !adapter.retryModel) return;
      modelRetryPending.current = true;
      setRetryingModelSession(current.summary.id);
      void adapter.retryModel(current.summary.id, turnId).catch(error => {
        if (mountedRef.current && submissionContextRef.current === context) toast.error(aiErrorMessage(normalizeAiSessionError(error).message, t));
      }).finally(() => {
        modelRetryPending.current = false;
        if (mountedRef.current) setRetryingModelSession(null);
      });
    },
    retrySync,
    openSessions,
    openSession,
    newSession,
    refreshSessions: triggerRefreshSessions,
    readSessionReference: async (summary, signal) => {
      signal.throwIfAborted();
      if (!sessions.some(session => session.id === summary.id && session.kind === summary.kind && !session.archived)) throw new Error('CHAT_REFERENCE_READ');
      let referenced: AiSessionView;
      try {
        referenced = await (adapter.retrySync ? adapter.retrySync(summary.id) : adapter.open(summary.id));
        while (referenced.canLoadOlder) {
          signal.throwIfAborted();
          const beforeFirstSeq = referenced.nodes[0]?.firstSeq ?? 0;
          await adapter.loadOlder(summary.id, String(beforeFirstSeq));
          const updated = adapter.peek?.(summary.id) ?? await adapter.open(summary.id);
          if (
            updated.nodes[0]?.firstSeq === beforeFirstSeq
            && updated.canLoadOlder
          ) {
            break;
          }
          referenced = updated;
        }
      }
      catch { throw new Error('CHAT_REFERENCE_READ'); }
      signal.throwIfAborted();
      if (referenced.canLoadOlder || referenced.syncError || referenced.summary.id !== summary.id) throw new Error('CHAT_REFERENCE_READ');
      return chatReferenceFile(referenced.summary, referenced.nodes);
    },
    archiveSession,
    deleteSession,
    editQueueItem: async (item) => {
      const current = viewRef.current;
      if (!current || imageDraft.busy || imageDraft.locked || queueOperationRef.current?.pending || editQueuePendingRef.current) return false;
      editQueuePendingRef.current = true;
      const sessionId = current.summary.id;
      let previewMutation: AiQueueMutationState | null = null;
      const clearPreviewMutation = () => {
        if (!previewMutation || !mountedRef.current) return;
        const owned = previewMutation;
        previewMutation = null;
        setQueueMutation((state) => (state === owned ? null : state));
      };
      try {
        let recalledImages: AgentImageUpload[] = [];
        if (item.images?.length) {
          previewMutation = { intent: { type: 'remove', itemId: item.id }, status: 'pending', error: null, conflict: false };
          setQueueMutation(previewMutation);
          try {
            recalledImages = await Promise.all(item.images.map(async (image: AgentImageRef) => {
              const url = await invokeAgentImagePreview({ sessionId, sha256: image.sha256 });
              const comma = url.indexOf(',');
              if (comma < 0) throw new Error('IMAGE_DECODE_FAILED');
              return { mediaType: image.mediaType, data: url.slice(comma + 1), name: image.name };
            }));
          } catch (error) {
            clearPreviewMutation();
            if (mountedRef.current && viewRef.current?.summary.id === sessionId) {
              toast.error(t(imageErrorKey(String(error))));
            }
            return false;
          }
          if (!mountedRef.current || viewRef.current?.summary.id !== sessionId) {
            clearPreviewMutation();
            return false;
          }
          previewMutation = null;
        }
        const applyRecall = async (): Promise<boolean> => {
          if (!mountedRef.current || viewRef.current?.summary.id !== sessionId) return false;
          claimWorkspace();
          dispatch({ type: 'draft.changed', value: item.content });
          const replaced = await imageDraft.replace(recalledImages, item.content);
          if (!replaced && recalledImages.length > 0 && mountedRef.current && viewRef.current?.summary.id === sessionId) {
            toast.error(t('ai.workspace.images.error.retry'));
          }
          return true;
        };
        const saveAway = () => {
          if (!item.content) return;
          const draftKey = navigationDraftKey(sessionId);
          const existing = useAiDraftStore.getState().drafts[draftKey];
          useAiDraftStore.getState().saveDraft(
            draftKey,
            existing ? mergeSavedDraftContent(existing, item.content) : item.content,
          );
        };
        return await executeQueueMutation(
          { type: 'remove', itemId: item.id },
          false,
          { onCommitted: applyRecall, onCommittedAway: saveAway },
        );
      } finally {
        clearPreviewMutation();
        editQueuePendingRef.current = false;
      }
    },
    updateQueueItem: (item, content, images) => executeQueueMutation(images
      ? { type: 'updateWithImages', itemId: item.id, content, images }
      : { type: 'update', itemId: item.id, content }),
    removeQueueItem: (item) => {
      if (editQueuePendingRef.current) return;
      void executeQueueMutation({ type: 'remove', itemId: item.id });
    },
    steerQueueItem: (item) => {
      if (editQueuePendingRef.current) return;
      void executeQueueMutation({ type: 'steer', itemId: item.id });
    },
    resumeQueueItem: (item) => {
      if (editQueuePendingRef.current) return;
      void executeQueueMutation({ type: 'resume', itemId: item.id });
    },
    reorderQueueLane: (lane, orderedItemIds) => {
      if (editQueuePendingRef.current) return;
      const current = viewRef.current;
      let mergedIds = orderedItemIds;
      if (current) {
        const laneQueuedIds = current.inbox
          .filter((item) => item.lane === lane && item.state === 'queued' && !item.consumed)
          .map((item) => item.id);
        const visibleSet = new Set(orderedItemIds);
        if (
          laneQueuedIds.length > orderedItemIds.length
          && orderedItemIds.every((id) => laneQueuedIds.includes(id))
        ) {
          let cursor = 0;
          mergedIds = laneQueuedIds.map((id) => (visibleSet.has(id) ? orderedItemIds[cursor++] : id));
        }
      }
      void executeQueueMutation({ type: 'reorder', lane, orderedItemIds: mergedIds });
    },
    retryQueueMutation: async () => {
      return queueMutation?.status === 'failed' && executeQueueMutation(queueMutation.intent, true);
    },
    dismissQueueMutation: () => {
      if (queueOperationRef.current?.pending || editQueuePendingRef.current) return;
      queueOperationRef.current = null;
      setQueueMutation(null);
    },
    discardQueueEdit: (itemId) => {
      const intent = queueMutation?.intent;
      if (queueMutation?.status !== 'failed' || (intent?.type !== 'update' && intent?.type !== 'updateWithImages')
        || intent.itemId !== itemId || queueOperationRef.current?.pending) return;
      queueOperationRef.current = null;
      setQueueMutation(null);
    },
    renameSession,
    back,
    openStoredToolOutput,
    openArtifactDetails,
    saveScrollAnchor,
    completeRouteReturn: () => setNavigation((current) => ({ ...current, returnFocus: null })),
    approve: (options) => decideApproval('approve', undefined, options),
    reject: (reason?: string) => decideApproval('reject', reason),
    loadOlder,
    loadArtifact,
  };
}
