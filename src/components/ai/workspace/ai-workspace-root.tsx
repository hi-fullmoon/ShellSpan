import { Activity, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { CircleAlertIcon, InfoIcon, MessageCircleQuestionIcon, TerminalIcon, TriangleAlertIcon, UnplugIcon } from 'lucide-react';
import { toast } from 'sonner';
import { ShellSpanGlyph } from '@/components/brand/shellspan-mark';
import { Spinner } from '@/components/ui/spinner';
import { StableContent } from '@/components/ui/stable-content';
import { SurfaceVisibilityProvider } from '@/components/ui/surface-visibility';

import { useI18n } from '@/hooks/useI18n';
import { useAppStore } from '@/stores/appStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { findManagedSandboxTerminal } from '@/lib/terminal/sandbox-terminal';
import { aiErrorMessage } from '@/lib/ai/error-message';
import { cn } from '@/lib/utils';
import { terminalLoginLabel } from '@/lib/ai/terminal-login-scope';
import { contextUsageForModel } from '@/lib/ai/session-settings';
import { conversationArtifacts } from '@/lib/ai/conversation-artifact';
import type { AiConversationNode } from '@/lib/ai/conversation-node';
import { taskBudgetArtifactTitleKey } from '@/lib/ai/task-token-budget';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { AiComposerState } from '@/lib/ai/composer-machine';
import type { AiInboxItem, AiSessionView } from '@/lib/ai/session-adapter';
import type { AiSessionSummary } from '@/lib/ai/session-adapter';
import {
  createAiWorkspaceNavigationState,
  sessionRouteKey,
  type AiScrollAnchor,
  type AiWorkspaceNavigationState,
} from '@/lib/ai/panel-route';
import type { AgentArtifactResponse } from '@/types/agent-session';
import { pendingUserAction } from '@/types/agent-question';
import type { AppSection } from '@/types';
import { AiComposerSeat } from './ai-composer-seat';
import type { ComposerEditorHandle } from './ai-composer-editor';
import type { WorkbenchTargetReference } from './workbench-target-picker';
import { useFirstSubmitTransition } from './use-first-submit-transition';
import { AiEmptyHero, AiEmptyQuickActions, type AiEmptyHeroQuickAction } from './ai-empty-hero';
import { isHiddenApprovalMarker } from './ai-conversation-rows';
import { settleUnsettledToolState } from '@/lib/ai/conversation-tool';
import { AiConversation, type AiConversationHandle } from './ai-conversation';
import type { QuoteNavigationTarget } from './ai-quote-preview-popover';
import { appendInlineQuoteToDraft } from './ai-selection-menu';
import {
  AiTurnChangesExternalContext,
  AiTurnRollbackContext,
  type AiTurnChangesExternalHandler,
} from './ai-turn-changes-summary';
import { builtinSkills } from '@/lib/ai/builtin-skills';
import { decodeDocumentMessage, encodeDocumentMessage } from '@/lib/ai/document-message';
import { AiFailureRecoveryContext } from './ai-failure-recovery';
import { latestFailureRecovery, latestUncertainRemoteReceipt } from '@/lib/ai/failure-recovery';
import { childBudgetExhausted } from '@/lib/ai/subagent-continuation';
import { terminalExecutionRecovery } from '@/lib/ai/terminal-execution-recovery';
import { AiTerminalRecoveryNotice } from './ai-terminal-recovery-notice';
import { aiAskConversationNodeRenderers, AiContinueGenerationContext, AiMessageRewindContext, type AiMessageRewindContextValue } from './ai-conversation-node-seat';
import {
  exportConversationFileName,
  formatConversationMarkdown,
  hasExportableConversationMessages,
} from '@/lib/ai/conversation-export';
import { invokeActiveMemoryCounts, invokeExportLogFile, invokeRevealPath, isTauriRuntime } from '@/lib/ipc/tauri';
import { AGENT_MEMORY_UPDATED_EVENT } from './ai-memory-tool-card';
import { AiSessionMemoryDialog } from './ai-session-memory-dialog';
import type { ActiveMemoryCounts } from '@/types/agent-memory';
import { getPlatform } from '@/lib/platform';
import {
  AiSessionHeader,
  type AiSessionHeaderOverflowAction,
  type AiSessionHeaderSubagentNav,
} from './ai-session-header';
import {
  AiActiveTasksSwitcher,
  selectActiveWorkspaceTasks,
  shouldShowActiveTasksSwitcher,
} from './ai-active-tasks-switcher';
import { AiSessionBrowser } from './ai-session-browser';
import { AiSubagentCatalog } from './ai-subagent-catalog';
import { AiSubagentContext } from './ai-subagent-context';
import { AiSubagentStrip } from './ai-subagent-strip';
import { subagentModeLabel, subagentRoleLabel, subagentStatusLabel } from './ai-subagent-tree';
import {
  buildSubagentLineage,
  correlateSubagentToolSessions,
  filterActiveSubagentEntries,
} from '@/lib/ai/subagent-lineage';
import { AiArtifactDetails } from './ai-artifact-details';
import type { AiQueueMutationState } from './use-ai-session-controller';
import { AiWorkspaceErrorNotices } from './ai-workspace-error-notices';
import { AiFailedDraftRecoveryContext } from './ai-failed-draft-recovery';
import { AiNoticeTransition } from './ai-notice-transition';
import { AiNoticeAction } from './ai-notice-action';
import { AiMarkdownTargetContext, AiTerminalInsertContext } from '@/components/ai/assistant-message-content';
import {
  activateVimBridgeInTerminal,
  insertCommandIntoTerminal,
  useTerminalInsertTarget,
  useTerminalVimBridgeState,
  VIM_BRIDGE_ACTIVATION_COMMAND,
} from './ai-terminal-insert';
import { toolLiveOutputStore } from './use-tool-live-output';

export interface AiWorkspaceSubmitInput {
  readonly content: string;
}

function askConversationNodes(nodes: readonly AiConversationNode[]): readonly AiConversationNode[] {
  return nodes.flatMap((node): readonly AiConversationNode[] => {
    if (
      node.kind === 'userMessage'
      || node.kind === 'assistantMessage'
      || node.kind === 'question'
      || node.kind === 'error'
      || node.kind === 'reasoning'
      || node.kind === 'turnTail'
      || (node.kind === 'artifact' && taskBudgetArtifactTitleKey(node.artifactKind) !== null)
    ) return [node];
    if (node.kind !== 'turnProcess') return [];
    const notices = node.children.filter((child) => child.kind === 'question' || child.kind === 'error'
      || (child.kind === 'assistantMessage' && child.state !== 'streaming' && child.state !== 'completed'));
    const reasoning = node.children.filter((child) => child.kind === 'reasoning');
    const first = reasoning[0];
    const visible: AiConversationNode[] = [...notices];
    if (first) visible.push({
      ...first,
      key: `ask-reasoning:${node.key}`,
      stepId: null,
      firstSeq: node.firstSeq,
      lastSeq: node.lastSeq,
      content: reasoning.map((child) => child.content).filter(Boolean).join('\n\n'),
      summary: first.summary,
      state: reasoning.some((child) => child.state === 'streaming')
        ? 'streaming'
        : reasoning.some((child) => child.state === 'interrupted')
          ? 'interrupted'
          : reasoning.some((child) => child.state === 'settled')
            ? 'settled'
            : 'completed',
    });
    return visible.sort((left, right) => left.firstSeq - right.firstSeq);
  });
}

function omitApprovalMarkers(
  nodes: readonly AiConversationNode[],
  omitAllApproved: boolean,
): readonly AiConversationNode[] {
  const shouldOmit = (node: AiConversationNode): boolean => (
    isHiddenApprovalMarker(node)
    || (omitAllApproved && node.kind === 'approvalMarker' && node.status === 'approved')
  );
  return nodes.flatMap((node): readonly AiConversationNode[] => {
    if (shouldOmit(node)) return [];
    if (node.kind !== 'turnProcess') return [node];
    const children = node.children.filter((child) => !shouldOmit(child));
    return children.length === node.children.length ? [node] : [{
      ...node,
      childKeys: children.map((child) => child.key),
      children,
    }];
  });
}

function omitSystemPrompts(nodes: readonly AiConversationNode[]): readonly AiConversationNode[] {
  return nodes.filter((node) => node.kind !== 'systemPrompt');
}

const VIM_TOOL_NAMES = new Set([
  'inspect_vim_buffer',
  'insert_vim_text',
  'save_vim_buffer',
  'close_vim_editor',
]);

function isVimNotAttachedOutput(output: unknown): boolean {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return false;
  const record = output as Record<string, unknown>;
  return record.reason === 'editorNotAttached'
    && record.activationCommand === VIM_BRIDGE_ACTIVATION_COMMAND;
}

function latestTurnNeedsVimBridgeActivation(nodes: readonly AiConversationNode[]): boolean {
  const flat: AiConversationNode[] = [];
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node.kind === 'userMessage') break;
    if (node.kind === 'turnProcess') {
      for (let childIndex = node.children.length - 1; childIndex >= 0; childIndex -= 1) {
        flat.push(node.children[childIndex]);
      }
    } else {
      flat.push(node);
    }
  }
  for (const node of flat) {
    if (node.kind !== 'tool') continue;
    const name = node.nativeName ?? node.name;
    if (!VIM_TOOL_NAMES.has(name)) continue;
    if (node.state === 'succeeded') return false;
    if (node.state === 'rejected' && isVimNotAttachedOutput(node.output)) return true;
  }
  return false;
}

function historicalOutput<Node extends AiConversationNode>(node: Node): Node {
  if (node.kind === 'compaction' && node.state === 'running') {
    return { ...node, state: 'cancelled', durationMs: null };
  }
  if (node.kind === 'tool') {
    const settledState = settleUnsettledToolState(node);
    if (settledState !== node.state) {
      return { ...node, state: settledState };
    }
  }
  if (node.kind === 'turnProcess') {
    return {
      ...node,
      status: node.status === 'running' ? 'incomplete' : node.status,
      children: node.children.map(historicalOutput),
    };
  }
  if ((node.kind === 'reasoning' && (node.state === 'streaming' || node.state === 'settled'))
    || (node.kind === 'assistantMessage' && node.state === 'streaming')) {
    return { ...node, state: 'interrupted' };
  }
  return node;
}

export type AiHistoricalTerminalRecoveryKind = 'local' | 'remote' | 'switch' | 'newConnection';

export interface AiHistoricalTerminalRecovery {
  readonly kind?: AiHistoricalTerminalRecoveryKind;
  readonly title?: string;
  readonly targetLabel?: string;
  readonly description: string;
  readonly actionLabel: string;
  readonly busyLabel?: string;
  readonly busy?: boolean;
  readonly onAction: () => void;
}

