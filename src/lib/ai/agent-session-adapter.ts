import { AgentSessionCommittedClient, type AgentSessionStreamState } from '@/lib/ai/agent-session-client';
import { createCommittedEventProjection } from './committed-event-projection';
import { projectContextUsage } from './context-usage';
import { fallbackSessionTitle } from './session-title';
import { normalizeAiSessionError } from './session-error';
import {
  invokeAnswerAgentRuntimeQuestion,
  invokeInspectAgentRuntimeSkillTarget,
  invokeListAgentFileReferences,
  invokeListAgentRuntimeSkills,
  invokeResolveAgentRuntimeSkillProposal,
} from '@/lib/ipc/tauri';
import { projectQuestions } from './question-projection';
import { projectSkillProposals } from './skill-proposal-projection';
import { QuestionSubmissionError, questionSubmissionIssue, reconcileQuestionSubmission } from './question-submission';
import type { AnswerQuestionInput } from '@/types/agent-question';
import { modelRetryConfirmation } from './failure-recovery';
import { childBudgetExhausted } from './subagent-continuation';
import { awaitInboxAdmission, awaitMutationAcknowledgement, withOperationDeadline } from './mutation-acknowledgement';
import { invokeSubmitAgentImages } from '@/lib/ipc/tauri';
import { requireVision } from '@/lib/ai/vision-contract';
import {
  invokeAgentRuntimeFollowup,
  invokeAgentRuntimeSteer,
  invokeApproveAgentRuntimeTool,
  invokeArchiveAgentRuntimeSession,
  invokeCancelAgentRuntimeChild,
  invokeDeleteAgentRuntimeSession,
  invokeInterruptAgentRuntime,
  invokeResumeAgentRuntime,
  invokeRetryAgentModel,
  invokeWakeAgentRetry,
  invokeCompactAgentSession,
  invokePreviewAgentSessionRewind,
  invokeRewindAgentSession,
  invokeCreateAgentRuntimeSession,
  invokeContinueAgentRuntimeOnTarget,
  invokeReconnectAgentTerminal,
  invokeGetPendingAgentRuntimeApprovalArguments,
  invokeGetAgentRuntimeArtifact,
  invokeListAgentRuntimeSessions,
  invokeMutateAgentRuntimeInbox,
  invokeRejectAgentRuntimeTool,
  invokeRenameAgentRuntimeSession,
  invokeStartAgentRuntime,
  invokeSelectAgentRuntimeModel,
  invokeSetAgentRuntimePermission,
  invokeSetAgentRuntimeExecutionSurface,
  invokeBindAgentProjectRoot,
  invokeSendAgentRuntimeChildInput,
} from '@/lib/ipc/tauri';
import {
  createAgentActivityNodesProjector,
  createAgentActivitySummaryProjector,
  createAgentSubagentActivityNodesProjector,
  projectAgentActivity,
} from '@/lib/ai/agent-session-projection';
import { isAgentWorkspaceProjectSessionId } from '@/lib/ai/session-ownership';
import { terminalLoginScopeKey } from '@/lib/ai/terminal-login-scope';
import type {
  AgentExecutionSurface,
  AgentSessionEvent,
  AgentSessionListPage,
  AgentSessionPermissionMode,
  AgentSessionSnapshot,
  AgentSubagentModel,
} from '@/types/agent-session';
import { settleUnsettledToolState } from './conversation-tool';
import { createAgentChatProjector, projectAgentChatNodes } from './conversation-projection';
import { findConversationTool } from './conversation-tool';
import type { AiConversationNode } from './conversation-node';
import type {
  AiApprovalDecisionInput,
  AiApprovalRejectionInput,
  AiCreateSessionInput,
  AiInboxMutationInput,
  AiInboxItem,
  AiPendingApproval,
  AiSessionAdapter,
  AiSessionAdapterMemoryStats,
  AiSessionAdapterTrimBudget,
  AiSessionError,
  AiSessionListener,
  AiSessionSubagentSummary,
  AiSessionSummary,
  AiSessionSummaryPage,
  AiSessionRenameInput,
  AiSessionView,
  AiSubmitInput,
  AiSubmitReceipt,
  ListSessionsInput,
} from './session-adapter';
import { cloneSessionView } from './session-adapter';

import { estimateAgentEventBytes } from './committed-event-buffer';

interface AgentCommittedClientLike {
  readonly eventCount?: number;
  readonly estimatedBytes?: number;
  state(): AgentSessionStreamState;
  onChange(listener: (state: AgentSessionStreamState) => void): () => void;
  connect(): Promise<AgentSessionStreamState>;
  reconnect(): Promise<AgentSessionStreamState>;
  refresh?(): Promise<AgentSessionStreamState>;
  retrySync?(): Promise<AgentSessionStreamState>;
  loadOlder?(): Promise<AgentSessionStreamState>;
  disconnect(): void;
}

export interface AgentSessionAdapterDependencies {
  readonly selectModel?: typeof invokeSelectAgentRuntimeModel;
  readonly setPermission?: typeof invokeSetAgentRuntimePermission;
  readonly setExecutionSurface?: typeof invokeSetAgentRuntimeExecutionSurface;
  readonly reconnectTerminal?: typeof invokeReconnectAgentTerminal;
  readonly submitImages?: typeof invokeSubmitAgentImages;
  readonly listFileReferences?: typeof invokeListAgentFileReferences;
  readonly listSkills?: typeof invokeListAgentRuntimeSkills;
  readonly resolveSkillProposal?: typeof invokeResolveAgentRuntimeSkillProposal;
  readonly inspectSkillTarget?: typeof invokeInspectAgentRuntimeSkillTarget;
  readonly createSession: typeof invokeCreateAgentRuntimeSession;
  readonly start: typeof invokeStartAgentRuntime;
  readonly answerQuestion: typeof invokeAnswerAgentRuntimeQuestion;
  readonly followup: typeof invokeAgentRuntimeFollowup;
  readonly steer: typeof invokeAgentRuntimeSteer;
  readonly stop: typeof invokeInterruptAgentRuntime;
  readonly sendChildInput: typeof invokeSendAgentRuntimeChildInput;
  readonly cancelChild: typeof invokeCancelAgentRuntimeChild;
  readonly resume?: typeof invokeResumeAgentRuntime;
  readonly retryModel?: typeof invokeRetryAgentModel;
  readonly wakeRetry?: typeof invokeWakeAgentRetry;
  readonly compactSession?: typeof invokeCompactAgentSession;
  readonly previewRewind?: typeof invokePreviewAgentSessionRewind;
  readonly rewindSession?: typeof invokeRewindAgentSession;
  readonly approve: typeof invokeApproveAgentRuntimeTool;
  readonly reject: typeof invokeRejectAgentRuntimeTool;
  readonly approvalArguments?: typeof invokeGetPendingAgentRuntimeApprovalArguments;
  readonly archive: typeof invokeArchiveAgentRuntimeSession;
  readonly delete: typeof invokeDeleteAgentRuntimeSession;
  readonly list: typeof invokeListAgentRuntimeSessions;
  readonly mutateInbox: typeof invokeMutateAgentRuntimeInbox;
  readonly rename: typeof invokeRenameAgentRuntimeSession;
  readonly loadArtifact: typeof invokeGetAgentRuntimeArtifact;
  readonly client: (sessionId: string) => AgentCommittedClientLike;
}

const defaultDependencies: AgentSessionAdapterDependencies = {
  selectModel: invokeSelectAgentRuntimeModel,
  setPermission: invokeSetAgentRuntimePermission,
  setExecutionSurface: invokeSetAgentRuntimeExecutionSurface,
  submitImages: invokeSubmitAgentImages,
  listSkills: invokeListAgentRuntimeSkills,
  resolveSkillProposal: invokeResolveAgentRuntimeSkillProposal,
  inspectSkillTarget: invokeInspectAgentRuntimeSkillTarget,
  listFileReferences: invokeListAgentFileReferences,
  createSession: invokeCreateAgentRuntimeSession,
  start: invokeStartAgentRuntime,
  answerQuestion: invokeAnswerAgentRuntimeQuestion,
  followup: invokeAgentRuntimeFollowup,
  steer: invokeAgentRuntimeSteer,
  stop: invokeInterruptAgentRuntime,
  sendChildInput: invokeSendAgentRuntimeChildInput,
  cancelChild: invokeCancelAgentRuntimeChild,
  resume: invokeResumeAgentRuntime,
  retryModel: invokeRetryAgentModel,
  wakeRetry: invokeWakeAgentRetry,
  compactSession: invokeCompactAgentSession,
  previewRewind: invokePreviewAgentSessionRewind,
  rewindSession: invokeRewindAgentSession,
  approve: invokeApproveAgentRuntimeTool,
  reject: invokeRejectAgentRuntimeTool,
  approvalArguments: invokeGetPendingAgentRuntimeApprovalArguments,
  archive: invokeArchiveAgentRuntimeSession,
  delete: invokeDeleteAgentRuntimeSession,
  list: invokeListAgentRuntimeSessions,
  mutateInbox: invokeMutateAgentRuntimeInbox,
  rename: invokeRenameAgentRuntimeSession,
  loadArtifact: invokeGetAgentRuntimeArtifact,
  client: (sessionId) => new AgentSessionCommittedClient(sessionId),
};

interface AgentAdapterEntry {
  /** Committed journal state plus settings that are still pending. */
  readonly project: (state: AgentSessionStreamState) => AiSessionView;
  /** Committed journal state only. */
  readonly projectCommitted: (state: AgentSessionStreamState) => AiSessionView;
  readonly client: AgentCommittedClientLike;
  readonly listeners: Set<AiSessionListener>;
  readonly stopListening: () => void;
  connecting?: Promise<AiSessionView>;
  view?: AiSessionView;
  leases: number;
  /** Settings chosen on an ended Session; applied when explicit input resumes it. */
  pendingSettings?: PendingSessionSettings;
}

interface PendingSessionSettings {
  readonly model?: AgentSubagentModel;
  readonly permissionMode?: AgentSessionPermissionMode;
  readonly executionSurface?: AgentExecutionSurface;
}

/** Changing a setting must not reopen an ended root Session; only explicit input does. */
function defersSettings(view: AiSessionView): boolean {
  const value = view.snapshot.value;
  return value.ended && !view.summary.archived && !value.header.subagent;
}

function sameModel(left: AgentSubagentModel | undefined, right: AgentSubagentModel): boolean {
  return left?.routeId === right.routeId && left.modelId === right.modelId
    && (left.reasoningEffort ?? undefined) === (right.reasoningEffort ?? undefined);
}

/** Drop pending values that already match the committed header. */
function normalizePendingSettings(
  header: AgentSessionSnapshot['header'],
  pending: PendingSessionSettings,
): PendingSessionSettings | undefined {
  const next: { -readonly [Key in keyof PendingSessionSettings]: PendingSessionSettings[Key] } = {};
  if (pending.model && !sameModel(header.modelSelection, pending.model)) next.model = pending.model;
  if (pending.permissionMode && pending.permissionMode !== header.permissionMode) next.permissionMode = pending.permissionMode;
  if (pending.executionSurface && pending.executionSurface !== header.executionSurface) next.executionSurface = pending.executionSurface;
  return next.model || next.permissionMode || next.executionSurface ? next : undefined;
}

function withPendingSessionSettings(view: AiSessionView, pending: PendingSessionSettings | undefined): AiSessionView {
  if (!pending) return view;
  const value = view.snapshot.value;
  return cloneSessionView(view, {
    snapshot: {
      ...view.snapshot,
      value: {
        ...value,
        header: {
          ...value.header,
          ...(pending.model ? { modelSelection: pending.model } : {}),
          ...(pending.permissionMode ? { permissionMode: pending.permissionMode } : {}),
          ...(pending.executionSurface ? { executionSurface: pending.executionSurface } : {}),
        },
      },
    },
  });
}

function sessionSubagentSummary(
  subagent: AgentSessionSnapshot['header']['subagent'],
): AiSessionSubagentSummary | undefined {
  return subagent
    ? {
        descriptorId: subagent.descriptorId,
        role: subagent.role,
        continuable: subagent.continuable,
        depth: subagent.depth,
      }
    : undefined;
}

function sessionWorkspaceRoot(
  target: AgentSessionSnapshot['header']['target'],
): string | undefined {
  const raw = target?.kind === 'remote'
    ? (target.rootPath ?? target.cwd)
    : target?.localSandboxRequired
      ? target.sourceRoot
      : (target?.localRoot ?? target?.cwd);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === '/' || /^[A-Za-z]:[\\/]?$/u.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/u, '');
}

function sessionProjectKey(
  target: AgentSessionSnapshot['header']['target'],
  workspaceRoot: string | undefined,
): string | undefined {
  if (!workspaceRoot) return undefined;
  if (target?.kind === 'remote') {
    const scope = target.profileId?.trim()
      || (target.username && target.host ? `${target.username}@${target.host}:${target.port ?? 22}` : undefined);
    if (!scope) return undefined;
    return `remote:${scope}:${workspaceRoot}`;
  }
  return `local:${workspaceRoot}`;
}

function isPassiveSessionObservationEvent(event: AgentSessionEvent): boolean {
  return event.type === 'skill/catalog_observed' || event.type === 'file_reference/scope_bound';
}

function latestSessionActivityUnixMs(
  events: readonly AgentSessionEvent[],
  fallbackUnixMs: number,
): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!isPassiveSessionObservationEvent(event)) return event.timeUnixMs;
  }
  return fallbackUnixMs;
}

function latestRenamedTitle(events: readonly AgentSessionEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type === 'session/renamed') return event.data.title;
  }
  return undefined;
}

function sessionSummary(
  snapshot: AgentSessionSnapshot,
  events: readonly AgentSessionEvent[],
  status: AiSessionView['status'],
  metadataEvents: readonly AgentSessionEvent[] = events,
  renamedTitle?: string,
): AiSessionSummary {
  const isProjectSession = snapshot.header.target?.targetId === 'workbench-ai'
    || isAgentWorkspaceProjectSessionId(snapshot.header.sessionId);
  const workspaceRoot = isProjectSession
    ? sessionWorkspaceRoot(snapshot.header.target)
    : undefined;
  const projectKey = isProjectSession
    ? sessionProjectKey(snapshot.header.target, workspaceRoot)
    : undefined;
  return {
    id: snapshot.header.sessionId,
    kind: 'agent',
    title: renamedTitle
      ?? latestRenamedTitle(metadataEvents)
      ?? snapshot.header.title
      ?? fallbackSessionTitle(snapshot.header.goal),
    updatedAt: new Date(latestSessionActivityUnixMs(events, snapshot.header.createdAtUnixMs)).toISOString(),
    status,
    scopeKey: sessionScopeKey(snapshot.header.target, snapshot.header.sessionId),
    targetId: snapshot.header.target?.targetId,
    targetLabel: snapshot.header.target?.label,
    ...(workspaceRoot ? { workspaceRoot } : {}),
    ...(projectKey ? { projectKey } : {}),
    parentSessionId: snapshot.header.parentSessionId,
    subagent: sessionSubagentSummary(snapshot.header.subagent),
    archived: snapshot.archived,
    revision: events.length,
  };
}

function inboxSource(source: import('@/types/agent-session').AgentSessionMessageSource): AiInboxItem['source'] {
  return source.kind;
}

export function projectAgentInbox(events: readonly AgentSessionEvent[]): readonly AiInboxItem[] {
  const items = new Map<string, AiInboxItem>();
  const closedTurns = new Set<string>();
  let activeTurnId: string | undefined;
  let failed = false;
  for (const event of events) {
    if (event.turnId && !closedTurns.has(event.turnId) && event.type !== 'turn/end') {
      activeTurnId = event.turnId;
    }
    if (event.type === 'subagent/recovery_started') {
      failed = false;
      activeTurnId = undefined;
      const message = event.data.message;
      items.set(message.messageId, {
        id: message.messageId, clientSubmissionId: message.clientSubmissionId,
        lane: 'nextTurn', content: message.content, state: 'queued', paused: false,
        startsTurn: false, source: inboxSource(message.source), provenance: message.source,
      });
    } else if (event.type === 'session/resumed') {
      failed = false;
      activeTurnId = undefined;
    } else if (event.type === 'session/ended') {
      failed = event.data.status === 'failed';
    } else if (event.type === 'turn/end') {
      if (event.turnId) closedTurns.add(event.turnId);
      if (event.turnId === activeTurnId) activeTurnId = undefined;
    } else if (event.type === 'step/preparation_abandoned') {
      if (event.turnId) closedTurns.add(event.turnId);
      if (event.turnId === activeTurnId) activeTurnId = undefined;
    } else if (event.type === 'agent/inbox/spliced') {
      for (const message of event.data.messages) {
        if (event.data.operation === 'enqueued') {
          items.set(message.messageId, {
            id: message.messageId,
            ...(message.clientSubmissionId
              ? { clientSubmissionId: message.clientSubmissionId }
              : {}),
            lane: event.data.lane,
            ...(event.data.lane === 'nextTurn' && typeof message.source.metadata?.targetTurnId === 'string' ? { redirected: true } : {}),
            content: message.content,
            ...(message.images ? { images: message.images } : {}),
            state: 'queued',
            ...((failed || message.source.metadata?.admissionPaused === true) ? { paused: true } : {}),
            // Runtime briefly enqueues even an immediate send before claiming it.
            // Keep its presentation stable when agent/status becomes running.
            startsTurn: message.source.kind === 'user'
              && !failed && message.source.metadata?.admissionPaused !== true
              && event.data.lane === 'nextTurn' && activeTurnId === undefined
              && ![...items.values()].some(item => item.source === 'user' && item.lane === 'nextTurn'
                && item.state === 'queued' && !item.paused && !item.consumed)
              && typeof message.source.metadata?.targetTurnId !== 'string',
            source: inboxSource(message.source),
            provenance: message.source,
          });
        } else if (event.data.operation === 'claimed') {
          const previous = items.get(message.messageId);
          if (previous) items.set(message.messageId, { ...previous, state: 'claimed' });
        } else {
          items.delete(message.messageId);
        }
      }
    } else if (event.type === 'user/message') {
      const previous = items.get(event.data.message.messageId);
      if (previous) items.set(previous.id, { ...previous, consumed: true });
    } else if (event.type === 'agent/inbox/paused') {
      for (const id of event.data.itemIds) {
        const previous = items.get(id);
        if (previous) items.set(id, { ...previous, paused: true, startsTurn: false });
      }
    } else if (event.type === 'agent/inbox/item_resumed') {
      const previous = items.get(event.data.itemId);
      if (previous) items.set(previous.id, { ...previous, paused: false });
    } else if (event.type === 'agent/inbox/item_updated') {
      const previous = items.get(event.data.itemId);
      if (previous) items.set(event.data.itemId, {
        ...previous, content: event.data.content, images: event.data.images ?? previous.images,
      });
    } else if (event.type === 'agent/inbox/item_removed') {
      items.delete(event.data.itemId);
    } else if (event.type === 'agent/inbox/item_steered') {
      const previous = items.get(event.data.itemId);
      if (previous) {
        items.delete(previous.id);
        items.set(previous.id, { ...previous, lane: 'nextStep', startsTurn: false });
      }
    } else if (event.type === 'agent/inbox/reordered') {
      const orderedIds = new Set(event.data.orderedItemIds);
      const ordered = event.data.orderedItemIds
        .map((itemId) => items.get(itemId))
        .filter((item): item is AiInboxItem => item !== undefined);
      const remaining = [...items.values()].filter(
        (item) => item.lane === event.data.lane && !orderedIds.has(item.id),
      );
      const other = [...items.values()].filter((item) => item.lane !== event.data.lane);
      items.clear();
      for (const item of [...other, ...ordered, ...remaining]) items.set(item.id, item);
    }
  }
  const all = [...items.values()];
  return [
    ...all.filter((item) => item.lane === 'nextStep'),
    ...all.filter((item) => item.lane !== 'nextStep'),
  ];
}