export interface AiWorkspaceRootProps {
  readonly headerLeadingAction?: React.ReactNode;
  readonly hideHeaderModeIcon?: boolean;
  readonly headerSessionActions?: React.ReactNode;
  readonly headerActions?: React.ReactNode;
  readonly headerOverflowActions?: readonly AiSessionHeaderOverflowAction[];
  readonly headerBadge?: React.ReactNode;
  readonly headerContextControl?: React.ReactNode;
  readonly hideHistory?: boolean;
  readonly showTurnNavigation?: boolean;
  readonly mode?: 'ask' | 'agent';
  readonly imageControls?: React.ReactNode;
  readonly onPasteImages?: (files: File[]) => void | Promise<void>;
  readonly hasImages?: boolean;
  readonly imageBusy?: boolean;
  readonly imageSubmissionId?: string;
  readonly imageLocked?: boolean;
  readonly submissionContext?: object;
  readonly view: AiSessionView | null;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly requestOutputTokens?: number;
  readonly restoringSession?: boolean;
  readonly contextSettling?: boolean;
  readonly scope: Extract<AppSection, 'terminal' | 'workbench'>;
  readonly title?: string;
  readonly draft?: string;
  readonly defaultDraft?: string;
  readonly providerLabel?: string;
  readonly modelLabel?: string;
  readonly modelControl?: React.ReactNode;
  readonly permissionControl?: React.ReactNode;
  readonly askModeControl?: React.ReactNode;
  readonly workbenchTargets?: readonly WorkbenchTargetReference[];
  readonly selectedWorkbenchTargets?: readonly WorkbenchTargetReference[];
  readonly onSelectTarget?: (target: WorkbenchTargetReference) => void;
  readonly onMountFolder?: () => void;
  readonly executionSurfaceControl?: React.ReactNode;
  readonly sandboxToggleControl?: React.ReactNode;
  readonly executionSurfaceNotice?: React.ReactNode;
  readonly workspaceBar?: React.ReactNode;
  readonly workbenchFolderName?: string | null;
  readonly composerState?: AiComposerState;
  readonly pendingNodes?: readonly AiConversationNode[];
  readonly announcement?: string | null;
  readonly navigation?: AiWorkspaceNavigationState;
  readonly sessions?: readonly AiSessionSummary[];
  readonly activeTerminalTargetIds?: readonly string[];
  readonly sandboxAgentSessionId?: string;
  readonly sessionsLoading?: boolean;
  readonly sessionsError?: string | null;
  readonly archivingSessionId?: string | null;
  readonly deletingSessionId?: string | null;
  readonly approvalDecision?: 'approve' | 'reject' | null;
  readonly approvalError?: string | null;
  readonly approvalArguments?: unknown | null;
  readonly approvalArgumentsLoading?: boolean;
  readonly approvalArgumentsError?: string | null;
  readonly onListFileReferences?: import('@/types/agent-file-reference').ListFileReferences;
  readonly onListProjectDirectories?: import('@/types/agent-file-reference').ListProjectDirectories;
  readonly onListSkills?: (root?: string) => Promise<import('@/types/agent-skill').SkillUserList>;
  readonly skillsScopeKey?: string;
  readonly skillsNeedsRoot?: boolean;
  readonly projectTargetLabel?: string;
  readonly onAnswerQuestion?: (input: import('@/types/agent-question').AnswerQuestionInput) => Promise<void>;
  readonly onRefreshQuestionAnswer?: (input: import('@/types/agent-question').AnswerQuestionInput) => Promise<void>;
  readonly onResolveSkillProposal?: (input: import('@/types/agent-skill').ResolveSkillProposalInput) => Promise<void>;
  readonly onInspectSkillTarget?: (input: import('@/types/agent-skill').InspectSkillTargetInput) => Promise<import('@/types/agent-skill').SkillTargetInspection>;
  readonly loadingOlder?: boolean;
  readonly queueMutation?: AiQueueMutationState | null;
  readonly onRetryQueueMutation?: import('./use-ai-session-controller').AiSessionController['retryQueueMutation'];
  readonly onDismissQueueMutation?: import('./use-ai-session-controller').AiSessionController['dismissQueueMutation'];
  readonly renamingSessionId?: string | null;
  readonly renameError?: string | null;
  readonly canStartAgent?: boolean;
  readonly submissionDisabled?: boolean;
  readonly agentUnavailableReason?: string | null;
  readonly agentUnavailableAction?: import('./use-ai-session-controller').AiAvailabilityAction;
  readonly agentUnavailableTone?: import('./use-ai-session-controller').AiAvailabilityTone;
  readonly terminalConflict?: boolean;
  readonly historyScopeLabel?: string | null;
  readonly terminalConnected?: boolean;
  readonly terminalConnecting?: boolean;
  readonly terminalReconnecting?: boolean;
  readonly readOnlySession?: boolean;
  readonly historicalTargetUnavailable?: boolean;
  readonly historicalTerminalRecovery?: AiHistoricalTerminalRecovery | null;
  readonly onDraftChange?: (value: string) => void;
  readonly onSubmit?: (input: AiWorkspaceSubmitInput) => void | Promise<void>;
  readonly onSubmitGesture?: (gesture: 'keyboard' | 'primary', accelerated: boolean) => void;
  readonly onStop?: () => void;
  readonly onContinueOnReconnectedTerminal?: () => void;
  readonly onContinueInDirect?: () => void;
  readonly terminalReconnectBusy?: boolean;
  readonly terminalReconnectBusyVisible?: boolean;
  readonly terminalReconnectDisabled?: boolean;
  readonly onReconnectTerminal?: () => void;
  readonly onStopAndReconnect?: () => void;
  readonly stoppingForReconnect?: boolean;
  readonly stopAndReconnectDisabled?: boolean;
  readonly historicalContinuationAvailable?: boolean;
  readonly historicalContinuationBusy?: boolean;
  readonly historicalContinuationError?: string | null;
  readonly onDismissError?: () => void;
  readonly onRetryFailedDraft?: (id: string) => void;
  readonly onDiscardFailedDraft?: (id: string) => void;
  readonly failedDraftRetryBlockedReason?: string | null;
  readonly onRetrySync?: () => Promise<void>;
  readonly onOpenModel?: () => void;
  readonly onRetryModel?: (turnId: string) => void;
  readonly retryingModel?: boolean;
  readonly onWakeRetry?: () => void;
  readonly wakingRetry?: boolean;
  readonly onCompactSession?: () => void;
  readonly compactingSession?: boolean;
  readonly onNewSession?: () => void;
  readonly onHistory?: () => void;
  readonly onRefreshSessions?: () => void;
  readonly onReadSession?: (summary: AiSessionSummary, signal: AbortSignal) => Promise<File>;
  readonly onClose?: () => void;
  readonly onOpenSession?: (summary: AiSessionSummary) => void;
  readonly onArchiveSession?: (summary: AiSessionSummary) => void;
  readonly onDeleteSession?: (summary: AiSessionSummary) => void;
  readonly onEditQueueItem?: import('./use-ai-session-controller').AiSessionController['editQueueItem'];
  readonly onUpdateQueueItem?: import('./use-ai-session-controller').AiSessionController['updateQueueItem'];
  readonly onDiscardQueueEdit?: (itemId: string) => void;
  readonly onRemoveQueueItem?: (item: AiInboxItem) => void;
  readonly onSteerQueueItem?: (item: AiInboxItem) => void;
  readonly onResumeQueueItem?: (item: AiInboxItem) => void;
  readonly onReorderQueueLane?: (lane: AiInboxItem['lane'], orderedItemIds: readonly string[]) => void;
  readonly onRenameSession?: (summary: AiSessionSummary, title: string) => void;
  readonly onBack?: () => void;
  readonly onOpenStoredOutput?: (node: import('@/lib/ai/conversation-node').AiConversationNodeOf<'tool'>, artifactId: string) => void;
  readonly onOpenArtifact?: (node: import('@/lib/ai/conversation-node').AiConversationNodeOf<'artifact'>) => void;
  readonly onScrollAnchorChange?: (anchor: AiScrollAnchor) => void;
  readonly onRouteReturnComplete?: () => void;
  readonly onApprove?: (options?: { readonly allowForSession?: boolean; readonly allowForHost?: boolean }) => void;
  readonly onReject?: (reason?: string) => void;
  readonly onOpenRollback?: (paths: readonly string[]) => void;
  readonly onOpenTurnChanges?: (turnKey: string, filePath?: string) => void;
  readonly messageRewind?: AiMessageRewindContextValue;
  readonly onLoadOlder?: () => void;
  readonly loadArtifact?: (sessionId: string, artifactId: string, maxBytes: number) => Promise<AgentArtifactResponse>;
}