function flattenChatNodes(nodes: readonly AiConversationNode[]): readonly AiConversationNode[] {
  const readable: AiConversationNode[] = [];
  for (const node of nodes) {
    readable.push(node);
    if (node.kind === 'turnProcess') readable.push(...node.children);
  }
  return readable;
}

function pendingApproval(nodes: readonly AiConversationNode[]): AiPendingApproval | null {
  let node: Extract<AiConversationNode, { kind: 'approvalMarker' }> | undefined;
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const candidate = nodes[index];
    if (
      candidate.kind !== 'turnProcess'
      || candidate.hasEndBoundary
      || (candidate.status !== 'running' && candidate.status !== 'partial')
    ) continue;
    const marker = candidate.children.find(
      (child): child is Extract<AiConversationNode, { kind: 'approvalMarker' }> => (
        child.kind === 'approvalMarker' && child.status === 'requested'
      ),
    );
    if (marker) {
      node = marker;
      break;
    }
  }
  if (!node || node.turnId === null || node.stepId === null) return null;
  const tool = findConversationTool(nodes, node);
  const args = tool?.nativeName === 'exec_command' && tool.input && typeof tool.input === 'object'
    && !Array.isArray(tool.input) ? tool.input as Record<string, unknown> : null;
  const boundDirect = args?.channel === 'direct' && args.elevated !== true
    && typeof args.connectionPolicyBinding === 'string' && /^[a-f0-9]{64}$/u.test(args.connectionPolicyBinding);
  let commandSandbox: AiPendingApproval['commandSandbox'];
  if (boundDirect && tool?.target?.kind === 'local'
    && (args.sandboxExecutor === 'nonoMacAcceptance'
      || (args.sandboxExecutor === 'windowsAppContainer'
        && tool.target.localSandboxRequired === 'windowsAppContainer'))) {
    commandSandbox = 'local';
  } else if (boundDirect && args.sandboxExecutor === 'bubblewrapV1' && tool?.target?.kind === 'remote') {
    commandSandbox = 'remote';
  }
  return {
    sessionId: node.sessionId,
    turnId: node.turnId,
    stepId: node.stepId,
    requestId: node.requestId,
    callId: node.callId,
    approvalId: node.approvalId,
    risk: node.risk,
    prompt: node.prompt,
    reason: node.reason,
    expiresAtUnixMs: node.expiresAtUnixMs,
    toolName: tool?.name ?? node.callId,
    target: tool?.target ?? null,
    arguments: tool?.input ?? null,
    ...(commandSandbox && { commandSandbox }),
    effect: tool?.effect ?? node.risk,
    evidenceRefs: tool?.evidenceRefs ?? [],
  };
}

function terminalError(nodes: readonly AiConversationNode[]): AiSessionError | null {
  const readable = flattenChatNodes(nodes);
  const node = [...readable].reverse().find((candidate) => candidate.kind === 'error');
  if (node?.kind !== 'error') return null;
  return {
    kind: node.state === 'cancelled' ? 'cancelled' : 'terminal',
    message: node.message,
    retryable: false,
  };
}

function settleUnsavedOutput(node: AiConversationNode): AiConversationNode {
  if (node.kind === 'turnProcess' && node.status === 'running') {
    return { ...node, status: 'failed', children: node.children.map(settleProcessOutput) };
  }
  return settleProcessOutput(node);
}

function settleProcessOutput<Node extends AiConversationNode>(node: Node): Node {
  if ((node.kind === 'assistantMessage' && node.state === 'streaming')
    || (node.kind === 'reasoning' && (node.state === 'streaming' || node.state === 'settled'))) {
    return { ...node, state: 'interrupted' };
  }
  if (node.kind === 'compaction' && node.state === 'running') {
    return { ...node, state: 'cancelled', durationMs: null };
  }
  if (node.kind === 'tool') {
    const settledState = settleUnsettledToolState(node);
    if (settledState !== node.state) {
      return { ...node, state: settledState };
    }
  }
  return node;
}

interface DerivedSessionMetadata {
  readonly header: AgentSessionSnapshot['header'];
  readonly recovery: import('@/types/agent-session').AgentSessionRecoveryState;
  readonly ended: boolean;
  readonly uncertainNativeEffects: boolean;
  readonly inbox: ReturnType<typeof projectAgentInbox>;
  readonly pendingQuestion: ReturnType<typeof projectQuestions>[number] | null;
  readonly pendingSkillProposal: ReturnType<typeof projectSkillProposals>[number] | null;
  readonly committedOperationIds: readonly string[];
  readonly contextUsage: ReturnType<typeof projectContextUsage>;
  readonly canCompactContext: boolean;
  readonly latestTitle?: string;
}

function hasRetainedImagesInEvents(events: readonly AgentSessionEvent[]): boolean {
  let retained = false;
  for (const event of events) {
    if (event.type === 'compaction/summary') {
      retained = false;
    } else if (event.type === 'user/message' && (event.data.message.images?.length ?? 0) > 0) {
      retained = true;
    }
  }
  return retained;
}

function deriveSessionMetadata(
  snapshot: AgentSessionSnapshot,
  events: readonly AgentSessionEvent[],
): DerivedSessionMetadata {
  const header = { ...snapshot.header };
  let recovery: import('@/types/agent-session').AgentSessionRecoveryState = snapshot.recovery;
  let ended = false;
  let latestTitle: string | undefined;
  let replacedThroughSeq = snapshot.surface.replacedThroughSeq ?? -1;
  let latestCompletedBoundarySeq = -1;
  const unresolvedExecutions = new Set<string>();
  for (const event of events) {
    if (event.type === 'session/renamed') latestTitle = event.data.title;
    if (event.type === 'task/state' && event.data.recovery) recovery = event.data.recovery;
    if (event.type === 'session/model_selected') header.modelSelection = event.data.provider;
    if (event.type === 'session/permission_changed') header.permissionMode = event.data.mode;
    if (event.type === 'session/execution_surface_changed') header.executionSurface = event.data.surface;
    if (event.type === 'session/terminal_reconnected') {
      header.target = event.data.target;
      header.permissionMode = event.data.permissionMode ?? 'requestApproval';
      recovery = { status: 'none' };
    }
    if (event.type === 'tool/execution') {
      unresolvedExecutions.add(`${event.stepId ?? ''}\u0000${event.data.callId}`);
    } else if (event.type === 'tool/result' && event.data.status !== 'uncertain') {
      unresolvedExecutions.delete(`${event.stepId ?? ''}\u0000${event.data.callId}`);
    }
    if (event.type === 'compaction/summary'
      || (event.type === 'compaction/end' && event.data.status === 'completed')) {
      replacedThroughSeq = Math.max(replacedThroughSeq, event.data.replacedThroughSeq);
    }
    if (event.type === 'turn/end' || event.type === 'step/end') {
      latestCompletedBoundarySeq = Math.max(latestCompletedBoundarySeq, event.seq);
    }
    if (event.type === 'session/ended') ended = true;
    else if (event.type === 'session/resumed' || event.type === 'subagent/recovery_started') ended = false;
  }
  return {
    header,
    recovery,
    ended,
    uncertainNativeEffects: events.length > 0
      ? unresolvedExecutions.size > 0
      : Boolean(snapshot.uncertainNativeEffects),
    inbox: projectAgentInbox(events),
    pendingQuestion: projectQuestions(events).find((q) => q.status === 'pending') ?? null,
    pendingSkillProposal: projectSkillProposals(events).find((p) => p.status === 'pending') ?? null,
    committedOperationIds: events.flatMap((event) => {
      switch (event.type) {
        case 'subagent/recovery_started':
          return [event.data.recoveryId];
        case 'agent/inbox/spliced':
          return event.data.operation === 'enqueued'
            ? event.data.messages.flatMap(message => message.clientSubmissionId ? [message.clientSubmissionId] : []) : [];
        case 'question/answered':
        case 'question/action_answered':
          return [event.data.submission.clientOperationId];
        case 'skill/proposal_resolved':
          return [event.data.resolution.clientOperationId];
        case 'agent/inbox/item_resumed':
        case 'agent/inbox/item_updated':
        case 'agent/inbox/item_removed':
        case 'agent/inbox/item_steered':
        case 'agent/inbox/reordered':
        case 'session/renamed':
          return [event.data.clientOperationId];
        default:
          return [];
      }
    }),
    contextUsage: projectContextUsage(events),
    canCompactContext: latestCompletedBoundarySeq > replacedThroughSeq,
    latestTitle,
  };
}

export function agentSessionView(state: AgentSessionStreamState, projected?: {
  readonly activity: Omit<ReturnType<typeof projectAgentActivity>, 'nodes'> & {
    readonly nodes?: ReturnType<typeof projectAgentActivity>['nodes'];
  };
  readonly getActivityNodes?: () => ReturnType<typeof projectAgentActivity>['nodes'];
  readonly subagentActivityNodes?: ReturnType<typeof projectAgentActivity>['nodes'];
  readonly subagents?: AiSessionView['subagents'];
  readonly nodes: readonly AiConversationNode[];
  readonly metadataEvents: readonly AgentSessionEvent[];
  readonly derivedMetadata?: DerivedSessionMetadata;
}): AiSessionView {
  if (!state.snapshot) throw new Error('Agent Session snapshot is unavailable');
  const events = projected?.metadataEvents ?? state.events;
  const activity = projected?.activity ?? projectAgentActivity(state.events);
  const committedNodes = projected?.nodes ?? projectAgentChatNodes(state.events);
  const storageFault = state.storageFaultAtSeq !== undefined && !state.hasTerminalEvent;
  const status = storageFault ? 'failed' : activity.status;
  const nodes = storageFault ? committedNodes.map(settleUnsavedOutput) : committedNodes;
  const derived = projected?.derivedMetadata ?? deriveSessionMetadata(state.snapshot, events);
  const { header, recovery } = derived;
  const task = activity.plan === undefined
    ? state.snapshot.task
    : activity.plan === null
      ? (({ plan: _plan, ...rest }) => rest)(state.snapshot.task)
      : { ...state.snapshot.task, plan: activity.plan };
  const terminalOrArchived = storageFault || state.snapshot.archived || status === 'completed'
    || status === 'failed' || status === 'cancelled';
  let resolvedActivityNodes = activity.nodes;
  const getActivityNodes = projected?.getActivityNodes;
  const resolveActivityNodes = (): ReturnType<typeof projectAgentActivity>['nodes'] => {
    if (resolvedActivityNodes !== undefined) return resolvedActivityNodes;
    resolvedActivityNodes = getActivityNodes ? getActivityNodes() : [];
    return resolvedActivityNodes;
  };
  const subagentActivityNodes = projected?.subagentActivityNodes
    ?? resolveActivityNodes().filter((node) => node.kind === 'subagent');
  const subagents = projected?.subagents ?? activity.agents.filter((agent) => (
    agent.descriptorId !== undefined
    && agent.parentSessionId === state.snapshot?.header.sessionId
  ));
  return {
    summary: sessionSummary({ ...state.snapshot, header }, state.events, status, events, derived.latestTitle),
    snapshot: {
      kind: 'agent',
      value: {
        ...state.snapshot,
        status: activity.status,
        ended: derived.ended,
        uncertainNativeEffects: derived.uncertainNativeEffects,
        header,
        task,
      },
    },
    nodes,
    get activityNodes() {
      return resolveActivityNodes();
    },
    subagentActivityNodes,
    taskPlanActive: activity.planActive,
    subagents,
    inbox: derived.inbox,
    pendingApproval: terminalOrArchived ? null : pendingApproval(nodes),
    pendingQuestion: terminalOrArchived ? null : derived.pendingQuestion,
    pendingSkillProposal: terminalOrArchived ? null : derived.pendingSkillProposal,
    status,
    statusReason: storageFault ? 'journalWriteFailed' : activity.statusReason,
    activeRetry: terminalOrArchived ? undefined : activity.activeRetry,
    recovery,
    error: storageFault ? { kind: 'terminal', message: 'journalWriteFailed', retryable: false }
      : status === 'failed' || status === 'cancelled' ? terminalError(nodes) : null,
    syncError: state.syncError ? normalizeAiSessionError(state.syncError) : undefined,
    syncRecovery: state.syncRecovery,
    storageFaultAtSeq: storageFault ? state.storageFaultAtSeq : undefined,
    throughSeq: state.lastCommittedSeq ?? null,
    revision: state.lastCommittedSeq === undefined ? state.snapshot.eventCount : state.lastCommittedSeq + 1,
    committedOperationIds: derived.committedOperationIds,
    canLoadOlder: Boolean(state.hasOlderEvents),
    contextUsage: derived.contextUsage,
    canCompactContext: derived.canCompactContext,
  };
}

/** A session-owned incremental projection, discarded together with its client. */
export function createAgentSessionViewProjector(): (state: AgentSessionStreamState) => AiSessionView {
  let previous: AgentSessionStreamState | undefined;
  let view: AiSessionView | undefined;
  let cachedMetadataSnapshot: AgentSessionSnapshot | null = null;
  let cachedMetadataEvents: readonly AgentSessionEvent[] | null = null;
  let cachedMetadataLength = -1;
  let cachedDerivedMetadata: DerivedSessionMetadata | undefined;
  let cachedAgentsRef: ReturnType<typeof projectAgentActivity>['agents'] | undefined;
  let cachedSubagentsSessionId: string | undefined;
  let cachedSubagents: AiSessionView['subagents'];
  const chat = createAgentChatProjector();
  const activity = createAgentActivitySummaryProjector();
  const activityNodes = createAgentActivityNodesProjector();
  const subagentActivityNodes = createAgentSubagentActivityNodesProjector();
  // Chunks and skill observations affect chat/Activity, never inbox, header,
  // question, skill proposal, or context-usage metadata.
  const metadata = createCommittedEventProjection(() => {
    const events: AgentSessionEvent[] = [];
    return {
      apply(event) {
        if (event.type !== 'assistant/chunk' && event.type !== 'skill/catalog_observed') {
          events.push(event);
        }
      },
      snapshot() { return events; },
    };
  }, { effectiveTimeline: true });
  return (state) => {
    // connect() publishes and returns the same committed window. Preserve the
    // view identity so both consumers can reuse it without replaying metadata.
    if (view && previous && previous.snapshot === state.snapshot && previous.events === state.events
      && previous.lastCommittedSeq === state.lastCommittedSeq
      && previous.syncError === state.syncError
      && previous.syncRecovery === state.syncRecovery
      && previous.storageFaultAtSeq === state.storageFaultAtSeq
      && previous.hasOlderEvents === state.hasOlderEvents
      && previous.hasTerminalEvent === state.hasTerminalEvent) return view;
    const metadataEvents = metadata(state.events);
    if (
      state.snapshot
      && (cachedMetadataSnapshot !== state.snapshot
        || cachedMetadataEvents !== metadataEvents
        || cachedMetadataLength !== metadataEvents.length)
    ) {
      cachedDerivedMetadata = deriveSessionMetadata(state.snapshot, metadataEvents);
      cachedMetadataSnapshot = state.snapshot;
      cachedMetadataEvents = metadataEvents;
      cachedMetadataLength = metadataEvents.length;
    }
    const projectedActivity = activity(state.events);
    const sessionId = state.snapshot?.header.sessionId;
    if (cachedAgentsRef !== projectedActivity.agents || cachedSubagentsSessionId !== sessionId) {
      cachedAgentsRef = projectedActivity.agents;
      cachedSubagentsSessionId = sessionId;
      cachedSubagents = projectedActivity.agents.filter((agent) => (
        agent.descriptorId !== undefined
        && agent.parentSessionId === sessionId
      ));
    }
    const eventsSnapshot = state.events;
    view = agentSessionView(state, {
      activity: projectedActivity,
      getActivityNodes: () => activityNodes(eventsSnapshot),
      subagentActivityNodes: subagentActivityNodes(eventsSnapshot),
      subagents: cachedSubagents,
      nodes: chat(eventsSnapshot),
      metadataEvents,
      derivedMetadata: state.snapshot ? cachedDerivedMetadata : undefined,
    });
    previous = state;
    return view;
  };
}