export function AiWorkspaceRoot({
  mode,
  headerLeadingAction,
  hideHeaderModeIcon = false,
  headerSessionActions,
  headerActions,
  headerOverflowActions,
  headerBadge,
  headerContextControl,
  hideHistory = false,
  showTurnNavigation = false,
  imageControls, onPasteImages, hasImages, imageBusy, imageSubmissionId, imageLocked,
  submissionContext,
  view,
  contextWindow,
  maxOutputTokens,
  requestOutputTokens,
  restoringSession = false,
  contextSettling = restoringSession,
  scope,
  title,
  draft,
  defaultDraft,
  providerLabel,
  modelLabel,
  modelControl,
  permissionControl,
  askModeControl,
  workbenchTargets,
  selectedWorkbenchTargets,
  onSelectTarget,
  onMountFolder,
  executionSurfaceControl,
  sandboxToggleControl,
  executionSurfaceNotice,
  workspaceBar,
  workbenchFolderName,
  composerState,
  pendingNodes = [],
  announcement,
  navigation = createAiWorkspaceNavigationState(view?.summary.id ?? null),
  sessions = [],
  activeTerminalTargetIds,
  sandboxAgentSessionId,
  sessionsLoading = false,
  sessionsError = null,
  archivingSessionId = null,
  deletingSessionId = null,
  approvalDecision = null,
  approvalError = null,
  approvalArguments = null,
  approvalArgumentsLoading = false,
  approvalArgumentsError = null,
  onAnswerQuestion,
  onRefreshQuestionAnswer,
  onResolveSkillProposal,
  onInspectSkillTarget,
  onListFileReferences,
  onListProjectDirectories,
  onListSkills,
  skillsScopeKey,
  skillsNeedsRoot,
  projectTargetLabel,
  loadingOlder = false,
  queueMutation = null,
  onRetryQueueMutation,
  onDismissQueueMutation,
  renamingSessionId = null,
  renameError = null,
  canStartAgent = false,
  submissionDisabled = false,
  agentUnavailableReason: rawAgentUnavailableReason = null,
  agentUnavailableAction,
  agentUnavailableTone,
  terminalConflict = false,
  historyScopeLabel = null,
  terminalConnected = canStartAgent,
  terminalConnecting = false,
  terminalReconnecting = false,
  readOnlySession = false,
  historicalTargetUnavailable = false,
  historicalTerminalRecovery = null,
  onDraftChange,
  onSubmit,
  onSubmitGesture,
  onStop,
  onContinueOnReconnectedTerminal,
  onContinueInDirect,
  terminalReconnectBusy = false,
  terminalReconnectBusyVisible = terminalReconnectBusy,
  terminalReconnectDisabled = false,
  onReconnectTerminal,
  onStopAndReconnect,
  stoppingForReconnect = false,
  stopAndReconnectDisabled = false,
  historicalContinuationAvailable = false,
  historicalContinuationBusy = false,
  historicalContinuationError = null,
  onDismissError,
  onRetryFailedDraft,
  onDiscardFailedDraft,
  failedDraftRetryBlockedReason,
  onRetrySync,
  onOpenModel,
  onRetryModel,
  retryingModel = false,
  onWakeRetry,
  wakingRetry = false,
  onCompactSession,
  compactingSession = false,
  onNewSession,
  onHistory,
  onRefreshSessions,
  onReadSession,
  onClose,
  onOpenSession,
  onArchiveSession,
  onDeleteSession,
  onEditQueueItem,
  onUpdateQueueItem,
  onDiscardQueueEdit,
  onRemoveQueueItem,
  onSteerQueueItem,
  onResumeQueueItem,
  onReorderQueueLane,
  onRenameSession,
  onBack,
  onOpenStoredOutput,
  onOpenArtifact,
  onScrollAnchorChange,
  onRouteReturnComplete,
  onApprove,
  onReject,
  onOpenRollback,
  onOpenTurnChanges,
  messageRewind,
  onLoadOlder,
  loadArtifact,
}: AiWorkspaceRootProps): React.ReactNode {
  const { t, locale } = useI18n();
  const profileName = useAppStore((state) => state.profileName);
  const agentUnavailableReason = rawAgentUnavailableReason === null
    ? null : aiErrorMessage(rawAgentUnavailableReason, t);
  const rootRef = useRef<HTMLElement>(null);
  const composerEditorRef = useRef<ComposerEditorHandle>(null);
  const route = navigation.route;
  const sessionKind = view?.summary.kind ?? 'agent';
  const status = view?.status ?? composerState?.runtimeStatus ?? 'idle';
  const visibleNodes = view?.nodes ?? pendingNodes;
  const selectedSessionId = view?.summary.id ?? composerState?.sessionId
    ?? (route.kind === 'conversation' ? route.sessionId : null);
  useEffect(() => {
    if (!selectedSessionId) return;
    return () => toolLiveOutputStore.clearSession(selectedSessionId);
  }, [selectedSessionId]);
  const sessionLoading = !view && (restoringSession || selectedSessionId !== null) && visibleNodes.length === 0;
  const taskSteps = view?.snapshot.kind === 'agent'
    ? view.snapshot.value.task.plan?.steps ?? []
    : [];
  const surfaceMode = mode ?? 'agent';
  const workbenchWorkspaceMode = scope === 'workbench' && surfaceMode === 'agent' && Boolean(workbenchFolderName);
  const workbenchGeneralAgentMode = scope === 'workbench' && surfaceMode === 'agent' && !workbenchFolderName;
  const resolvedTitle = title ?? view?.summary.title
    ?? sessions.find((summary) => summary.id === selectedSessionId)?.title
    ?? t(scope === 'workbench'
      ? (workbenchWorkspaceMode || workbenchGeneralAgentMode ? 'ai.workbench.workspaceTitle' : 'ai.workbench.conversationTitle')
      : 'ai.newConversation');
  const heroTitle = scope === 'terminal'
    ? profileName
      ? t('agent.emptyTitleWithName', { name: profileName })
      : t('agent.emptyTitle')
    : workbenchWorkspaceMode
      ? profileName
        ? t('ai.workbench.workspaceEmptyTitleWithName', { name: profileName })
        : t('ai.workbench.workspaceEmptyTitle')
      : workbenchGeneralAgentMode
        ? profileName
          ? t('ai.workbench.generalEmptyTitleWithName', { name: profileName })
          : t('ai.workbench.generalEmptyTitle')
        : profileName
          ? t('ai.workbench.emptyTitleWithName', { name: profileName })
          : t('ai.workbench.emptyTitle');
  const heroDescription = scope === 'terminal'
    ? t('agent.emptyDescription')
    : workbenchWorkspaceMode
      ? t('ai.workbench.workspaceEmpty')
      : workbenchGeneralAgentMode
        ? t('ai.workbench.generalEmpty')
        : t('ai.workbench.empty');
  const subagent = view?.snapshot.value.header.subagent ?? view?.summary.subagent;
  const subagentReadOnly = Boolean(subagent && (readOnlySession || view?.snapshot.value.ended
    || view?.snapshot.value.archived || view?.summary.archived
    || ['completed', 'cancelled', 'failed'].includes(status)));
  const subagentInputMode = !subagent ? 'default'
    : subagent.continuable && !subagentReadOnly ? 'supplement' : 'hidden';
  const terminalRecovery = surfaceMode === 'agent' && !readOnlySession && !historicalTargetUnavailable
    ? terminalExecutionRecovery(view) : null;
  const showHistoricalRecoveryDock = Boolean(
    historicalTerminalRecovery
    && !subagent
    && !terminalRecovery
    && !terminalConflict
    && !onContinueOnReconnectedTerminal
    && readOnlySession
    && historicalTargetUnavailable
    && !historicalContinuationAvailable,
  );
  const composerInputMode = showHistoricalRecoveryDock ? 'hidden' : subagentInputMode;
  const focusComposerAfterRecoveryRef = useRef(false);
  useEffect(() => {
    focusComposerAfterRecoveryRef.current = false;
  }, [selectedSessionId]);
  useEffect(() => {
    if (!focusComposerAfterRecoveryRef.current || showHistoricalRecoveryDock || composerInputMode === 'hidden') return;
    focusComposerAfterRecoveryRef.current = false;
    const frame = requestAnimationFrame(() => {
      composerEditorRef.current?.element?.focus({ preventScroll: true });
      composerEditorRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [composerInputMode, showHistoricalRecoveryDock]);
  const canResolveApproval = (surfaceMode === 'agent' || Boolean(view?.pendingApproval))
    && view && !historicalTargetUnavailable
    && !view.snapshot.value.ended && !view.snapshot.value.archived && !view.summary.archived
    && (!readOnlySession || subagent?.continuable === false);
  const sessionTarget = view?.snapshot.value.header.target;
  const boundRemoteTerminalSessionId = !readOnlySession
    && !historicalTargetUnavailable
    && !subagent
    && surfaceMode === 'agent'
    && view?.snapshot.value.header.executionSurface === 'boundTerminal'
    && sessionTarget?.kind === 'remote'
    && !sessionTarget.sessionId.startsWith('direct-')
    ? sessionTarget.sessionId
    : null;
  const vimBridgeState = useTerminalVimBridgeState(boundRemoteTerminalSessionId);
  const [vimCommandCopied, setVimCommandCopied] = useState(false);
  const vimCopyTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (vimCopyTimerRef.current !== null) window.clearTimeout(vimCopyTimerRef.current);
  }, []);
  const managedSandboxTerminalId = useTerminalStore((state) => {
    if (sessionTarget?.localSandboxRequired !== 'macNono' || !selectedSessionId) return null;
    const match = state.sessions.find(
      (candidate) => candidate.ptyInfo?.sandboxBinding?.agentSessionId === selectedSessionId
        && candidate.status !== 'disconnected'
        && candidate.status !== 'error',
    );
    return match?.sessionId ?? findManagedSandboxTerminal(selectedSessionId)?.sessionId ?? null;
  });
  const effectiveInsertSessionId = !readOnlySession && !historicalTargetUnavailable
    ? (managedSandboxTerminalId ?? sessionTarget?.sessionId ?? null)
    : null;
  const terminalInsertTarget = useTerminalInsertTarget(effectiveInsertSessionId);
  const terminalInsertContext = useMemo(
    () => (terminalInsertTarget ? {
      targetName: terminalInsertTarget.targetName,
      insert: (code: string) => {
        const inserted = insertCommandIntoTerminal(terminalInsertTarget.sessionId, code);
        if (!inserted) toast.error(t('ai.workspace.question.actionInsertCommandFailed'));
        return inserted;
      },
    } : undefined),
    [terminalInsertTarget, t],
  );
  const historicalTargetLabel = sessionTarget?.kind === 'local'
    ? t('ai.workspace.localTarget')
    : sessionTarget && (terminalLoginLabel(sessionTarget) ?? sessionTarget.label ?? sessionTarget.host);
  const terminalContext = readOnlySession || historicalTargetUnavailable
    ? t('ai.terminal.readOnlyContext', { target: historicalTargetLabel || t('section.terminal') })
    : historyScopeLabel || terminalConnected || terminalConnecting || terminalReconnecting
      ? t(
        terminalConnected
          ? 'ai.terminal.connectedContext'
          : terminalReconnecting
            ? 'ai.terminal.reconnectingContext'
            : terminalConnecting
              ? 'ai.terminal.connectingContext'
              : 'ai.terminal.disconnectedContext',
        { target: historyScopeLabel ?? t('section.terminal') },
      )
      : t('ai.terminal.noTerminalContext');
  const headerContext = !mode
    ? t(scope === 'terminal' ? 'section.terminal' : 'section.workbench')
    : scope === 'workbench'
      ? (surfaceMode === 'agent' && workbenchFolderName
        ? t('ai.workbench.workspaceScopeDescription', { folder: workbenchFolderName })
        : t('ai.workbench.scopeDescription'))
      : surfaceMode === 'agent' ? terminalContext : t('ai.workbench.scopeDescription');
  const availabilityHintId = useId();
  const unsettledReconnectRecovery = Boolean(
    readOnlySession
    && onContinueOnReconnectedTerminal
    && (status === 'running' || status === 'waiting' || (view?.inbox?.length ?? 0) > 0),
  );
  const allowStop = !readOnlySession || unsettledReconnectRecovery;
  const allowQueueControls = surfaceMode === 'agent' && (!readOnlySession || unsettledReconnectRecovery);
  const canMutateQueue = Boolean(
    view
    && !terminalRecovery
    && (!readOnlySession || unsettledReconnectRecovery)
    && !view.summary.archived
    && (!view.snapshot.value.ended || view.status === 'failed'),
  );
  const historicalComposerEnabled = readOnlySession && historicalContinuationAvailable;
  const historicalComposerDisplay = readOnlySession
    && (historicalComposerEnabled || !onContinueOnReconnectedTerminal);
  const activeComposerState = historicalComposerDisplay && composerState ? {
    ...composerState,
    phase: historicalContinuationBusy ? 'submitting' as const : 'idle' as const,
    runtimeStatus: 'idle' as const,
    sessionId: historicalComposerEnabled ? null : composerState.sessionId,
    terminal: !historicalComposerEnabled,
    waitingApproval: false,
    waitingQuestion: false,
    detached: null,
    pendingSubmissions: [],
    failedDrafts: [],
  } : composerState;
  const pendingSubmissions = activeComposerState?.pendingSubmissions;
  const submittedOperationId = pendingSubmissions?.[pendingSubmissions.length - 1]?.clientOperationId;
  const conversationNodes = useMemo(() => {
    // A detached historical session may have no final event (for example after
    // process exit). Preserve its output without presenting it as still live.
    // One-shot subagents are read-only even while their output is still live.
    const transcriptNodes = visibleNodes.filter(node => node.kind !== 'runtimeArtifacts');
    const nodes: readonly AiConversationNode[] = historicalTargetUnavailable
      ? transcriptNodes.map(historicalOutput) : transcriptNodes;
    return (
      surfaceMode === 'ask'
        ? askConversationNodes(nodes)
        : omitSystemPrompts(
          omitApprovalMarkers(
            nodes,
            view?.snapshot.kind === 'agent' && view.snapshot.value.header.permissionMode === 'operator',
          ),
        )
    );
  }, [historicalTargetUnavailable, surfaceMode, view?.snapshot, visibleNodes]);
  const hero = !sessionLoading && conversationNodes.length === 0
    && status === 'idle' && composerState?.phase !== 'submitting';
  const promptHistoryCacheRef = useRef<{
    readonly users: readonly { readonly key: string; readonly content: string; readonly delivery: string | undefined }[];
    readonly history: readonly string[];
  }>({ users: [], history: [] });
  const promptHistory = useMemo(() => {
    const users: { readonly key: string; readonly content: string; readonly delivery: string | undefined }[] = [];
    for (const node of conversationNodes) {
      if (node.kind !== 'userMessage' || node.delivery === 'failed') continue;
      users.push({ key: node.key, content: node.content, delivery: node.delivery });
    }
    const previous = promptHistoryCacheRef.current;
    if (
      previous.users.length === users.length
      && previous.users.every((entry, index) => (
        entry.key === users[index]?.key
        && entry.content === users[index]?.content
        && entry.delivery === users[index]?.delivery
      ))
    ) {
      return previous.history;
    }
    const history: string[] = [];
    for (const entry of users) {
      const text = decodeDocumentMessage(entry.content).text.trim();
      if (!text) continue;
      if (history[history.length - 1] !== text) history.push(text);
    }
    promptHistoryCacheRef.current = { users, history };
    return history;
  }, [conversationNodes]);
  const quickHeroActions = useMemo<readonly AiEmptyHeroQuickAction[]>(() => {
    if (readOnlySession || submissionDisabled || !onDraftChange) return [];
    if (scope === 'workbench') {
      if (workbenchWorkspaceMode) return [];
      const actions: AiEmptyHeroQuickAction[] = [];
      if (onMountFolder) {
        actions.push({
          id: 'workbench:mount-folder',
          label: t('ai.workbench.quickActions.mountFolder'),
          description: t('ai.workbench.quickActions.mountFolderDesc'),
        });
      }
      if (workbenchTargets && workbenchTargets.length > 0) {
        actions.push({
          id: 'workbench:mention-target',
          label: t('ai.workbench.quickActions.mentionTarget'),
          description: t('ai.workbench.quickActions.mentionTargetDesc'),
        });
      }
      actions.push({
        id: 'workbench:ssh-troubleshoot',
        label: t('ai.workbench.quickActions.sshTroubleshoot'),
        description: t('ai.workbench.quickActions.sshTroubleshootDesc'),
      });
      return actions;
    }
    if (surfaceMode !== 'agent') return [];
    const curated = [
      { command: 'system-status', labelKey: 'agent.emptyQuickSkill.systemStatus' as const },
      { command: 'service-diagnosis', labelKey: 'agent.emptyQuickSkill.serviceDiagnosis' as const },
      { command: 'docker-diagnosis', labelKey: 'agent.emptyQuickSkill.dockerDiagnosis' as const },
      { command: 'log-triage', labelKey: 'agent.emptyQuickSkill.logTriage' as const },
    ];
    return curated.flatMap(({ command, labelKey }) => {
      const skill = builtinSkills.find((entry) => entry.name === command);
      if (!skill) return [];
      return [{
        id: command,
        command,
        label: t(labelKey),
        description: locale === 'zh-CN' ? skill.descriptionZh : skill.description,
      }];
    });
  }, [locale, onDraftChange, onMountFolder, readOnlySession, scope, submissionDisabled, surfaceMode, t, workbenchTargets, workbenchWorkspaceMode]);
  useEffect(() => {
    const handleFocusComposer = (): void => {
      if (rootRef.current?.closest('[hidden]')) return;
      if (route.kind !== 'conversation') {
        onBack?.();
      }
      requestAnimationFrame(() => {
        const editor = composerEditorRef.current;
        if (!editor) return;
        editor.element?.focus({ preventScroll: true });
        editor.focus();
        const end = editor.value.length;
        editor.setSelectionRange(end, end);
      });
    };
    document.addEventListener('shellspan:focus-ai-composer', handleFocusComposer);
    return () => document.removeEventListener('shellspan:focus-ai-composer', handleFocusComposer);
  }, [onBack, route.kind]);

  const conversationRef = useRef<AiConversationHandle | null>(null);
  const latestRawDraftRef = useRef(composerState?.draft ?? draft ?? '');
  latestRawDraftRef.current = composerState?.draft ?? draft ?? '';
  const canQuoteConversationSelection = !readOnlySession
    && !historicalTargetUnavailable
    && composerInputMode !== 'hidden'
    && Boolean(onDraftChange);
  const handleQuoteSelection = useCallback((selectedText: string, sourceId?: string): void => {
    if (!onDraftChange) return;
    const next = appendInlineQuoteToDraft(latestRawDraftRef.current, selectedText, sourceId);
    if (next.rawDraft === latestRawDraftRef.current) return;
    latestRawDraftRef.current = next.rawDraft;
    onDraftChange(next.rawDraft);
    // Focus synchronously ahead of any context-menu unmount cleanup, then move
    // the caret to the end once Lexical adopts the updated draft.
    composerEditorRef.current?.element?.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      const editor = composerEditorRef.current;
      if (!editor) return;
      editor.element?.focus({ preventScroll: true });
      editor.focus();
      const end = editor.value.length;
      editor.setSelectionRange(end, end);
    });
  }, [onDraftChange]);
  const handleNavigateQuote = useCallback((target: QuoteNavigationTarget): void => {
    if (route.kind !== 'conversation') {
      onBack?.();
      requestAnimationFrame(() => {
        conversationRef.current?.scrollToQuote(target);
      });
      return;
    }
    conversationRef.current?.scrollToQuote(target);
  }, [onBack, route.kind]);

  const handleSelectHeroQuickAction = (action: AiEmptyHeroQuickAction): void => {
    const focusComposerEnd = (): void => {
      requestAnimationFrame(() => {
        const editor = composerEditorRef.current;
        if (!editor) return;
        editor.element?.focus({ preventScroll: true });
        editor.focus();
        const end = editor.value.length;
        editor.setSelectionRange(end, end);
      });
    };
    if (action.id === 'workbench:mount-folder') {
      onMountFolder?.();
      return;
    }
    if (!onDraftChange) return;
    const currentRaw = composerState?.draft ?? draft ?? '';
    const current = decodeDocumentMessage(currentRaw);
    if (action.id === 'workbench:mention-target') {
      const nextText = current.text.endsWith('@')
        ? current.text
        : `${current.text}${current.text && !/\s$/u.test(current.text) ? ' ' : ''}@`;
      onDraftChange(encodeDocumentMessage(nextText, current.documents, false, current.skills));
      focusComposerEnd();
      return;
    }
    if (action.id === 'workbench:ssh-troubleshoot') {
      const prompt = t('ai.workbench.quickActions.sshTroubleshootPrompt');
      onDraftChange(encodeDocumentMessage(prompt, current.documents, false, current.skills));
      focusComposerEnd();
      return;
    }
    if (!action.command) return;
    const trimmed = current.text.trim();
    const nextText = trimmed ? `${current.text}${/\s$/u.test(current.text) ? '' : ' '}/${action.command} ` : `/${action.command} `;
    const nextSkills = current.skills?.includes(action.command)
      ? current.skills
      : [...(current.skills ?? []), action.command];
    onDraftChange(encodeDocumentMessage(nextText, current.documents, false, nextSkills));
    focusComposerEnd();
  };
  const firstSubmitTransition = useFirstSubmitTransition(hero, imageBusy, submissionContext);
  const sessionLedgerKey = view ? sessionRouteKey(view.summary.kind, view.summary.id) : null;
  const [conversationIdentity, setConversationIdentity] = useState({
    context: submissionContext, sessionId: selectedSessionId, generation: 0,
  });
  if (conversationIdentity.context !== submissionContext
    || conversationIdentity.sessionId !== selectedSessionId) {
    // The controller keeps this context through creation and replaces it on
    // navigation. Adopting the new session must not restart the scroller.
    const adoptingSession = submissionContext !== undefined
      && conversationIdentity.context === submissionContext
      && conversationIdentity.sessionId === null && selectedSessionId !== null;
    setConversationIdentity({
      context: submissionContext, sessionId: selectedSessionId,
      generation: conversationIdentity.generation + (adoptingSession ? 0 : 1),
    });
  }
  const scrollAnchor = sessionLedgerKey
    ? navigation.scrollAnchorBySession[sessionLedgerKey]
    : undefined;
  const artifactDetailsNode = route.kind === 'artifactDetails'
    ? conversationArtifacts(view?.nodes ?? []).find((node) => node.artifactId === route.artifactId)
    : undefined;
  const toolProcessNodesCacheRef = useRef<readonly AiConversationNode[]>([]);
  const stableToolProcessNodes = useMemo(() => {
    const next: AiConversationNode[] = [];
    for (const node of view?.nodes ?? []) {
      if (node.kind === 'turnProcess') next.push(node);
    }
    const previous = toolProcessNodesCacheRef.current;
    if (
      previous.length === next.length
      && previous.every((entry, index) => {
        const candidate = next[index];
        return entry.kind === 'turnProcess'
          && candidate?.kind === 'turnProcess'
          && entry.key === candidate.key
          && entry.children === candidate.children;
      })
    ) {
      return previous;
    }
    toolProcessNodesCacheRef.current = next;
    return next;
  }, [view?.nodes]);
  const subagentActivityNodes = view?.subagentActivityNodes ?? view?.activityNodes;
  const toolCorrelation = useMemo(
    () => correlateSubagentToolSessions(
      stableToolProcessNodes,
      subagentActivityNodes ?? [],
      view?.subagents ?? [],
      sessions,
    ),
    [sessions, stableToolProcessNodes, subagentActivityNodes, view?.subagents],
  );
  const lineageSummary = view?.summary;
  const lineageView = useMemo(
    () => (view && lineageSummary
      ? { summary: lineageSummary, status: view.status, subagents: view.subagents }
      : null),
    // Depend on stable summary identity/metadata fields rather than `updatedAt`,
    // which ticks on every streaming chunk and would otherwise rebuild lineage
    // and invalidate AiSubagentContext at 60Hz.
    [
      Boolean(view),
      lineageSummary?.id,
      lineageSummary?.title,
      lineageSummary?.status,
      lineageSummary?.scopeKey,
      lineageSummary?.targetId,
      lineageSummary?.parentSessionId,
      lineageSummary?.subagent?.descriptorId,
      lineageSummary?.subagent?.role,
      lineageSummary?.subagent?.continuable,
      lineageSummary?.subagent?.depth,
      view?.status,
      view?.subagents,
    ],
  );
  const lineage = useMemo(
    () => buildSubagentLineage(lineageView, sessions, toolCorrelation.goalByChildId),
    [lineageView, sessions, toolCorrelation.goalByChildId],
  );
  const activeSubagentEntries = useMemo(
    () => (lineage ? filterActiveSubagentEntries(lineage.currentChildren) : []),
    [lineage],
  );
  const activeWorkspaceTasks = useMemo(
    () => selectActiveWorkspaceTasks({
      sessions,
      currentView: view,
      activeTargetIds: activeTerminalTargetIds,
      sandboxAgentSessionId,
    }),
    [activeTerminalTargetIds, sandboxAgentSessionId, sessions, view],
  );
  const activeTasksSwitcher = useMemo(() => {
    if (subagent || !onOpenSession || !shouldShowActiveTasksSwitcher(activeWorkspaceTasks, selectedSessionId)) {
      return undefined;
    }
    return (
      <AiActiveTasksSwitcher
        tasks={activeWorkspaceTasks}
        currentSessionId={selectedSessionId}
        onOpen={onOpenSession}
        onRefresh={onRefreshSessions}
      />
    );
  }, [activeWorkspaceTasks, onOpenSession, onRefreshSessions, selectedSessionId, subagent]);
  const [expandedDockStrips, setExpandedDockStrips] = useState<Readonly<Record<string, 'tasks' | 'subagents'>>>({});
  const dockStripScopeId = lineage?.current.id ?? selectedSessionId ?? '__default__';
  const expandedDockStrip = expandedDockStrips[dockStripScopeId] ?? null;
  const setDockStripOpen = (strip: 'tasks' | 'subagents', open: boolean): void => {
    setExpandedDockStrips((current) => {
      if (open) {
        if (current[dockStripScopeId] === strip) return current;
        return { ...current, [dockStripScopeId]: strip };
      }
      if (current[dockStripScopeId] !== strip) return current;
      const next = { ...current };
      delete next[dockStripScopeId];
      return next;
    });
  };
  const activeBlockingApproval = canResolveApproval ? view.pendingApproval : undefined;
  const activeBlockingQuestion = readOnlySession ? undefined : view?.pendingQuestion;
  const blockingPromptKey = activeBlockingApproval
    ? `approval:${activeBlockingApproval.approvalId}`
    : activeBlockingQuestion
      ? `question:${activeBlockingQuestion.identity.questionRequestId}`
      : null;
  const lastBlockingPromptByScopeRef = useRef<Map<string, string | null>>(new Map());
  useEffect(() => {
    const previous = lastBlockingPromptByScopeRef.current.get(dockStripScopeId) ?? null;
    if (blockingPromptKey !== null && previous !== blockingPromptKey) {
      setExpandedDockStrips((current) => {
        if (!(dockStripScopeId in current)) return current;
        const next = { ...current };
        delete next[dockStripScopeId];
        return next;
      });
    }
    lastBlockingPromptByScopeRef.current.set(dockStripScopeId, blockingPromptKey);
  }, [blockingPromptKey, dockStripScopeId]);
  const currentSubagentBudgetExhausted = childBudgetExhausted(view?.snapshot.value);
  const subagentContextValue = useMemo(
    () => ({
      lineage,
      toolChildSessionIds: toolCorrelation.toolChildSessionIds,
      onOpenSession,
    }),
    [lineage, onOpenSession, toolCorrelation.toolChildSessionIds],
  );
  const subagentNav: AiSessionHeaderSubagentNav | undefined = useMemo(() => {
    if (!subagent || !lineage || !onOpenSession) return undefined;
    const parent = lineage.parent;
    const roleLabel = subagentRoleLabel(subagent.role, t);
    const modeStatus = `${subagentModeLabel(subagent.continuable, currentSubagentBudgetExhausted, t)} · ${subagentStatusLabel(status, t)}`;
    const ancestors = lineage.trail.slice(0, -1).map((item) => item.title).join(' / ');
    return {
      roleLabel,
      subtitle: ancestors ? `${ancestors} · ${modeStatus}` : modeStatus,
      subtitleTooltip: [...lineage.trail.map((item) => item.title), modeStatus].join(' · '),
      ...(parent ? {
        backLabel: t(
          parent.id === lineage.root.id
            ? 'ai.workspace.subagents.backToMain'
            : 'ai.workspace.subagents.backToParent',
          { title: parent.title },
        ),
        onBack: () => onOpenSession(parent),
      } : {}),
      switcher: (
        <AiSubagentCatalog
          root={lineage.root}
          current={lineage.current}
          entries={lineage.entries}
          currentBudgetExhausted={currentSubagentBudgetExhausted}
          onOpen={onOpenSession}
          onRefresh={onRefreshSessions}
        />
      ),
      hideSessionChrome: Boolean(parent),
    };
  }, [currentSubagentBudgetExhausted, lineage, onOpenSession, onRefreshSessions, status, subagent, t]);

  useEffect(() => {
    const target = navigation.returnFocus;
    if (route.kind !== 'conversation' || !target) return;
    const frame = requestAnimationFrame(() => {
      const node = [...(rootRef.current?.querySelectorAll<HTMLElement>('[data-ai-node-key]') ?? [])]
        .find((candidate) => candidate.dataset.aiNodeKey === target.nodeKey);
      node?.querySelector<HTMLElement>('[data-ai-node-action]')?.focus({ preventScroll: true });
      onRouteReturnComplete?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [navigation.returnFocus, onRouteReturnComplete, route.kind]);

  // Update the icon inset and text padding in the same render as the action.
  const resolvedAvailabilityAction = agentUnavailableAction ?? (
    terminalConflict ? 'none'
      : (onStopAndReconnect || onReconnectTerminal) ? 'reconnect'
        : onContinueInDirect ? 'continueInDirect'
          : onContinueOnReconnectedTerminal ? 'continue'
            : !readOnlySession && canStartAgent && onOpenModel ? 'openSettings'
              : 'none'
  );
  const availabilityWarning = terminalConflict || agentUnavailableTone === 'warning';
  const showReconnectBusy = terminalReconnectBusyVisible;
  const verificationReady = t('ai.workspace.reconnectAvailable');
  const verificationPending = t('ai.workspace.reconnectChecking');
  const availabilityDescription = agentUnavailableReason ?? (onContinueOnReconnectedTerminal
    ? verificationReady
    : t('ai.workspace.sessions.previousTerminalReadOnly'));
  const hasDualAvailabilityActions = resolvedAvailabilityAction === 'reconnect'
    && Boolean(onReconnectTerminal && onContinueInDirect);
  const availabilityAction = resolvedAvailabilityAction === 'reconnect' && (onStopAndReconnect || onReconnectTerminal)
    ? onStopAndReconnect && !onContinueInDirect
      ? (
        <AiNoticeAction
          disabled={Boolean(stoppingForReconnect || stopAndReconnectDisabled)}
          aria-busy={stoppingForReconnect || undefined}
          onClick={onStopAndReconnect}
        >
          <StableContent
            className="justify-items-end"
            active={stoppingForReconnect ? 1 : 0}
            variants={[
              t('ai.workspace.status.stopAndReconnect'),
              t('ai.workspace.terminalRecovery.stopping'),
            ]}
          />
        </AiNoticeAction>
      )
      : onContinueInDirect && onReconnectTerminal
        ? (
          <span className="mt-0.5 flex basis-full flex-wrap items-center gap-3">
            <AiNoticeAction disabled={terminalReconnecting || terminalReconnectDisabled} onClick={onReconnectTerminal}>
              {t('ai.workspace.status.reconnect')}
            </AiNoticeAction>
            <AiNoticeAction
              className="text-muted-foreground hover:text-foreground"
              disabled={terminalReconnecting}
              onClick={onContinueInDirect}
            >
              {t('ai.workspace.continueInDirect')}
            </AiNoticeAction>
          </span>
        )
        : onReconnectTerminal
          ? (
            <AiNoticeAction disabled={terminalReconnecting || terminalReconnectDisabled} onClick={onReconnectTerminal}>
              {t('ai.workspace.status.reconnect')}
            </AiNoticeAction>
          )
          : null
    : resolvedAvailabilityAction === 'continueInDirect' && onContinueInDirect
      ? <AiNoticeAction onClick={onContinueInDirect}>{t('ai.workspace.continueInDirect')}</AiNoticeAction>
      : resolvedAvailabilityAction === 'continue' && onContinueOnReconnectedTerminal
        ? <AiNoticeAction
          disabled={showReconnectBusy}
          aria-busy={terminalReconnectBusy || undefined}
          aria-label={showReconnectBusy ? verificationPending : undefined}
          onClick={onContinueOnReconnectedTerminal}>
          <span className="inline-grid place-items-center">
            <span
              className={cn('col-start-1 row-start-1', showReconnectBusy && 'invisible')}
              aria-hidden={showReconnectBusy || undefined}
            >
              {t('ai.workspace.continueOnReconnectedTerminal')}
            </span>
            {showReconnectBusy && (
              <Spinner aria-hidden="true" className="col-start-1 row-start-1 size-3" />
            )}
          </span>
        </AiNoticeAction>
        : resolvedAvailabilityAction === 'openSettings' && onOpenModel
          ? <AiNoticeAction onClick={onOpenModel}>{t('ai.workspace.status.openSettings')}</AiNoticeAction>
          : null;
  const availabilityCopyClass = cn(
    'min-w-0 flex-1',
    hasDualAvailabilityActions ? 'basis-full' : 'basis-48',
  );

  const canContinueGeneration = Boolean(
    onSubmit
    && !submissionDisabled
    && !readOnlySession
    && !historicalTargetUnavailable
    && status !== 'running'
    && status !== 'waiting',
  );
  const latestInterruptedAssistantKey = useMemo(() => {
    if (!canContinueGeneration) return null;
    for (let index = conversationNodes.length - 1; index >= 0; index -= 1) {
      const node = conversationNodes[index];
      if (node.kind === 'userMessage') return null;
      if (node.kind === 'assistantMessage') {
        return node.state === 'cancelled' || node.state === 'interrupted' || node.partialReason === 'outputLimit'
          ? node.key
          : null;
      }
      if (node.kind === 'turnProcess') {
        if (node.status === 'completed') return null;
        for (let childIndex = node.children.length - 1; childIndex >= 0; childIndex -= 1) {
          const child = node.children[childIndex];
          if (child.kind === 'assistantMessage') {
            return child.state === 'cancelled' || child.state === 'interrupted' || child.partialReason === 'outputLimit'
              ? child.key
              : null;
          }
        }
      }
    }
    return null;
  }, [canContinueGeneration, conversationNodes]);
  const failureRecovery = useMemo(
    () => (view && (!readOnlySession || Boolean(subagent)) && !historicalTargetUnavailable
      ? latestFailureRecovery(view)
      : null),
    [historicalTargetUnavailable, readOnlySession, subagent, view],
  );
  const failureRecoveryHandlesPartial = Boolean(
    onRetryModel && failureRecovery?.kind === 'retry' && failureRecovery.hasPartialText,
  );
  const continueGenerationContext = useMemo(
    () => (latestInterruptedAssistantKey && !failureRecoveryHandlesPartial ? {
      latestAssistantKey: latestInterruptedAssistantKey,
      busy: activeComposerState?.phase === 'submitting' || activeComposerState?.phase === 'stopping',
      onContinue: () => { void onSubmit?.({ content: t('ai.workspace.continuePrompt') }); },
    } : undefined),
    [activeComposerState?.phase, failureRecoveryHandlesPartial, latestInterruptedAssistantKey, onSubmit, t],
  );
  const canExportMarkdown = useMemo(
    () => !hero && hasExportableConversationMessages(conversationNodes),
    [conversationNodes, hero],
  );
  const handleExportMarkdown = (): void => {
    const markdown = formatConversationMarkdown({
      title: resolvedTitle,
      nodes: conversationNodes,
      userLabel: t('ai.message.user'),
      assistantLabel: t('ai.message.assistant'),
      questionLabel: t('ai.workspace.question.historyTitle'),
      answerLabel: t('ai.workspace.question.answer'),
      cancelledLabel: t('ai.workspace.question.cancelled'),
      actionStatusLabels: {
        completed: t('ai.workspace.question.actionStatus.completed'),
        change_plan: t('ai.workspace.question.actionStatus.change_plan'),
        cancelled: t('ai.workspace.question.actionStatus.cancelled'),
      },
    });
    if (!markdown) return;
    const fileName = exportConversationFileName(resolvedTitle);
    if (isTauriRuntime()) {
      void invokeExportLogFile(fileName, markdown).then((savedPath) => {
        if (!savedPath) return;
        const revealLabel = t(getPlatform() === 'macos' ? 'ai.path.revealFinder' : 'ai.path.revealExplorer');
        toast.success(t('ai.workspace.export.success'), {
          action: {
            label: revealLabel,
            onClick: () => { void invokeRevealPath(savedPath); },
          },
        });
      }).catch(() => {
        toast.error(t('ai.workspace.export.failed'));
      });
      return;
    }
    try {
      const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      toast.success(t('ai.workspace.export.success'));
    } catch {
      toast.error(t('ai.workspace.export.failed'));
    }
  };

  const showVimBridgeAttachNotice = useMemo(
    () => Boolean(
      boundRemoteTerminalSessionId
      && !vimBridgeState.vimAttached
      && !activeBlockingApproval
      && !activeBlockingQuestion
      && status !== 'running'
      && status !== 'waiting'
      && latestTurnNeedsVimBridgeActivation(conversationNodes),
    ),
    [
      activeBlockingApproval,
      activeBlockingQuestion,
      boundRemoteTerminalSessionId,
      conversationNodes,
      status,
      vimBridgeState.vimAttached,
    ],
  );
  const handleActivateVimBridge = (): void => {
    if (!boundRemoteTerminalSessionId) return;
    void activateVimBridgeInTerminal(boundRemoteTerminalSessionId).then((sent) => {
      if (!sent) toast.error(t('ai.workspace.vimBridge.attachFailed'));
    }).catch(() => {
      toast.error(t('ai.workspace.vimBridge.attachFailed'));
    });
  };
  const handleCopyVimBridgeCommand = (): void => {
    void navigator.clipboard.writeText(VIM_BRIDGE_ACTIVATION_COMMAND).then(() => {
      setVimCommandCopied(true);
      if (vimCopyTimerRef.current !== null) window.clearTimeout(vimCopyTimerRef.current);
      vimCopyTimerRef.current = window.setTimeout(() => {
        vimCopyTimerRef.current = null;
        setVimCommandCopied(false);
      }, 1500);
    }).catch(() => {
      toast.error(t('ai.workspace.question.actionCopyFailed'));
    });
  };
  const editorAttachedBadge = vimBridgeState.vimAttached ? (
    <Badge
      variant="outline"
      size="sm"
      className="shrink-0 gap-1"
      data-slot="ai-editor-attached-badge"
    >
      <span className="size-1.5 shrink-0 rounded-full bg-app-success" aria-hidden="true" />
      {t(
        vimBridgeState.vimEditor === 'neovim'
          ? 'ai.workspace.vimBridge.attachedNeovim'
          : 'ai.workspace.vimBridge.attachedVim',
      )}
    </Badge>
  ) : undefined;

  const uncertainRemoteReceipt = useMemo(
    () => (failureRecovery?.uncertainEffects
      ? latestUncertainRemoteReceipt(conversationNodes, failureRecovery.turnId)
      : null),
    [conversationNodes, failureRecovery?.turnId, failureRecovery?.uncertainEffects],
  );
  const inspectReadOnlyRemote = view?.snapshot.value.header.target?.kind === 'remote'
    || Boolean(uncertainRemoteReceipt);
  const failureRecoveryContextValue = useMemo(() => ({
    recovery: failureRecovery,
    busy: retryingModel || activeComposerState?.phase === 'submitting' || activeComposerState?.phase === 'stopping',
    onRetry: onRetryModel,
    onSettings: onOpenModel,
    inspectReadOnlyRemote,
    onInspectReadOnly: canContinueGeneration && !subagent && failureRecovery?.uncertainEffects
      ? () => {
          const content = uncertainRemoteReceipt
            ? t('ai.error.recovery.inspectReadOnlyReceiptPrompt', {
                pidFile: uncertainRemoteReceipt.pidFile,
                exitFile: uncertainRemoteReceipt.exitFile,
              })
            : t(inspectReadOnlyRemote
                ? 'ai.error.recovery.inspectReadOnlyPrompt'
                : 'ai.error.recovery.inspectReadOnlyLocalPrompt');
          void onSubmit?.({ content });
        }
      : undefined,
  }), [activeComposerState?.phase, canContinueGeneration, failureRecovery, inspectReadOnlyRemote, onOpenModel, onRetryModel, onSubmit, retryingModel, subagent, t, uncertainRemoteReceipt]);
  const failedDraftRecoveryContextValue = useMemo(() => ({
    composerState,
    syncRecovery: view?.syncRecovery,
    onRetrySync,
    onRetryFailedDraft: readOnlySession ? undefined : onRetryFailedDraft,
    onDiscardFailedDraft: readOnlySession ? undefined : onDiscardFailedDraft,
    failedDraftRetryBlockedReason,
  }), [composerState, failedDraftRetryBlockedReason, onDiscardFailedDraft, onRetryFailedDraft, onRetrySync, readOnlySession, view?.syncRecovery]);

  const turnChangesExternalHandler = useMemo<AiTurnChangesExternalHandler | null>(
    () => (onOpenTurnChanges ? { onOpenTurnChanges } : null),
    [onOpenTurnChanges],
  );

  const memoryTargetProfileId = view?.snapshot.value.header.target?.kind === 'remote'
    ? (view.snapshot.value.header.target.profileId ?? null)
    : null;
  const memoryTargetHostLabel = useMemo(() => {
    const target = view?.snapshot.value.header.target;
    if (target?.kind !== 'remote') return null;
    if (target.username && target.host) {
      return target.port ? `${target.username}@${target.host}:${target.port}` : `${target.username}@${target.host}`;
    }
    return target.host ?? target.label ?? null;
  }, [view?.snapshot.value.header.target]);
  const [memoryCounts, setMemoryCounts] = useState<ActiveMemoryCounts | null>(null);
  const [memoryDialogOpen, setMemoryDialogOpen] = useState(false);
  useEffect(() => {
    if (!isTauriRuntime() || subagent) {
      setMemoryCounts(null);
      setMemoryDialogOpen(false);
      return;
    }
    let cancelled = false;
    const loadCounts = () => {
      void invokeActiveMemoryCounts(memoryTargetProfileId)
        .then((counts) => {
          if (!cancelled) setMemoryCounts(counts);
        })
        .catch(() => {
          if (!cancelled) setMemoryCounts(null);
        });
    };
    loadCounts();
    window.addEventListener(AGENT_MEMORY_UPDATED_EVENT, loadCounts);
    return () => {
      cancelled = true;
      window.removeEventListener(AGENT_MEMORY_UPDATED_EVENT, loadCounts);
    };
  }, [memoryTargetProfileId, subagent]);

  const memoryDialogInitialTab = memoryTargetProfileId && (
    (memoryCounts?.hostCount ?? 0) > 0 || (memoryCounts?.userCount ?? 0) === 0
  )
    ? 'host'
    : 'user';

  const memoryBadge = useMemo(() => {
    if (!memoryCounts) return null;
    const total = memoryCounts.hostCount + memoryCounts.userCount;
    if (total <= 0) return null;
    const tooltip = memoryCounts.hostCount > 0
      ? t('ai.workspace.memoryBadge.tooltip', {
          hostCount: memoryCounts.hostCount,
          userCount: memoryCounts.userCount,
        })
      : t('ai.workspace.memoryBadge.tooltipUserOnly', {
          userCount: memoryCounts.userCount,
        });
    return (
      <Tooltip>
        <TooltipTrigger
          render={(
            <Badge
              variant="secondary"
              size="sm"
              render={(
                <button
                  type="button"
                  aria-haspopup="dialog"
                  aria-expanded={memoryDialogOpen}
                  onClick={() => setMemoryDialogOpen(true)}
                />
              )}
              data-slot="ai-session-memory-badge"
              className={cn(
                'shrink-0 cursor-pointer hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                BADGE_TONES.neutral,
              )}
            >
              {t('ai.workspace.memoryBadge.label', { count: total })}
            </Badge>
          )}
        />
        <TooltipContent>{tooltip}</TooltipContent>
      </Tooltip>
    );
  }, [memoryCounts, memoryDialogOpen, t]);

  return (
    <section
      ref={rootRef}
      data-slot="ai-workspace-root"
      data-phase={hero ? 'hero' : 'active'}
      data-session-kind={sessionKind}
      data-session-id={view?.summary.id}
      data-ai-mode={surfaceMode}
      className="ai-workspace-root flex size-full min-h-0 min-w-0 flex-col overflow-x-hidden"
      aria-label={t('ai.workspace')}
    >
      {route.kind === 'artifactDetails' ? (
        <AiArtifactDetails
          sessionId={route.sessionId}
          node={artifactDetailsNode?.kind === 'artifact' ? artifactDetailsNode : null}
          artifactId={route.sourceToolKey ? route.artifactId : undefined}
          title={route.sourceToolKey ? t('ai.workspace.details.output') : undefined}
          load={loadArtifact ?? (() => Promise.reject(new Error(t('ai.workspace.details.artifactUnavailable'))))}
          onBack={() => onBack?.()}
          onClose={onClose}
        />
      ) : null}
      <SurfaceVisibilityProvider visible={route.kind !== 'artifactDetails'}>
      <Activity mode={route.kind === 'artifactDetails' ? 'hidden' : 'visible'}>
      <div
        data-slot="ai-workspace-header-container"
        className="@container/ai-workspace min-w-0 shrink-0"
      >
        <AiSessionHeader
          leadingAction={headerLeadingAction}
          hideModeIcon={hideHeaderModeIcon}
          sessionActions={headerSessionActions}
          extraActions={headerActions}
          overflowActions={headerOverflowActions}
          activeTasksSwitcher={activeTasksSwitcher}
          editorBadge={editorAttachedBadge}
          sandboxBadge={headerBadge}
          memoryBadge={memoryBadge}
          title={resolvedTitle}
          context={headerContext}
          contextControl={headerContextControl}
          status={status}
          mode={surfaceMode}
          subagentNav={subagentNav}
          onClose={onClose}
          onHistory={hideHistory ? undefined : onHistory}
          historyOpen={hideHistory ? false : route.kind === 'sessions'}
          onHistoryClose={onBack}
          historyContent={(
            <AiSessionBrowser
              compact
              sessions={sessions}
              activeSessionKey={sessionLedgerKey}
              loading={sessionsLoading}
              error={sessionsError}
              archivingId={archivingSessionId}
              deletingId={deletingSessionId}
              renamingId={renamingSessionId}
              renameError={renameError}
              canStartAgent={canStartAgent}
              agentUnavailableReason={agentUnavailableReason ?? (terminalConnecting || terminalReconnecting ? t('agent.availability.terminalConnecting') : null)}
              scopeLabel={historyScopeLabel}
              onBack={() => onBack?.()}
              onNew={() => onNewSession?.()}
              onRefresh={() => onRefreshSessions?.()}
              onOpen={(summary) => onOpenSession?.(summary)}
              onArchive={(summary) => onArchiveSession?.(summary)}
              onDelete={(summary) => onDeleteSession?.(summary)}
              onRename={(summary, nextTitle) => onRenameSession?.(summary, nextTitle)}
            />
          )}
          onNewSession={onNewSession && canStartAgent ? onNewSession : undefined}
          onExportMarkdown={canExportMarkdown ? handleExportMarkdown : undefined}
        />
      </div>

      <div
        ref={firstSubmitTransition.bodyRef}
        data-slot="ai-workspace-body"
        className="ai-workspace-body relative flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <div
          data-slot="ai-workspace-content"
          className={cn(
            'ai-workspace-content flex min-h-0 min-w-0 flex-1 flex-col',
            hero && '@container/ai-workspace',
          )}
          aria-busy={sessionLoading || undefined}
        >
          {sessionLoading ? (
            <div
              role="status"
              aria-live="polite"
              className="flex min-h-0 flex-1 items-center justify-center gap-1 p-4 text-sm text-muted-foreground"
            >
              <Spinner aria-hidden="true" />
              <span>{t('ai.workspace.loadingSession')}</span>
            </div>
          ) : hero ? (
            <AiEmptyHero
              title={heroTitle}
              description={heroDescription}
              icon={surfaceMode === 'ask'
                ? <MessageCircleQuestionIcon />
                : <ShellSpanGlyph />}
            />
          ) : (
            <AiFailureRecoveryContext.Provider value={failureRecoveryContextValue}>
            <AiFailedDraftRecoveryContext.Provider value={failedDraftRecoveryContextValue}>
            <AiMarkdownTargetContext.Provider value={sessionTarget}>
            <AiTerminalInsertContext.Provider value={terminalInsertContext}>
            <AiContinueGenerationContext.Provider value={continueGenerationContext}>
            <AiSubagentContext.Provider value={subagentContextValue}>
            <AiTurnRollbackContext.Provider value={onOpenRollback}>
            <AiTurnChangesExternalContext.Provider value={turnChangesExternalHandler}>
            <AiMessageRewindContext.Provider value={messageRewind}>
            <AiConversation
              key={conversationIdentity.generation}
              nodes={conversationNodes}
              renderers={surfaceMode === 'ask' ? aiAskConversationNodeRenderers : undefined}
              runningIndicator={historicalTargetUnavailable
                || (status === 'waiting' && Boolean(activeBlockingQuestion && pendingUserAction(activeBlockingQuestion)))
                ? 'none' : surfaceMode}
              pending={surfaceMode === 'ask' && (activeComposerState?.phase === 'submitting'
                || Boolean(pendingSubmissions?.some(submission => submission.startsTurn)))}
              submittedOperationId={submittedOperationId}
              imageSubmissionId={imageSubmissionId}
              status={status}
              statusReason={view?.statusReason ?? (view?.pendingQuestion ? 'waitingForUserQuestion'
                : view?.pendingSkillProposal ? 'waitingForSkillProposal'
                : view?.pendingApproval ? 'toolApprovalPending' : undefined)}
              activeRetry={view?.activeRetry}
              wakingRetry={wakingRetry}
              onWakeRetry={readOnlySession || historicalTargetUnavailable ? undefined : onWakeRetry}
              throughSeq={view?.throughSeq ?? null}
              initialAnchor={scrollAnchor}
              onAnchorChange={onScrollAnchorChange}
              onOpenStoredOutput={onOpenStoredOutput}
              onOpenArtifact={onOpenArtifact}
              canLoadOlder={view?.canLoadOlder}
              loadingOlder={loadingOlder}
              onLoadOlder={onLoadOlder}
              showTurnNavigation={showTurnNavigation}
              onQuoteSelection={canQuoteConversationSelection ? handleQuoteSelection : undefined}
              conversationRef={conversationRef}
            />
            </AiMessageRewindContext.Provider>
            </AiTurnChangesExternalContext.Provider>
            </AiTurnRollbackContext.Provider>
            </AiSubagentContext.Provider>
            </AiContinueGenerationContext.Provider>
            </AiTerminalInsertContext.Provider>
            </AiMarkdownTargetContext.Provider>
            </AiFailedDraftRecoveryContext.Provider>
            </AiFailureRecoveryContext.Provider>
          )}
        </div>

        <AiComposerSeat
          inputMode={composerInputMode}
          readOnlyDock={showHistoricalRecoveryDock && historicalTerminalRecovery ? (
            <div
              id={availabilityHintId}
              data-slot="ai-historical-recovery-dock"
              data-recovery-kind={historicalTerminalRecovery.kind ?? 'local'}
              role="status"
              aria-label={t('agent.availability.title')}
              className="ai-historical-recovery-dock @container/recovery-dock mb-1 min-w-0"
            >
              <div className="flex min-w-0 flex-col gap-3 px-3.5 py-3 @min-[27rem]/recovery-dock:flex-row @min-[27rem]/recovery-dock:items-center @min-[27rem]/recovery-dock:justify-between @min-[27rem]/recovery-dock:gap-4">
                <div
                  className={cn(
                    'flex min-w-0 flex-1 gap-3',
                    historicalTerminalRecovery.title ? 'items-start' : 'items-center',
                  )}
                >
                  <span
                    data-slot="ai-historical-recovery-icon"
                    data-recovery-kind={historicalTerminalRecovery.kind ?? 'local'}
                    className={cn(
                      'ai-historical-recovery-icon relative grid size-9 shrink-0 place-items-center',
                      historicalTerminalRecovery.title && 'mt-0.5',
                    )}
                    aria-hidden="true"
                  >
                    {historicalTerminalRecovery.kind === 'remote' || historicalTerminalRecovery.kind === 'newConnection'
                      ? <UnplugIcon className="size-4" />
                      : <TerminalIcon className="size-4" />}
                    <span
                      data-slot="ai-historical-recovery-dot"
                      data-recovery-kind={historicalTerminalRecovery.kind ?? 'local'}
                      className="ai-historical-recovery-dot absolute -right-0.5 -bottom-0.5 size-2 shrink-0"
                    />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    {historicalTerminalRecovery.title && (
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span
                          data-slot="ai-historical-recovery-title"
                          className="text-[13px] font-medium leading-[18px] text-foreground"
                        >
                          {historicalTerminalRecovery.title}
                        </span>
                        {historicalTerminalRecovery.targetLabel && (
                          <span
                            data-slot="ai-historical-recovery-target"
                            className="ai-historical-recovery-target inline-flex max-w-full min-w-0 items-center truncate px-1.5 py-px font-mono text-[11px] leading-4"
                          >
                            {historicalTerminalRecovery.targetLabel}
                          </span>
                        )}
                      </div>
                    )}
                    <p
                      data-slot="ai-historical-recovery-description"
                      className="m-0 min-w-0 break-words text-xs leading-[18px] text-muted-foreground"
                    >
                      {historicalTerminalRecovery.description}
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="soft"
                  size="sm"
                  className="w-full shrink-0 @min-[27rem]/recovery-dock:w-auto"
                  disabled={historicalTerminalRecovery.busy}
                  aria-busy={historicalTerminalRecovery.busy || undefined}
                  onClick={() => {
                    focusComposerAfterRecoveryRef.current = true;
                    historicalTerminalRecovery.onAction();
                  }}
                >
                  {historicalTerminalRecovery.busy && <Spinner aria-hidden="true" />}
                  {historicalTerminalRecovery.busy
                    ? (historicalTerminalRecovery.busyLabel ?? historicalTerminalRecovery.actionLabel)
                    : historicalTerminalRecovery.actionLabel}
                </Button>
              </div>
            </div>
          ) : undefined}
          statusNotices={(
            <>
              <AiWorkspaceErrorNotices
                key={conversationIdentity.generation}
                composerState={composerState}
                syncError={view?.syncError}
                syncRecovery={view?.syncRecovery}
                storageFaultAtSeq={view?.storageFaultAtSeq}
                animateOnMount={conversationIdentity.generation === 0}
                settling={contextSettling}
                onRetrySync={onRetrySync}
                onDismissError={onDismissError}
              />

              <div
                data-slot="ai-workspace-status-notices"
                className="flex w-full min-w-0 shrink-0 flex-col gap-1.5 empty:hidden"
              >
                {terminalRecovery && <AiTerminalRecoveryNotice id={availabilityHintId} recovery={terminalRecovery}
                  stopping={activeComposerState?.phase === 'stopping'} reconnecting={terminalReconnecting}
                  onStop={onStop} onReconnect={onReconnectTerminal} />}
                {historicalContinuationError && (
                  <Alert variant="destructiveSubtle" size="sm" className="items-center">
                    <CircleAlertIcon aria-hidden="true" />
                    <AlertDescription>{aiErrorMessage(historicalContinuationError, t)}</AlertDescription>
                  </Alert>
                )}
                {showVimBridgeAttachNotice && (
                  <Alert
                    variant="info"
                    size="sm"
                    role="status"
                    data-vim-bridge-attach-notice=""
                  >
                    <InfoIcon aria-hidden="true" />
                    <AlertDescription className="flex min-w-0 flex-wrap items-start gap-1.5 break-words">
                      <span className="min-w-0 flex-1 basis-48">{t('ai.workspace.vimBridge.attachHint')}</span>
                      <span className="flex shrink-0 items-center gap-2.5">
                        <AiNoticeAction disabled={!terminalInsertTarget} onClick={handleActivateVimBridge}>
                          {t('ai.workspace.vimBridge.attachAction')}
                        </AiNoticeAction>
                        <AiNoticeAction className="text-muted-foreground hover:text-foreground" onClick={handleCopyVimBridgeCommand}>
                          {t(vimCommandCopied ? 'common.copied' : 'ai.workspace.vimBridge.copyAction')}
                        </AiNoticeAction>
                      </span>
                    </AlertDescription>
                  </Alert>
                )}
                <AiNoticeTransition
                  key={conversationIdentity.generation}
                  animateOnMount={conversationIdentity.generation === 0}
                  settling={contextSettling}
                >
                  {!subagent && !terminalRecovery && !showHistoricalRecoveryDock && (agentUnavailableReason || onContinueOnReconnectedTerminal) ? (
                    <Alert id={availabilityHintId} variant={availabilityWarning ? 'warning' : 'info'} size="sm" role="status" aria-label={t('agent.availability.title')}>
                      {availabilityWarning ? <TriangleAlertIcon aria-hidden="true" /> : <InfoIcon aria-hidden="true" />}
                      <AlertDescription className="flex min-w-0 flex-wrap items-start gap-1 break-words">
                        <span className={availabilityCopyClass}>{availabilityDescription}</span>
                        {availabilityAction}
                      </AlertDescription>
                    </Alert>
                  ) : null}
                </AiNoticeTransition>
              </div>

            </>
          )}
          sessions={sessions}
          sessionsLoading={sessionsLoading}
          sessionsError={sessionsError}
          currentSessionId={selectedSessionId}
          onRefreshSessions={onRefreshSessions}
          onReadSession={onReadSession}
          mode={surfaceMode}
          imageControls={imageControls}
          onPasteImages={(!readOnlySession || historicalComposerEnabled)
            && !view?.snapshot.value.header.subagent ? onPasteImages : undefined}
          hasImages={hasImages}
          imageBusy={imageBusy}
          imageLocked={imageLocked}
          phase={hero ? 'hero' : 'active'}
          heroQuickActions={hero && quickHeroActions.length > 0 ? (
            <AiEmptyQuickActions
              actions={quickHeroActions}
              label={t(scope === 'workbench' ? 'ai.workbench.quickActions.label' : 'agent.emptyQuickSkills')}
              onSelect={handleSelectHeroQuickAction}
            />
          ) : undefined}
          status={historicalComposerDisplay ? 'idle' : status}
          draft={draft}
          defaultDraft={defaultDraft}
          providerLabel={providerLabel}
          modelLabel={modelLabel}
          modelControl={modelControl}
          contextWindow={contextWindow}
          maxOutputTokens={maxOutputTokens}
          requestOutputTokens={requestOutputTokens}
          contextUsage={surfaceMode === 'agent' && !readOnlySession
            ? contextUsageForModel(view?.contextUsage, contextWindow) : undefined}
          onCompactSession={surfaceMode === 'agent' && !readOnlySession && !subagent && view
            ? onCompactSession : undefined}
          compactingSession={compactingSession}
          compactDisabled={compactingSession
            || status !== 'idle'
            || Boolean(view?.snapshot.value.ended || view?.summary.archived)
            || view?.canCompactContext === false}
          compactDisabledReason={compactingSession
            ? undefined
            : (status === 'running' || status === 'waiting')
              ? t('ai.workspace.contextUsage.compactBusy')
              : (status !== 'idle' || Boolean(view?.snapshot.value.ended || view?.summary.archived))
                ? t('ai.error.compactRequiresIdleSession')
                : view?.canCompactContext === false
                  ? t(view.contextUsage?.afterCompaction
                    ? 'ai.workspace.contextUsage.compactAlreadyCompacted'
                    : 'ai.workspace.contextUsage.compactUnavailable')
                  : undefined}
          permissionControl={surfaceMode === 'agent' ? permissionControl : undefined}
          askModeControl={surfaceMode === 'ask' ? askModeControl : undefined}
          workbenchTargets={workbenchTargets}
          selectedWorkbenchTargets={selectedWorkbenchTargets}
          onSelectTarget={onSelectTarget}
          onMountFolder={onMountFolder}
          workbenchFolderMounted={workbenchWorkspaceMode}
          executionSurfaceControl={surfaceMode === 'agent' ? executionSurfaceControl : undefined}
          sandboxToggleControl={surfaceMode === 'agent' ? sandboxToggleControl : undefined}
          executionSurfaceNotice={surfaceMode === 'agent' && !subagent ? executionSurfaceNotice : undefined}
          workspaceBar={!subagent ? workspaceBar : undefined}
          composerState={activeComposerState}
          submissionDisabled={submissionDisabled}
          inbox={allowQueueControls ? view?.inbox : undefined}
          taskSteps={surfaceMode === 'agent' && (!readOnlySession || subagent) ? taskSteps : undefined}
          taskPlanActive={terminalRecovery ? false : view?.taskPlanActive}
          taskStripOpen={expandedDockStrip === 'tasks'}
          onTaskStripOpenChange={(open) => setDockStripOpen('tasks', open)}
          subagentStrip={surfaceMode === 'agent' && onOpenSession && lineage && activeSubagentEntries.length > 0
            ? (
                <AiSubagentStrip
                  key={`subagent:${lineage.current.id}`}
                  entries={activeSubagentEntries}
                  currentSessionId={lineage.current.id}
                  currentBudgetExhausted={currentSubagentBudgetExhausted}
                  open={expandedDockStrip === 'subagents'}
                  onOpenChange={(open) => setDockStripOpen('subagents', open)}
                  onOpen={onOpenSession}
                  onRefresh={onRefreshSessions}
                />
              )
            : undefined}
          queueMutation={allowQueueControls ? queueMutation : undefined}
          onRetryQueueMutation={allowQueueControls ? onRetryQueueMutation : undefined}
          onDismissQueueMutation={allowQueueControls ? onDismissQueueMutation : undefined}
          queueMutable={canMutateQueue}
          announcement={announcement}
          pendingApproval={canResolveApproval ? view.pendingApproval : undefined}
          pendingQuestion={readOnlySession ? undefined : view?.pendingQuestion}
          questionActionCompleteDisabled={Boolean(
            scope === 'terminal'
            && !terminalConnected
            && view?.snapshot.kind === 'agent'
            && view.snapshot.value.header.executionSurface === 'boundTerminal'
            && activeBlockingQuestion
            && pendingUserAction(activeBlockingQuestion),
          )}
          questionActionCompleteDisabledReason={t('ai.workspace.question.actionCompleteTerminalDisconnected')}
          onAnswerQuestion={readOnlySession ? undefined : onAnswerQuestion}
          onRefreshQuestionAnswer={onRefreshQuestionAnswer}
          pendingSkillProposal={readOnlySession ? undefined : view?.pendingSkillProposal}
          onResolveSkillProposal={readOnlySession ? undefined : onResolveSkillProposal}
          onInspectSkillTarget={readOnlySession ? undefined : onInspectSkillTarget}
          onListFileReferences={surfaceMode === 'agent' && !readOnlySession ? onListFileReferences : undefined}
          onListProjectDirectories={surfaceMode === 'agent' && !readOnlySession ? onListProjectDirectories : undefined}
          onListSkills={surfaceMode === 'agent' && !readOnlySession ? onListSkills : undefined}
          skillsScopeKey={skillsScopeKey}
          attachmentScopeKey={sessionLedgerKey ?? skillsScopeKey}
          skillsNeedsRoot={skillsNeedsRoot}
          projectTargetLabel={projectTargetLabel}
          approvalDecision={approvalDecision}
          approvalError={approvalError}
          approvalArguments={approvalArguments}
          approvalArgumentsLoading={approvalArgumentsLoading}
          approvalArgumentsError={approvalArgumentsError}
          unavailableReason={terminalRecovery ? t('ai.workspace.terminalRecovery.title')
            : subagent && terminalConflict ? null : agentUnavailableReason}
          availabilityHintId={availabilityHintId}
          onDraftChange={onDraftChange}
          onSubmit={onSubmit ? (content) => {
            firstSubmitTransition.prepare();
            return onSubmit({ content });
          } : undefined}
          onSubmitGesture={onSubmitGesture ? (gesture, accelerated) => {
            firstSubmitTransition.prepare();
            onSubmitGesture(gesture, accelerated);
          } : undefined}
          onStop={allowStop ? onStop : undefined}
          onEditQueueItem={allowQueueControls ? onEditQueueItem : undefined}
          onUpdateQueueItem={allowQueueControls ? onUpdateQueueItem : undefined}
          onDiscardQueueEdit={onDiscardQueueEdit}
          onRemoveQueueItem={allowQueueControls ? onRemoveQueueItem : undefined}
          onSteerQueueItem={allowQueueControls ? onSteerQueueItem : undefined}
          onResumeQueueItem={allowQueueControls ? onResumeQueueItem : undefined}
          onReorderQueueLane={allowQueueControls ? onReorderQueueLane : undefined}
          onOpenModel={onOpenModel}
          onApprove={canResolveApproval ? onApprove : undefined}
          onReject={canResolveApproval ? onReject : undefined}
          onNavigateQuote={handleNavigateQuote}
          promptHistory={promptHistory}
          editorRef={composerEditorRef}
        />
      </div>
      </Activity>
      </SurfaceVisibilityProvider>
      {isTauriRuntime() && !subagent && (
        <AiSessionMemoryDialog
          open={memoryDialogOpen}
          onOpenChange={setMemoryDialogOpen}
          profileId={memoryTargetProfileId}
          hostLabel={memoryTargetHostLabel}
          initialTab={memoryDialogInitialTab}
        />
      )}
    </section>
  );
}