function listSummary(page: AgentSessionListPage): readonly AiSessionSummary[] {
  return page.sessions.map((session) => {
    const isProjectSession = session.header.target?.targetId === 'workbench-ai'
      || isAgentWorkspaceProjectSessionId(session.header.sessionId);
    const workspaceRoot = isProjectSession
      ? sessionWorkspaceRoot(session.header.target)
      : undefined;
    const projectKey = isProjectSession
      ? sessionProjectKey(session.header.target, workspaceRoot)
      : undefined;
    return {
      id: session.header.sessionId,
      kind: 'agent',
      title: session.header.title ?? fallbackSessionTitle(session.header.goal),
      updatedAt: new Date(session.updatedAtUnixMs ?? session.header.createdAtUnixMs).toISOString(),
      status: session.status,
      scopeKey: sessionScopeKey(session.header.target, session.header.sessionId),
      targetId: session.header.target?.targetId,
      targetLabel: session.header.target?.label,
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(projectKey ? { projectKey } : {}),
      parentSessionId: session.header.parentSessionId,
      subagent: sessionSubagentSummary(session.header.subagent),
      archived: session.archived,
      revision: session.eventCount,
    };
  });
}

function sessionScopeKey(
  target: AgentSessionSnapshot['header']['target'],
  sessionId: string,
): string {
  if (target?.targetId === 'workbench-ai') return target.targetId;
  if (isAgentWorkspaceProjectSessionId(sessionId) && target?.kind === 'remote') {
    const key = sessionProjectKey(target, sessionWorkspaceRoot(target));
    if (key) return key;
  }
  return (target && terminalLoginScopeKey(target)) ?? target?.targetId ?? sessionId;
}

/** Create the Agent adapter over the existing subscribe-first committed client. */
export function createAgentSessionAdapter(
  dependencies: AgentSessionAdapterDependencies = defaultDependencies,
): AiSessionAdapter<'agent'> {
  const entries = new Map<string, AgentAdapterEntry>();
  const pendingSettingsBySession = new Map<string, PendingSessionSettings>();
  let disposed = false;

  const assertActive = (): void => {
    if (disposed) throw new DOMException('Agent session adapter disposed', 'AbortError');
  };

  const DEFAULT_MAX_IDLE_SESSIONS = 3;
  const DEFAULT_MAX_IDLE_EVENTS = 10_000;
  const DEFAULT_MAX_IDLE_BYTES = 32 * 1024 * 1024;

  const clientEventCount = (client: AgentCommittedClientLike): number => (
    typeof client.eventCount === 'number' ? client.eventCount : client.state().events.length
  );

  const clientEstimatedBytes = (client: AgentCommittedClientLike): number => {
    if (typeof client.estimatedBytes === 'number') return client.estimatedBytes;
    let total = 0;
    for (const event of client.state().events) {
      total += estimateAgentEventBytes(event);
    }
    return total;
  };

  const clientRefresh = (client: AgentCommittedClientLike): Promise<AgentSessionStreamState> => (
    typeof client.refresh === 'function' ? client.refresh() : client.reconnect()
  );

  const evict = (sessionId: string): void => {
    const entry = entries.get(sessionId);
    if (!entry) return;
    entry.stopListening();
    entry.client.disconnect();
    entry.view = undefined;
    entries.delete(sessionId);
  };

  // Retain a small warm working set bounded by session count, event count, and
  // estimated bytes. Native runtimes own execution; evicting a frontend
  // subscription never stops a task or discards its durable journal.
  const trim = (budget?: AiSessionAdapterTrimBudget): number => {
    const maxIdleSessions = Math.max(0, budget?.maxIdleSessions ?? DEFAULT_MAX_IDLE_SESSIONS);
    const maxIdleEvents = Math.max(0, budget?.maxIdleEvents ?? DEFAULT_MAX_IDLE_EVENTS);
    const maxIdleBytes = Math.max(0, budget?.maxIdleBytes ?? DEFAULT_MAX_IDLE_BYTES);
    const idle = [...entries].filter(([, entry]) => !entry.listeners.size && !entry.leases && !entry.connecting);
    let events = idle.reduce((count, [, entry]) => count + clientEventCount(entry.client), 0);
    let bytes = idle.reduce((total, [, entry]) => total + clientEstimatedBytes(entry.client), 0);
    let evicted = 0;
    while (idle.length > maxIdleSessions || events > maxIdleEvents || bytes > maxIdleBytes) {
      const oldest = idle.shift();
      if (!oldest) break;
      events -= clientEventCount(oldest[1].client);
      bytes -= clientEstimatedBytes(oldest[1].client);
      evict(oldest[0]);
      evicted += 1;
    }
    return evicted;
  };

  const getMemoryStats = (): AiSessionAdapterMemoryStats => {
    let activeSessions = 0;
    let idleSessions = 0;
    let totalEvents = 0;
    let estimatedEventBytes = 0;
    for (const entry of entries.values()) {
      if (entry.listeners.size > 0 || entry.leases > 0 || entry.connecting) {
        activeSessions += 1;
      } else {
        idleSessions += 1;
      }
      totalEvents += clientEventCount(entry.client);
      estimatedEventBytes += clientEstimatedBytes(entry.client);
    }
    return {
      totalSessions: entries.size,
      activeSessions,
      idleSessions,
      totalEvents,
      estimatedEventBytes,
    };
  };

  const ensureEntry = (sessionId: string): AgentAdapterEntry => {
    assertActive();
    const existing = entries.get(sessionId);
    if (existing) {
      entries.delete(sessionId);
      entries.set(sessionId, existing);
      return existing;
    }
    const client = dependencies.client(sessionId);
    const listeners = new Set<AiSessionListener>();
    const projectCommitted = createAgentSessionViewProjector();
    const entry: AgentAdapterEntry = {
      projectCommitted,
      project: (state) => withPendingSessionSettings(projectCommitted(state), pendingSettingsBySession.get(sessionId)),
      client,
      listeners,
      leases: 0,
      stopListening: client.onChange((state) => {
        // Hidden sessions ingest committed events, but do not build chat,
        // activity and metadata views until an observer needs them.
        if (!listeners.size && !entry.leases) { trim(); return; }
        const view = entry.project(state);
        entry.view = view;
        for (const listener of listeners) listener(view);
      }),
    };
    entries.set(sessionId, entry);
    return entry;
  };

  const openEntry = async (sessionId: string): Promise<AiSessionView> => {
    const entry = ensureEntry(sessionId);
    entry.connecting ??= entry.client.connect().catch((error) => {
      if (error instanceof Error && error.name === 'AbortError' && entries.get(sessionId) === entry) {
        return entry.client.connect();
      }
      throw error;
    }).then((state) => {
      const view = entry.project(state);
      entry.view = view;
      return view;
    }).finally(() => {
      entry.connecting = undefined;
      trim();
    });
    return entry.connecting;
  };

  const reopenEndedSession = async (
    sessionId: string,
    current?: AiSessionView,
    signal?: AbortSignal,
  ): Promise<AiSessionView> => {
    const view = current ?? await openEntry(sessionId);
    signal?.throwIfAborted();
    if (!view.snapshot.value.ended
      && !['cancelled', 'failed', 'completed'].includes(view.status)) return view;
    await (dependencies.resume ?? invokeResumeAgentRuntime)({ sessionId });
    signal?.throwIfAborted();
    assertActive();
    const entry = ensureEntry(sessionId);
    const state = await entry.client.reconnect();
    signal?.throwIfAborted();
    if (disposed || entries.get(sessionId) !== entry) return view;
    const resumed = entry.project(state);
    entry.view = resumed;
    for (const listener of entry.listeners) listener(resumed);
    return resumed;
  };

  const publish = (entry: AgentAdapterEntry, view: AiSessionView): AiSessionView => {
    entry.view = view;
    for (const listener of entry.listeners) listener(view);
    return view;
  };

  /** Apply deferred settings to a live Session before it admits new input.
   * Permission goes first so the next turn never runs under the old mode. Each
   * applied value leaves the pending set immediately, so a failure keeps only
   * what still needs to be applied and aborts the caller. */
  const applyPendingSettings = async (
    sessionId: string,
    view: AiSessionView,
    signal?: AbortSignal,
  ): Promise<AiSessionView> => {
    const entry = ensureEntry(sessionId);
    const currentPending = pendingSettingsBySession.get(sessionId);
    if (!currentPending) return view;
    const clearIfMatching = <K extends keyof PendingSessionSettings>(
      key: K,
      applied: PendingSessionSettings[K],
    ): void => {
      const latest = pendingSettingsBySession.get(sessionId);
      if (!latest) return;
      const matches = key === 'model'
        ? JSON.stringify(latest.model) === JSON.stringify(applied)
        : latest[key] === applied;
      if (!matches) return;
      const next: PendingSessionSettings = { ...latest, [key]: undefined };
      if (next.model || next.permissionMode || next.executionSurface) {
        pendingSettingsBySession.set(sessionId, next);
      } else {
        pendingSettingsBySession.delete(sessionId);
      }
    };
    const { permissionMode, executionSurface, model } = currentPending;
    if (permissionMode) {
      await (dependencies.setPermission ?? invokeSetAgentRuntimePermission)({ sessionId, mode: permissionMode });
      clearIfMatching('permissionMode', permissionMode);
      signal?.throwIfAborted();
    }
    if (executionSurface) {
      await (dependencies.setExecutionSurface ?? invokeSetAgentRuntimeExecutionSurface)({ sessionId, surface: executionSurface });
      clearIfMatching('executionSurface', executionSurface);
      signal?.throwIfAborted();
    }
    if (model) {
      await (dependencies.selectModel ?? invokeSelectAgentRuntimeModel)({ sessionId, selection: {
        routeId: model.routeId, modelId: model.modelId, reasoningEffort: model.reasoningEffort } });
      clearIfMatching('model', model);
      signal?.throwIfAborted();
    }
    const state = await clientRefresh(entry.client);
    signal?.throwIfAborted();
    return publish(entry, entry.project(state));
  };

  const resumeEndedSession = async (
    sessionId: string,
    current?: AiSessionView,
    signal?: AbortSignal,
  ): Promise<AiSessionView> => applyPendingSettings(
    sessionId,
    await reopenEndedSession(sessionId, current, signal),
    signal,
  );

  /** Record a setting for an ended Session instead of reopening it. */
  const recordDeferredSetting = (sessionId: string, patch: PendingSessionSettings): void => {
    const entry = ensureEntry(sessionId);
    const committed = entry.projectCommitted(entry.client.state());
    const normalized = normalizePendingSettings(committed.snapshot.value.header,
      { ...pendingSettingsBySession.get(sessionId), ...patch });
    if (normalized) pendingSettingsBySession.set(sessionId, normalized);
    else pendingSettingsBySession.delete(sessionId);
    publish(entry, entry.project(entry.client.state()));
  };

  const waitForCommittedOperation = async (
    sessionId: string,
    clientOperationId: string,
    command: (view: AiSessionView, signal: AbortSignal) => Promise<unknown>,
    options: { readonly confirmed?: (view: AiSessionView) => boolean; readonly question?: AnswerQuestionInput } = {},
  ): Promise<void> => {
    const entry = ensureEntry(sessionId);
    const question = options.question;
    const confirmationError = (error: unknown): Error => question
      ? new QuestionSubmissionError(questionSubmissionIssue(error, 'confirm'))
      : error instanceof Error ? error : new Error(String(error));
    const timedOut = () => confirmationError(new Error('Committed Agent Runtime operation confirmation timed out'));
    const confirmed = options.confirmed ?? ((view: AiSessionView) => view.committedOperationIds?.includes(clientOperationId) === true);
    let canConfirm = !options.confirmed;
    let hasReceipt = false;
    let acknowledge!: () => void;
    const committed = new Promise<void>(resolve => { acknowledge = resolve; });
    const listener: AiSessionListener = next => {
      if (canConfirm && confirmed(next)) {
        hasReceipt = true;
        acknowledge();
      }
    };
    entry.listeners.add(listener);
    try {
      await withOperationDeadline(18_000, timedOut, async (signal) => {
        const view = entry.view ?? await Promise.race([openEntry(sessionId), committed.then(() => undefined)]);
        signal.throwIfAborted();
        if (!view || hasReceipt || (canConfirm && confirmed(view))) return;
        // Let a live receipt settle the operation independently of the command
        // reply or a backfill that is already in flight.
        await awaitMutationAcknowledgement(() => {
          signal.throwIfAborted();
          if (hasReceipt) return Promise.resolve();
          const request = command(view, signal);
          canConfirm = true;
          if (entry.view) listener(entry.view);
          return request;
        }, committed, async trigger => {
          signal.throwIfAborted();
          if (entry.view && confirmed(entry.view)) return;
          const failure = trigger.kind === 'error' ? trigger.error : undefined;
          let state: AgentSessionStreamState;
          try { state = await entry.client.reconnect(); }
          catch (error) {
            if (!question && trigger.kind === 'error') throw failure;
            throw confirmationError(error);
          }
          signal.throwIfAborted();
          const refreshed = entry.project(state);
          entry.view = refreshed;
          for (const subscribed of entry.listeners) subscribed(refreshed);
          if (confirmed(refreshed)) return;
          if (question) {
            const issue = reconcileQuestionSubmission(question, refreshed, trigger.kind === 'error'
              ? questionSubmissionIssue(failure)
              : questionSubmissionIssue('Committed question answer is not visible yet', 'confirm'));
            if (issue) throw new QuestionSubmissionError(issue);
            return;
          }
          if (trigger.kind === 'error') throw failure;
          throw timedOut();
        }, { backfillAfterMs: 15_000, backfillOnSuccess: Boolean(question), signal });
      });
    } finally {
      entry.listeners.delete(listener);
    }
  };

  const decision = (input: AiApprovalRejectionInput) => ({
    sessionId: input.sessionId,
    turnId: input.turnId,
    stepId: input.stepId,
    requestId: input.requestId,
    callId: input.callId,
    approvalId: input.approvalId,
    ...(input.rejectionReason?.trim() ? { reason: input.rejectionReason.trim() } : {}),
    ...(input.allowForSession ? { allowForSession: true } : {}),
    ...(input.allowForHost ? { allowForHost: true } : {}),
  });

  const createSession = async (
    input: Extract<AiCreateSessionInput, { readonly kind: 'agent' }>,
  ): Promise<AiSessionView> => {
    await dependencies.createSession(input.request);
    return openEntry(input.request.sessionId);
  };

  const admit = async (sessionId: string, input: AiSubmitInput<'agent'>,
    command: () => Promise<AgentSessionSnapshot>): Promise<boolean> => {
    const entry = ensureEntry(sessionId);
    const confirmed = (events: readonly AgentSessionEvent[]): boolean => events.some(event => (
      event.type === 'agent/inbox/spliced' && event.data.operation === 'enqueued'
      && event.data.messages.some(message => message.clientSubmissionId === input.clientOperationId)
    ));
    const isPaused = (snapshot: AgentSessionSnapshot | null | undefined): boolean => snapshot?.status === 'failed'
      || Boolean(snapshot?.inbox.pausedIds?.includes(input.clientOperationId));
    let resolveObserved!: (paused: boolean) => void;
    const observed = new Promise<boolean>(resolve => { resolveObserved = resolve; });
    const listener: AiSessionListener = view => {
      if (view.committedOperationIds?.includes(input.clientOperationId)) {
        resolveObserved(view.status === 'failed' || view.inbox.some(item => item.clientSubmissionId === input.clientOperationId && item.paused));
      }
    };
    entry.listeners.add(listener);
    try {
      return await awaitInboxAdmission(async () => isPaused(await command()), observed, async signal => {
        let refreshed: AgentSessionStreamState;
        try { refreshed = await clientRefresh(entry.client); }
        catch { return { kind: 'unavailable' }; }
        signal.throwIfAborted();
        entry.view = entry.project(refreshed);
        for (const subscribed of entry.listeners) subscribed(entry.view);
        return confirmed(refreshed.events) ? { kind: 'found', paused: isPaused(refreshed.snapshot) } : { kind: 'missing' };
      });
    } finally {
      entry.listeners.delete(listener);
    }
  };

  const adapter = {
    kind: 'agent',
    async list(input: ListSessionsInput): Promise<AiSessionSummaryPage> {
      const page = await dependencies.list({ cursor: input.cursor, limit: input.limit });
      const sessions = listSummary(page).filter((session) => (
        (input.scopeKey === undefined || session.scopeKey === input.scopeKey)
        && (input.targetId === undefined || session.targetId === input.targetId)
        && (input.archived === undefined || session.archived === input.archived)
      ));
      return { sessions, nextCursor: page.nextCursor };
    },
    async answerQuestion(input): Promise<void> {
      await waitForCommittedOperation(input.identity.sessionId, input.clientOperationId,
        () => dependencies.answerQuestion(input), { question: input });
    },
    async listFileReferences(sessionId, query, signal) {
      if (signal.aborted) throw new Error('Cancelled');
      return (dependencies.listFileReferences ?? invokeListAgentFileReferences)(sessionId, query, signal);
    },
    async listSkills(sessionId) {
      return (dependencies.listSkills ?? invokeListAgentRuntimeSkills)(sessionId);
    },
    async resolveSkillProposal(input): Promise<void> {
      await waitForCommittedOperation(input.identity.sessionId, input.clientOperationId,
        () => (dependencies.resolveSkillProposal ?? invokeResolveAgentRuntimeSkillProposal)(input));
    },
    async inspectSkillTarget(input) {
      return (dependencies.inspectSkillTarget ?? invokeInspectAgentRuntimeSkillTarget)(input);
    },
    create: createSession,
    async continueOnTarget(input) {
      await invokeContinueAgentRuntimeOnTarget(input.request);
      return openEntry(input.request.sessionId);
    },
    async reconnectTerminal(sessionId, previousSessionId, terminalSessionId) {
      const priorEntry = entries.get(sessionId);
      await (dependencies.reconnectTerminal ?? invokeReconnectAgentTerminal)({ sessionId, previousSessionId, terminalSessionId });
      assertActive();
      if (priorEntry && entries.get(sessionId) !== priorEntry) {
        throw new DOMException('Agent session evicted during reconnect', 'AbortError');
      }
      // Reopening belongs to the explicit reconnect action, never to background
      // file/skill discovery that may finish after a terminal was closed.
      const entry = ensureEntry(sessionId);
      // Reconnecting a terminal determines permissionMode on the backend;
      // drop any deferred permission change so it cannot override that decision.
      const pending = pendingSettingsBySession.get(sessionId);
      if (pending?.permissionMode) {
        const next: PendingSessionSettings = { ...pending, permissionMode: undefined };
        if (next.model || next.executionSurface) pendingSettingsBySession.set(sessionId, next);
        else pendingSettingsBySession.delete(sessionId);
      }
      const rebound = entry.project(await entry.client.reconnect());
      if (disposed || entries.get(sessionId) !== entry) return rebound;
      entry.view = await resumeEndedSession(sessionId, rebound);
      if (disposed || entries.get(sessionId) !== entry) return entry.view;
      for (const listener of entry.listeners) listener(entry.view);
      return entry.view;
    },
    open: openEntry,
    peek(sessionId: string) {
      if (disposed) return undefined;
      const entry = entries.get(sessionId);
      if (!entry?.view) return undefined;
      ensureEntry(sessionId);
      entry.view = entry.project(entry.client.state());
      return entry.view;
    },
    async selectModel(sessionId, provider) {
      const selection = { routeId: provider.id, modelId: provider.model, reasoningEffort: provider.reasoningEffort };
      const view = await openEntry(sessionId);
      const original = entries.get(sessionId);
      if (defersSettings(view)) {
        const value = view.snapshot.value;
        const liveEvents = entries.get(sessionId)?.client.state().events ?? [];
        const retainedImages = value.surface.messages.some(m => m.role === 'userImages')
          || view.inbox.some(m => !m.consumed && (m.images?.length ?? 0) > 0)
          || hasRetainedImagesInEvents(liveEvents);
        if (retainedImages) requireVision(provider);
        recordDeferredSetting(sessionId, { model: selection });
        return;
      }
      await resumeEndedSession(sessionId, view);
      await (dependencies.selectModel ?? invokeSelectAgentRuntimeModel)({ sessionId, selection });
      if (disposed || (original && entries.get(sessionId) !== original)) return;
      const entry = ensureEntry(sessionId);
      const state = await clientRefresh(entry.client);
      if (disposed || entries.get(sessionId) !== entry) return;
      entry.view = entry.project(state);
      for (const listener of entry.listeners) listener(entry.view);
    },
    async setPermission(sessionId, mode) {
      const view = await openEntry(sessionId);
      const original = entries.get(sessionId);
      if (defersSettings(view)) {
        recordDeferredSetting(sessionId, { permissionMode: mode });
        return;
      }
      await resumeEndedSession(sessionId, view);
      await (dependencies.setPermission ?? invokeSetAgentRuntimePermission)({ sessionId, mode });
      if (disposed || (original && entries.get(sessionId) !== original)) return;
      const entry = ensureEntry(sessionId);
      const state = await clientRefresh(entry.client);
      if (disposed || entries.get(sessionId) !== entry) return;
      entry.view = entry.project(state);
      for (const listener of entry.listeners) listener(entry.view);
    },
    async setExecutionSurface(sessionId, surface) {
      const view = await openEntry(sessionId);
      const original = entries.get(sessionId);
      if (defersSettings(view)) {
        const target = view.snapshot.value.header.target;
        if (target?.localSandboxRequired === 'windowsAppContainer' && surface !== 'direct') {
          throw new Error('WINDOWS_SANDBOX_DIRECT_REQUIRED');
        }
        recordDeferredSetting(sessionId, { executionSurface: surface });
        return;
      }
      await resumeEndedSession(sessionId, view);
      await (dependencies.setExecutionSurface ?? invokeSetAgentRuntimeExecutionSurface)({ sessionId, surface });
      if (disposed || (original && entries.get(sessionId) !== original)) return;
      const entry = ensureEntry(sessionId);
      const state = await clientRefresh(entry.client);
      if (disposed || entries.get(sessionId) !== entry) return;
      entry.view = entry.project(state);
      for (const listener of entry.listeners) listener(entry.view);
    },
    async bindProjectRoot(sessionId, root) {
      const original = entries.get(sessionId);
      await resumeEndedSession(sessionId);
      await invokeBindAgentProjectRoot({ sessionId, root });
      if (disposed || (original && entries.get(sessionId) !== original)) return;
      const entry = ensureEntry(sessionId);
      const state = await entry.client.reconnect();
      if (disposed || entries.get(sessionId) !== entry) return;
      entry.view = entry.project(state);
      for (const listener of entry.listeners) listener(entry.view);
    },
    subscribe(sessionId: string, listener: AiSessionListener): () => void {
      const entry = ensureEntry(sessionId);
      entry.listeners.add(listener);
      if (entry.view) {
        entry.view = entry.project(entry.client.state());
        listener(entry.view);
      }
      void openEntry(sessionId).catch(() => undefined);
      return () => {
        entry.listeners.delete(listener);
        trim();
      };
    },
    async submit(
      sessionId: string | null,
      input: AiSubmitInput<'agent'>,
    ): Promise<AiSubmitReceipt> {
      const content = input.content;
      const hasImages = Boolean(input.images?.length);
      if (!content.trim() && !hasImages) throw new Error('Agent submission content is empty');
      if (hasImages) requireVision(input.provider);
      let resolvedSessionId = sessionId;
      if (resolvedSessionId === null) {
        if (!input.create) throw new Error('Agent submission requires create input for a new session');
        resolvedSessionId = (await createSession(input.create)).summary.id;
      }
      let view = await openEntry(resolvedSessionId);
      const committed = ensureEntry(resolvedSessionId).client.state().events.find(event => (
        event.type === 'agent/inbox/spliced' && event.data.operation === 'enqueued'
        && event.data.messages.some(message => message.clientSubmissionId === input.clientOperationId)
      ));
      if (committed?.type === 'agent/inbox/spliced' && !hasImages && !view.snapshot.value.header.subagent) {
        const message = { sessionId: resolvedSessionId, messageId: input.clientOperationId,
          clientSubmissionId: input.clientOperationId, content,
          ...(input.targetTurnId ? { targetTurnId: input.targetTurnId } : {}),
          ...(input.terminalContext ? { terminalContext: input.terminalContext } : {}) };
        const paused = await admit(resolvedSessionId, input, () => input.mode === 'nextStep'
          ? dependencies.steer(message) : dependencies.followup(message));
        return { sessionId: resolvedSessionId, clientOperationId: input.clientOperationId, mode: input.mode, ...(paused ? { paused: true } : {}) };
      }
      if (view.summary.archived) {
        throw new Error('This conversation cannot accept human follow-up messages');
      }
      if (committed && hasImages && dependencies.submitImages) {
        const submitImages = dependencies.submitImages;
        const paused = await admit(resolvedSessionId, input, () => submitImages({ sessionId: resolvedSessionId,
          clientOperationId: input.clientOperationId, content, images: input.images!,
          lane: input.mode === 'nextStep' ? 'nextStep' : 'nextTurn',
          ...(input.targetTurnId ? { targetTurnId: input.targetTurnId } : {}) }));
        return { sessionId: resolvedSessionId, clientOperationId: input.clientOperationId, mode: input.mode, ...(paused ? { paused: true } : {}) };
      }
      const child = view.snapshot.value.header.subagent;
      if (child) {
        const parentSessionId = view.snapshot.value.header.parentSessionId;
        if (!child.continuable || !parentSessionId) {
          throw new Error('This one-shot subagent cannot accept human follow-up messages');
        }
        if (hasImages) throw new Error('Subagent continuation accepts text only');
        if (!committed && childBudgetExhausted(view.snapshot.value)) {
          throw new Error('subagentBudgetExhausted: cumulative child budget is exhausted');
        }
        await admit(resolvedSessionId, input, () => dependencies.sendChildInput({
          parentSessionId,
          childSessionId: resolvedSessionId,
          content,
          clientSubmissionId: input.clientOperationId,
        }));
        return {
          sessionId: resolvedSessionId,
          clientOperationId: input.clientOperationId,
          mode: 'nextTurn',
        };
      }
      const deferredModel = pendingSettingsBySession.get(resolvedSessionId)?.model;
      const paused = input.paused || (input.queued && view.status === 'failed');
      if (!paused || hasImages) view = await resumeEndedSession(resolvedSessionId, view);
      // An idle restored Session needs an owning runtime before its next input. start is idempotent.
      // A text follow-up still sends retained image bytes. Reattach after process restart
      // and apply the same vision preflight before accepting more Inbox content.
      const liveEvents = entries.get(resolvedSessionId)?.client.state().events ?? [];
      const retainedImages = view.snapshot.value.surface.messages.some(m => m.role === 'userImages')
        || hasRetainedImagesInEvents(liveEvents);
      if (retainedImages) requireVision(input.provider);
      if (hasImages || (!paused && (input.mode === 'start' || view.status === 'idle' || retainedImages))) {
        const selection = deferredModel
          ? { routeId: deferredModel.routeId, modelId: deferredModel.modelId, reasoningEffort: deferredModel.reasoningEffort }
          : { routeId: input.provider.id, modelId: input.provider.model, reasoningEffort: input.provider.reasoningEffort };
        await dependencies.start({ sessionId: resolvedSessionId, selection });
      }
      const message = {
        sessionId: resolvedSessionId,
        messageId: input.clientOperationId,
        clientSubmissionId: input.clientOperationId,
        content,
        ...(paused ? { paused: true } : {}),
        ...(input.targetTurnId ? { targetTurnId: input.targetTurnId } : {}),
        ...(input.terminalContext ? { terminalContext: input.terminalContext } : {}),
      };
      let admittedPaused = Boolean(paused);
      if (hasImages) {
        if (!dependencies.submitImages) throw new Error('Image transport is unavailable');
        const submitImages = dependencies.submitImages;
        admittedPaused = await admit(resolvedSessionId, input, () => submitImages({ sessionId: resolvedSessionId, clientOperationId: input.clientOperationId,
          content, images: input.images!, lane: input.mode === 'nextStep' ? 'nextStep' : 'nextTurn',
          ...(paused ? { paused: true } : {}),
          ...(input.targetTurnId ? { targetTurnId: input.targetTurnId } : {}),
          ...(input.terminalContext ? { terminalContext: input.terminalContext } : {}) }));
      }
      else admittedPaused = await admit(resolvedSessionId, input, () => input.mode === 'nextStep'
        ? dependencies.steer(message) : dependencies.followup(message));
      return {
        sessionId: resolvedSessionId,
        clientOperationId: input.clientOperationId,
        mode: input.mode,
        ...(admittedPaused || paused ? { paused: true } : {}),
      };
    },
    async stop(sessionId: string): Promise<void> {
      const current = await openEntry(sessionId);
      const original = entries.get(sessionId);
      const parentSessionId = current.snapshot.value.header.parentSessionId;
      if (current.snapshot.value.header.subagent && parentSessionId) {
        await dependencies.cancelChild({ parentSessionId, childSessionId: sessionId });
      } else {
        await dependencies.stop({ sessionId });
      }
      if (disposed || (original && entries.get(sessionId) !== original)) return;
      const entry = ensureEntry(sessionId);
      const state = await clientRefresh(entry.client);
      if (disposed || entries.get(sessionId) !== entry) return;
      entry.view = entry.project(state);
      for (const listener of entry.listeners) listener(entry.view);
    },
    async approve(input: AiApprovalDecisionInput): Promise<void> {
      await dependencies.approve(decision(input));
    },
    async reject(input: AiApprovalRejectionInput): Promise<void> {
      await dependencies.reject(decision(input));
    },
    async loadApprovalArguments(input: AiApprovalDecisionInput): Promise<unknown | null> {
      return dependencies.approvalArguments?.(decision(input)) ?? null;
    },
    async archive(sessionId: string): Promise<void> {
      await dependencies.archive({ sessionId });
      pendingSettingsBySession.delete(sessionId);
      evict(sessionId);
    },
    async delete(sessionId: string): Promise<void> {
      await dependencies.delete({ sessionId });
      pendingSettingsBySession.delete(sessionId);
      evict(sessionId);
    },
    evict,
    async mutateInbox(input: AiInboxMutationInput): Promise<void> {
      const { sessionId, expectedRevision, clientOperationId, ...mutation } = input;
      await waitForCommittedOperation(sessionId, clientOperationId, async (current, signal) => {
        let revision = expectedRevision;
        if (mutation.type === 'resume') {
          const view = await resumeEndedSession(sessionId, current, signal);
          const selection = view.snapshot.value.header.modelSelection;
          if (!selection) throw new Error('Select a model before resuming queued input');
          await dependencies.start({ sessionId, selection });
          signal.throwIfAborted();
          revision = ensureEntry(sessionId).view?.revision ?? expectedRevision;
        }
        return dependencies.mutateInbox({ sessionId, expectedRevision: revision, clientOperationId, mutation });
      });
    },
    async rename(input: AiSessionRenameInput): Promise<void> {
      await waitForCommittedOperation(input.sessionId, input.clientOperationId, () => (
        dependencies.rename(input)
      ));
    },
    async refresh(sessionId: string): Promise<AiSessionView> {
      const entry = ensureEntry(sessionId);
      return withOperationDeadline(18_000, () => new Error('Agent Runtime refresh timed out'), async signal => {
        const state = await entry.client.reconnect();
        signal.throwIfAborted();
        const view = entry.project(state);
        entry.view = view;
        for (const listener of entry.listeners) listener(view);
        return view;
      });
    },
    async retrySync(sessionId: string): Promise<AiSessionView> {
      const entry = ensureEntry(sessionId);
      const state = await (entry.client.retrySync?.() ?? entry.client.reconnect());
      const view = entry.project(state);
      entry.view = view;
      for (const listener of entry.listeners) listener(view);
      return view;
    },
    async retryModel(sessionId, turnId): Promise<void> {
      // An old admission receipt does not prove a paused recovery was resumed.
      // Always dispatch the explicit action; native receipt handling is idempotent.
      let before = await openEntry(sessionId);
      // A model switched after the failure must govern the retry itself.
      if (pendingSettingsBySession.has(sessionId)) before = await resumeEndedSession(sessionId, before);
      const id = `${before.snapshot.value.header.subagent ? 'child' : 'model'}-retry-${turnId}`;
      await waitForCommittedOperation(sessionId, id, () => (dependencies.retryModel ?? invokeRetryAgentModel)({ sessionId, turnId }), {
        confirmed: modelRetryConfirmation(before, turnId),
      });
    },
    async wakeRetry(sessionId): Promise<boolean> {
      return (dependencies.wakeRetry ?? invokeWakeAgentRetry)({ sessionId });
    },
    async compactSession(sessionId: string): Promise<AiSessionView> {
      await (dependencies.compactSession ?? invokeCompactAgentSession)(sessionId);
      const entry = ensureEntry(sessionId);
      const state = await entry.client.reconnect();
      const view = entry.project(state);
      entry.view = view;
      for (const listener of entry.listeners) listener(view);
      return view;
    },
    async previewRewind(sessionId: string, targetMessageId: string) {
      return (dependencies.previewRewind ?? invokePreviewAgentSessionRewind)(sessionId, targetMessageId);
    },
    async rewindSession(sessionId: string, targetMessageId: string, rollbackFiles = false) {
      const result = await (dependencies.rewindSession ?? invokeRewindAgentSession)(
        sessionId,
        targetMessageId,
        rollbackFiles,
      );
      const entry = ensureEntry(sessionId);
      const state = await entry.client.reconnect();
      const view = entry.project(state);
      entry.view = view;
      for (const listener of entry.listeners) listener(view);
      return { view, result };
    },
    async loadOlder(sessionId: string, _cursor: string): Promise<readonly AiConversationNode[]> {
      const entry = ensureEntry(sessionId);
      if (!entry.client.loadOlder) return [];
      const state = await entry.client.loadOlder();
      const view = entry.project(state);
      if (entry.view !== view) {
        entry.view = view;
        for (const listener of entry.listeners) listener(view);
      }
      return [];
    },
    async loadArtifact(sessionId: string, artifactId: string, maxBytes: number) {
      return dependencies.loadArtifact({ sessionId, artifactId, maxBytes });
    },
    getMemoryStats,
    trimToBudget: trim,
    dispose(): void {
      disposed = true;
      for (const entry of entries.values()) {
        entry.stopListening();
        entry.client.disconnect();
      }
      entries.clear();
      pendingSettingsBySession.clear();
    },
  } satisfies AiSessionAdapter<'agent'>;

  // Mutation/recovery work must retain its client even when the user switches
  // terminals before the durable acknowledgement arrives.
  const protect = <Args extends unknown[], Result>(
    operation: (...args: Args) => Promise<Result>,
    identify: (...args: Args) => string | null,
  ) => async (...args: Args): Promise<Result> => {
    const sessionId = identify(...args);
    const entry = sessionId ? ensureEntry(sessionId) : undefined;
    if (entry) entry.leases++;
    try { return await operation(...args); }
    finally { if (entry) entry.leases--; trim(); }
  };
  return {
    ...adapter,
    create: protect(adapter.create, input => input.request.sessionId),
    continueOnTarget: protect(adapter.continueOnTarget, input => input.request.sessionId),
    open: protect(adapter.open, id => id),
    submit: protect(adapter.submit, (id, input) => id ?? input.create?.request.sessionId ?? null),
    approve: protect(adapter.approve, input => input.sessionId),
    reject: protect(adapter.reject, input => input.sessionId),
    answerQuestion: protect(adapter.answerQuestion, input => input.identity.sessionId),
    resolveSkillProposal: adapter.resolveSkillProposal
      ? protect(adapter.resolveSkillProposal, input => input.identity.sessionId)
      : undefined,
    inspectSkillTarget: adapter.inspectSkillTarget
      ? protect(adapter.inspectSkillTarget, input => input.sessionId)
      : undefined,
    selectModel: protect(adapter.selectModel, id => id),
    setPermission: protect(adapter.setPermission, id => id),
    setExecutionSurface: protect(adapter.setExecutionSurface, id => id),
    reconnectTerminal: protect(adapter.reconnectTerminal, id => id),
    bindProjectRoot: protect(adapter.bindProjectRoot, id => id),
    stop: protect(adapter.stop, id => id),
    mutateInbox: protect(adapter.mutateInbox, input => input.sessionId),
    rename: protect(adapter.rename, input => input.sessionId),
    refresh: protect(adapter.refresh, id => id),
    retrySync: protect(adapter.retrySync, id => id),
    retryModel: protect(adapter.retryModel, id => id),
    wakeRetry: protect(adapter.wakeRetry, id => id),
    compactSession: protect(adapter.compactSession, id => id),
    previewRewind: protect(adapter.previewRewind, id => id),
    rewindSession: protect(adapter.rewindSession, id => id),
  };
}
