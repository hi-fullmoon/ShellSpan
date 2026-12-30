import { isAutomaticApprovalReason } from './approval-presentation';
import { createSkillObservationDeduplicator, skillContexts } from './skill-projection';
import { createCommittedEventProjection } from './committed-event-projection';
import { createQuestionProjector } from './question-projection';
import { conversationTurnTimeline } from './conversation-turn-timeline';
import { linkBackgroundJobTools, markRecoveredToolReads, settleUnsettledToolState } from './conversation-tool';
import { groupConversationArtifacts } from './conversation-artifact';
import { questionKey } from '@/types/agent-question';
import {
  agentEventTimestamp,
  agentToolEventKey,
} from '@/lib/ai/agent-session-event-window';
import type {
  AgentSessionAssistantContentBlock,
  AgentSessionEvent,
  AgentSessionRuntimeStatus,
  AgentSessionStopReason,
  AgentSessionTokenUsage,
  AgentSessionToolStatus,
} from '@/types/agent-session';
import type {
  AiApprovalMarkerNode,
  AiArtifactNode,
  AiAssistantMessageNode,
  AiContextInjectionNode,
  AiCompactionNode,
  AiConversationNode,
  AiDurableSessionStats,
  AiDurableTurnStats,
  AiErrorNode,
  AiQuestionNode,
  AiReasoningNode,
  AiRetryNode,
  AiSystemPromptNode,
  AiToolNode,
  AiTurnProcessChildNode,
  AiTurnProcessNode,
  AiTurnProcessStatus,
  AiTurnTailNode,
  AiUserMessageNode,
} from './conversation-node';

type RuntimeEventLike = Readonly<{
  type: string;
  sessionId: string;
  seq: number;
  timeUnixMs: number;
  turnId?: string;
  stepId?: string;
}>;

interface RequestFacts {
  readonly requestId: string;
  readonly providerId: string;
  readonly model: string;
  readonly turnId: string | null;
  readonly stepId: string | null;
  readonly startedAt: number;
  firstResponseAt?: number;
  completedAt?: number;
  usage?: AgentSessionTokenUsage;
  stopReason?: AgentSessionStopReason;
}

interface TurnState {
  readonly id: string;
  readonly sessionId: string;
  readonly firstSeq: number;
  readonly timestamp: string;
  readonly steps: Set<string>;
  readonly requestIds: string[];
  readonly children: Map<string, AiTurnProcessChildNode>;
  readonly assistants: Map<string, AiAssistantMessageNode>;
  lastSeq: number;
  startSeq?: number;
  startedAt?: number;
  activeDurationMs?: number;
  activeRunningSince?: number | null;
  endSeq?: number;
  endTimestamp?: string;
  endReason?: string;
  status?: Exclude<AiTurnProcessStatus, 'running' | 'partial'>;
}

const PROCESS_CHILD_ORDER = {
  contextInjection: 0,
  reasoning: 1,
  assistantMessage: 2,
  retry: 3,
  tool: 4,
  question: 5,
  approvalMarker: 6,
  error: 7,
  compaction: 8,
} satisfies Record<AiTurnProcessChildNode['kind'], number>;

function eventTurnId(event: RuntimeEventLike): string | null {
  return event.turnId ?? null;
}

function eventStepId(event: RuntimeEventLike): string | null {
  return event.stepId ?? null;
}

function terminalStatusFromReason(
  reason: string,
): Exclude<AiTurnProcessStatus, 'running' | 'partial'> {
  if (
    reason === 'incomplete'
    || reason.startsWith('stepBudgetReached:')
    || reason.startsWith('activeTimeBudgetReached:')
  ) return 'incomplete';
  if (/waiting/i.test(reason)) return 'waiting';
  if (/cancel|stop|interrupt/i.test(reason)) return 'cancelled';
  if (/fail|error|limit|max.?token|timeout|exceed|exhaust|reject|restart|no.?progress|unavailable|recovery.?required/i.test(reason)) return 'failed';
  return 'completed';
}

function errorState(
  status: AgentSessionRuntimeStatus | Exclude<AiTurnProcessStatus, 'running' | 'partial'>,
): AiErrorNode['state'] {
  if (status === 'failed') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  return 'unknown';
}

function toolState(status: AgentSessionToolStatus): AiToolNode['state'] {
  switch (status) {
    case 'pending': return 'preparing';
    case 'awaitingApproval': return 'approval';
    case 'running': return 'running';
    case 'completed': return 'succeeded';
    case 'rejected': return 'rejected';
    case 'uncertain': return 'uncertain';
    case 'failed':
    case 'timedOut':
    case 'cancelled':
      return 'failed';
  }
}

function approvalToolState(
  status: Extract<AgentSessionEvent, { type: 'tool/approval' }>['data']['status'],
): AiToolNode['state'] {
  switch (status) {
    case 'requested': return 'approval';
    case 'approved': return 'running';
    case 'rejected': return 'rejected';
    case 'expired':
    case 'cancelled':
      return 'failed';
  }
}

function toolSummary(argumentsValue: unknown): string {
  if (!argumentsValue || typeof argumentsValue !== 'object') return '';
  const record = argumentsValue as Record<string, unknown>;
  const summary = record.explanation ?? record.summary ?? record.intent;
  return typeof summary === 'string' ? summary : '';
}

function textContent(blocks: readonly AgentSessionAssistantContentBlock[]): string {
  return blocks.flatMap((block) => block.type === 'text' ? [block.text] : []).join('');
}

function reasoningContent(blocks: readonly AgentSessionAssistantContentBlock[]): string {
  return blocks.flatMap((block) => block.type === 'reasoning' ? [block.text] : []).join('');
}

function hasToolCall(blocks: readonly AgentSessionAssistantContentBlock[]): boolean {
  return blocks.some((block) => block.type === 'toolCall');
}

function usageField(
  requests: readonly RequestFacts[],
  field: keyof AgentSessionTokenUsage,
): number | null {
  if (requests.length === 0) return null;
  const reported = requests.map((request) => request.usage?.[field]);
  if (reported.some((value) => value === undefined)) return null;
  return reported.reduce<number>((sum, value) => sum + (value as number), 0);
}

function hasReportedUsage(usage: AgentSessionTokenUsage | undefined): boolean {
  return usage !== undefined && Object.values(usage).some((value) => value !== undefined);
}

function aggregateUsage(stats: AiDurableTurnStats): AgentSessionTokenUsage | null {
  const usage = {
    ...(stats.uncachedInputTokens === null ? {} : { uncachedInputTokens: stats.uncachedInputTokens }),
    ...(stats.cacheReadTokens === null ? {} : { cacheReadTokens: stats.cacheReadTokens }),
    ...(stats.cacheWriteTokens === null ? {} : { cacheWriteTokens: stats.cacheWriteTokens }),
    ...(stats.outputTokens === null ? {} : { outputTokens: stats.outputTokens }),
    ...(stats.reasoningTokens === null ? {} : { reasoningTokens: stats.reasoningTokens }),
    ...(stats.totalTokens === null ? {} : { totalTokens: stats.totalTokens }),
  };
  return Object.keys(usage).length === 0 ? null : usage;
}

function sumComplete(
  stats: readonly (AiDurableTurnStats | AiDurableSessionStats)[],
  field: 'uncachedInputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'
    | 'outputTokens' | 'reasoningTokens' | 'totalTokens',
): number | null {
  if (stats.length === 0 || stats.some((value) => value[field] === null)) return null;
  return stats.reduce((sum, value) => sum + (value[field] ?? 0), 0);
}

/** Aggregate the same durable facts used by each Turn tail into a session-wide reading. */
export function aggregateDurableSessionStats(
  turns: readonly (AiDurableTurnStats | AiDurableSessionStats)[],
  historyComplete = true,
): AiDurableSessionStats {
  const timeToFirstTokenCount = turns.reduce(
    (sum, value) => sum + value.timeToFirstTokenCount,
    0,
  );
  const timeToFirstTokenMs = timeToFirstTokenCount === 0
    ? null
    : turns.reduce((sum, value) => sum + (value.timeToFirstTokenMs ?? 0), 0);
  const decodePairs = turns.filter((value) => (
    value.decodeDurationMs !== null && value.decodeTokens !== null
  ));
  const decodeDurationMs = decodePairs.length === 0
    ? null
    : decodePairs.reduce((sum, value) => sum + (value.decodeDurationMs ?? 0), 0);
  const decodeTokens = decodePairs.length === 0
    ? null
    : decodePairs.reduce((sum, value) => sum + (value.decodeTokens ?? 0), 0);
  const requestCount = turns.reduce((sum, value) => sum + value.requestCount, 0);
  const toolCount = turns.reduce((sum, value) => sum + value.toolCount, 0);
  const modelDurationMs = requestCount === 0
    || turns.some((value) => value.requestCount > 0 && value.modelDurationMs === null)
    ? null
    : turns.reduce((sum, value) => sum + (value.modelDurationMs ?? 0), 0);
  const toolDurationMs = toolCount === 0
    || turns.some((value) => value.toolCount > 0 && value.toolDurationMs === null)
    ? null
    : turns.reduce((sum, value) => sum + (value.toolDurationMs ?? 0), 0);
  return {
    historyComplete,
    turnCount: turns.reduce((sum, value) => sum + value.turnCount, 0),
    stepCount: turns.reduce((sum, value) => sum + value.stepCount, 0),
    requestCount,
    toolCount,
    modelDurationMs,
    toolDurationMs,
    timeToFirstTokenMs,
    timeToFirstTokenCount,
    averageTimeToFirstTokenMs: timeToFirstTokenMs === null
      ? null
      : Math.round(timeToFirstTokenMs / timeToFirstTokenCount),
    decodeDurationMs,
    decodeTokens,
    uncachedInputTokens: sumComplete(turns, 'uncachedInputTokens'),
    cacheReadTokens: sumComplete(turns, 'cacheReadTokens'),
    cacheWriteTokens: sumComplete(turns, 'cacheWriteTokens'),
    outputTokens: sumComplete(turns, 'outputTokens'),
    reasoningTokens: sumComplete(turns, 'reasoningTokens'),
    totalTokens: sumComplete(turns, 'totalTokens'),
    tokensPerSecond: decodeTokens !== null && decodeDurationMs !== null && decodeDurationMs > 0
      ? decodeTokens / (decodeDurationMs / 1_000)
      : null,
    usageComplete: turns.length > 0 && turns.every((value) => value.usageComplete),
  };
}

function processChildSort(
  left: AiTurnProcessChildNode,
  right: AiTurnProcessChildNode,
): number {
  return left.firstSeq - right.firstSeq
    || PROCESS_CHILD_ORDER[left.kind] - PROCESS_CHILD_ORDER[right.kind]
    || left.key.localeCompare(right.key);
}

function topLevelSort(left: AiConversationNode, right: AiConversationNode): number {
  return left.firstSeq - right.firstSeq || left.key.localeCompare(right.key);
}

/**
 * Project one committed Event v5 window into chat-readable nodes only.
 * Live compaction progress joins the transcript; other lifecycle and request
 * diagnostics are projected independently by Activity.
 */
export function projectAgentChatNodes(
  events: readonly AgentSessionEvent[],
): readonly AiConversationNode[] {
  return createAgentChatProjector()(events);
}

export function createAgentChatProjector(): (events: readonly AgentSessionEvent[]) => readonly AiConversationNode[] {
  return createCommittedEventProjection(createChatProjection, { effectiveTimeline: true });
}

function createChatProjection() {
  const projectQuestions = createQuestionProjector();
  const skillObservations = createSkillObservationDeduplicator();
  const turns = new Map<string, TurnState>();
  const dirtyTurns = new Set<string>();
  const abandonedPreparations = new Set<string>();
  const turnSnapshots = new Map<string, {
    process: AiTurnProcessNode;
    rawChildren: readonly AiTurnProcessChildNode[];
    outputs: readonly AiAssistantMessageNode[];
    tail?: AiTurnTailNode;
    previousStats: AiDurableSessionStats | undefined;
  }>();
  const userMessages = new Map<string, AiUserMessageNode>();
  const inputKinds = new Map<string, 'initial' | 'steer'>();
  let activeTurnId: string | null = null;
  const systemPrompts = new Map<string, AiSystemPromptNode>();
  let latestPromptKey: string | undefined;
  let previousPromptContent: string | undefined;
  const artifacts = new Map<string, AiArtifactNode>();
  const requests = new Map<string, RequestFacts>();
  const failures = new Map<string, { failure: NonNullable<AiErrorNode['failure']>; retryAt?: number }>();
  const activeRequestByStep = new Map<string, string>();
  const requestsWithToolCalls = new Set<string>();
  const tools = new Map<string, AiToolNode>();
  const unscopedNodes = new Map<string, AiConversationNode>();
  const compactions = new Map<string, AiCompactionNode>();
  let latestTurnId: string | null = null;

  const ensureTurn = (event: RuntimeEventLike, explicitTurnId = event.turnId): TurnState | null => {
    const id = explicitTurnId ?? null;
    if (id === null) return null;
    dirtyTurns.add(id);
    latestTurnId = id;
    const existing = turns.get(id);
    if (existing) {
      existing.lastSeq = Math.max(existing.lastSeq, event.seq);
      if (event.stepId) existing.steps.add(event.stepId);
      return existing;
    }
    const turn: TurnState = {
      id,
      sessionId: event.sessionId,
      firstSeq: event.seq,
      lastSeq: event.seq,
      timestamp: agentEventTimestamp(event.timeUnixMs),
      steps: new Set(event.stepId ? [event.stepId] : []),
      requestIds: [],
      children: new Map(),
      assistants: new Map(),
    };
    turns.set(id, turn);
    return turn;
  };

  const putProcessChild = (
    turnId: string | null,
    node: AiTurnProcessChildNode,
  ): void => {
    if (turnId === null) {
      unscopedNodes.set(node.key, node);
      return;
    }
    const turn = turns.get(turnId);
    if (turn) {
      turn.children.set(node.key, node);
      turn.lastSeq = Math.max(turn.lastSeq, node.lastSeq);
      dirtyTurns.add(turnId);
    }
  };

  const putAssistant = (turnId: string | null, node: AiAssistantMessageNode): void => {
    if (turnId === null) {
      unscopedNodes.set(node.key, node);
      return;
    }
    turns.get(turnId)?.assistants.set(node.key, node);
  };

  const stopCompactions = (event: RuntimeEventLike): void => {
    for (const [id, node] of compactions) {
      if (node.state !== 'running' || (event.turnId && event.turnId !== node.turnId)) continue;
      const stopped = { ...node, lastSeq: event.seq, state: 'cancelled' as const, durationMs: null };
      compactions.set(id, stopped);
      putProcessChild(node.turnId, stopped);
    }
  };

  const updateRequestUsage = (
    requestId: string,
    usage: AgentSessionTokenUsage,
    stopReason?: AgentSessionStopReason,
    completedAt?: number,
  ): void => {
    const request = requests.get(requestId);
    if (!request) return;
    if (request.turnId) dirtyTurns.add(request.turnId);
    request.usage = usage;
    if (stopReason !== undefined) request.stopReason = stopReason;
    if (completedAt !== undefined) request.completedAt = completedAt;
  };

  const firstLineSummary = (text: string): string => {
    const trimmedStart = text.trimStart();
    if (!trimmedStart) return '';
    const nl = trimmedStart.indexOf('\n');
    return (nl === -1 ? trimmedStart : trimmedStart.slice(0, nl)).trimEnd();
  };
  const activeReasoningKeys = new Map<string, { readonly turnId: string | null; readonly stepId: string | null; readonly state: AiReasoningNode['state'] }>();
  const reasoningTiming = new Map<string, { accumulatedMs: number; segmentStartedAt: number | null }>();

  const settleReasoningDuration = (
    key: string,
    node: AiReasoningNode | undefined,
    endUnixMs: number,
    finalize: boolean,
  ): number | null => {
    const timing = reasoningTiming.get(key);
    if (!timing) {
      return node
        ? (node.durationMs ?? (node.startedAtUnixMs !== undefined ? Math.max(0, endUnixMs - node.startedAtUnixMs) : null))
        : null;
    }
    if (timing.segmentStartedAt !== null) {
      timing.accumulatedMs += Math.max(0, endUnixMs - timing.segmentStartedAt);
      timing.segmentStartedAt = null;
    }
    const durationMs = timing.accumulatedMs;
    if (finalize) reasoningTiming.delete(key);
    return durationMs;
  };

  const upsertReasoning = (
    event: RuntimeEventLike,
    content: string,
    state: AiReasoningNode['state'],
    replace: boolean,
  ): void => {
    if (!content) return;
    const turn = ensureTurn(event);
    const turnId = eventTurnId(event);
    const identity = event.stepId ?? 'unscoped-step';
    const key = `reasoning:${turnId ?? 'unscoped'}:${identity}`;
    const previous = turn?.children.get(key) ?? unscopedNodes.get(key);
    const previousReasoning = previous?.kind === 'reasoning' ? previous : undefined;
    const nextContent = replace ? content : `${previousReasoning?.content ?? ''}${content}`;
    let startedAtUnixMs = previousReasoning?.startedAtUnixMs ?? event.timeUnixMs;
    let durationMs: number | null;
    if (state === 'streaming') {
      const timing = reasoningTiming.get(key);
      if (!timing) {
        reasoningTiming.set(key, { accumulatedMs: 0, segmentStartedAt: event.timeUnixMs });
      } else if (timing.segmentStartedAt === null) {
        timing.segmentStartedAt = event.timeUnixMs;
        startedAtUnixMs = event.timeUnixMs - timing.accumulatedMs;
      }
      durationMs = null;
    } else {
      durationMs = settleReasoningDuration(key, previousReasoning, event.timeUnixMs, state !== 'settled');
    }
    const summary = !replace && previousReasoning && previousReasoning.summary.length > 0 && previousReasoning.content.includes('\n')
      ? previousReasoning.summary
      : firstLineSummary(nextContent);
    const node: AiReasoningNode = {
      kind: 'reasoning',
      key,
      sourceKind: 'agent',
      sessionId: event.sessionId,
      turnId,
      stepId: eventStepId(event),
      firstSeq: previousReasoning?.firstSeq ?? event.seq,
      lastSeq: event.seq,
      timestamp: previousReasoning?.timestamp ?? agentEventTimestamp(event.timeUnixMs),
      requestId: event.stepId ? activeRequestByStep.get(event.stepId) ?? null : null,
      summary,
      content: nextContent,
      state,
      startedAtUnixMs,
      durationMs,
    };
    if (state === 'streaming' || state === 'settled') {
      activeReasoningKeys.set(key, { turnId, stepId: node.stepId, state });
    } else {
      activeReasoningKeys.delete(key);
    }
    putProcessChild(turnId, node);
  };

  const upsertAssistantText = (
    event: RuntimeEventLike,
    requestId: string | null,
    text: string,
    state: AiAssistantMessageNode['state'],
    blocks?: readonly AgentSessionAssistantContentBlock[],
    messageId?: string,
    partialReason?: AiAssistantMessageNode['partialReason'],
  ): void => {
    const turn = ensureTurn(event);
    const turnId = eventTurnId(event);
    const identity = event.stepId ?? requestId ?? messageId ?? 'unscoped-step';
    let key = `assistant:${turnId ?? 'unscoped'}:${identity}`;
    let previous = turn?.assistants.get(key) ?? unscopedNodes.get(key);
    let previousAssistant = previous?.kind === 'assistantMessage' ? previous : undefined;
    if (requestId && previousAssistant?.requestId && previousAssistant.requestId !== requestId) {
      key = `${key}:request:${requestId}`;
      previous = turn?.assistants.get(key) ?? unscopedNodes.get(key);
      previousAssistant = previous?.kind === 'assistantMessage' ? previous : undefined;
    }
    if (blocks !== undefined
      && previousAssistant !== undefined
      && previousAssistant.state !== 'streaming'
      && previousAssistant.partialReason === undefined
      && messageId !== undefined
      && previousAssistant.messageId !== messageId) {
      key = `assistant:${turnId ?? 'unscoped'}:${messageId}`;
      previous = turn?.assistants.get(key) ?? unscopedNodes.get(key);
      previousAssistant = previous?.kind === 'assistantMessage' ? previous : undefined;
    }
    const content = blocks === undefined
      ? `${previousAssistant ? textContent(previousAssistant.blocks) : ''}${text}`
      : text;
    const node: AiAssistantMessageNode = {
      kind: 'assistantMessage',
      key,
      sourceKind: 'agent',
      sessionId: event.sessionId,
      turnId,
      stepId: eventStepId(event),
      firstSeq: previousAssistant?.firstSeq ?? event.seq,
      lastSeq: event.seq,
      timestamp: previousAssistant?.timestamp ?? agentEventTimestamp(event.timeUnixMs),
      messageId: messageId ?? previousAssistant?.messageId ?? identity,
      requestId: requestId ?? previousAssistant?.requestId ?? null,
      blocks: blocks ?? [{ type: 'text', text: content }],
      state,
      ...(partialReason && { partialReason }),
    };
    putAssistant(turnId, node);
  };

  const canAttachSessionCancellation = (event: RuntimeEventLike): boolean => {
    const resolvedTurnId = event.turnId ?? latestTurnId;
    if (resolvedTurnId === null) return false;
    const turn = turns.get(resolvedTurnId);
    if (!turn) return false;
    if (turn.endSeq !== undefined && turn.status !== 'cancelled') return false;
    if (turn.startSeq === undefined) {
      // Standalone compaction (e.g. manual compact) has no admitted turn;
      // its compaction/end already records cancellation.
      return turn.assistants.size > 0
        || turn.requestIds.length > 0
        || [...turn.children.values()].some((child) => child.kind !== 'compaction');
    }
    return true;
  };

  const upsertTurnError = (
    event: RuntimeEventLike,
    status: AgentSessionRuntimeStatus | Exclude<AiTurnProcessStatus, 'running' | 'partial'>,
    message: string,
    scope: AiErrorNode['scope'],
  ): void => {
    const resolvedTurnId = event.turnId ?? latestTurnId;
    if (resolvedTurnId === null) return;
    const turn = ensureTurn(event, resolvedTurnId);
    if (!turn) return;
    const key = `error:turn:${resolvedTurnId}`;
    const previous = turn.children.get(key);
    const previousError = previous?.kind === 'error' ? previous : undefined;
    putProcessChild(resolvedTurnId, {
      kind: 'error',
      key,
      sourceKind: 'agent',
      sessionId: event.sessionId,
      turnId: resolvedTurnId,
      stepId: eventStepId(event),
      firstSeq: previousError?.firstSeq ?? event.seq,
      lastSeq: event.seq,
      timestamp: previousError?.timestamp ?? agentEventTimestamp(event.timeUnixMs),
      scope,
      message,
      code: null,
      state: errorState(status),
      ...failures.get(resolvedTurnId),
    });
  };

  const updateTool = (
    event: RuntimeEventLike,
    callId: string,
    update: (node: AiToolNode) => AiToolNode,
  ): void => {
    const identity = agentToolEventKey(event, callId);
    const previous = tools.get(identity);
    if (!previous) return;
    const next = { ...update(previous), lastSeq: event.seq };
    tools.set(identity, next);
    putProcessChild(previous.turnId, next);
  };

  const settleStreamingOutput = (
    event: RuntimeEventLike,
    status: Exclude<AiTurnProcessStatus, 'running' | 'partial'>,
    scope: 'step' | 'turn' | 'session',
  ): void => {
    const currentTurn = event.turnId ? turns.get(event.turnId) : undefined;
    const scopedTurns = scope === 'session' ? turns.values() : currentTurn ? [currentTurn] : [];
    const nodeMaps: Map<string, AiConversationNode>[] = [unscopedNodes];
    for (const turn of scopedTurns) {
      nodeMaps.push(turn.children, turn.assistants);
      if (scope === 'session' && turn.endSeq === undefined) {
        turn.status = status;
        turn.lastSeq = event.seq;
        dirtyTurns.add(turn.id);
      }
    }
    const settleTools = scope !== 'step' || status !== 'waiting';
    for (const nodes of nodeMaps) {
      for (const [key, node] of nodes) {
        if ((scope !== 'session' && node.turnId !== eventTurnId(event))
          || (scope === 'step' && node.stepId !== eventStepId(event))) continue;
        if (node.kind === 'tool') {
          if (!settleTools) continue;
          const settledState = settleUnsettledToolState(node);
          if (settledState === node.state) continue;
          const settled: AiToolNode = {
            ...node,
            lastSeq: event.seq,
            state: settledState,
          };
          nodes.set(key, settled);
          if (key.startsWith('tool:')) tools.set(key.slice(5), settled);
          if (node.turnId) {
            const turn = turns.get(node.turnId);
            if (turn) {
              turn.lastSeq = Math.max(turn.lastSeq, event.seq);
              dirtyTurns.add(turn.id);
            }
          }
          continue;
        }
        if ((node.kind !== 'reasoning' && node.kind !== 'assistantMessage')
          || (node.kind === 'reasoning'
            ? node.state !== 'streaming' && node.state !== 'settled'
            : node.state !== 'streaming')) continue;
        // Runtime failures can end a scope without committing an assistant/message.
        // Keep the partial content, but never leave it streaming or imply it completed.
        nodes.set(key, node.kind === 'reasoning'
          ? {
            ...node,
            lastSeq: event.seq,
            state: 'interrupted',
            durationMs: settleReasoningDuration(key, node, event.timeUnixMs, true),
          }
          : {
            ...node,
            lastSeq: event.seq,
            state: status === 'failed' || status === 'cancelled' ? status : 'interrupted',
            partialReason: 'interrupted',
          });
        if (node.kind === 'reasoning') activeReasoningKeys.delete(key);
        if (node.turnId) {
          const turn = turns.get(node.turnId);
          if (turn) {
            turn.lastSeq = Math.max(turn.lastSeq, event.seq);
            dirtyTurns.add(turn.id);
          }
        }
      }
    }
  };

  const settleStreamingReasoning = (
    event: RuntimeEventLike,
    state: Exclude<AiReasoningNode['state'], 'streaming'>,
  ): void => {
    if (activeReasoningKeys.size === 0) return;
    const turnId = eventTurnId(event);
    const stepId = eventStepId(event);
    const turn = turnId ? turns.get(turnId) : undefined;
    for (const [key, tracked] of activeReasoningKeys) {
      if (tracked.turnId !== turnId || tracked.stepId !== stepId) continue;
      const canTransition = state === 'settled'
        ? tracked.state === 'streaming'
        : tracked.state === 'streaming' || tracked.state === 'settled';
      if (!canTransition) continue;
      const nodes = tracked.turnId ? turn?.children : unscopedNodes;
      const node = nodes?.get(key);
      if (!nodes || node?.kind !== 'reasoning') {
        activeReasoningKeys.delete(key);
        reasoningTiming.delete(key);
        continue;
      }
      nodes.set(key, {
        ...node,
        lastSeq: event.seq,
        state,
        durationMs: settleReasoningDuration(key, node, event.timeUnixMs, state !== 'settled'),
      });
      if (tracked.turnId) dirtyTurns.add(tracked.turnId);
      if (state === 'settled') {
        activeReasoningKeys.set(key, { turnId: tracked.turnId, stepId: tracked.stepId, state });
      } else {
        activeReasoningKeys.delete(key);
      }
    }
  };

  const apply = (event: AgentSessionEvent): void => {
    if (event.turnId) {
      const turn = ensureTurn(event);
      if (turn?.endSeq === undefined) activeTurnId = event.turnId;
    }
    // Usage can arrive after turn/end, without a turnId on the envelope.
    if (event.data && 'requestId' in event.data && typeof event.data.requestId === 'string') {
      const requestTurn = requests.get(event.data.requestId)?.turnId;
      const turn = requestTurn ? turns.get(requestTurn) : undefined;
      if (turn) {
        turn.lastSeq = Math.max(turn.lastSeq, event.seq);
        dirtyTurns.add(turn.id);
      }
    }
    switch (event.type) {
      case 'session/created':
      case 'agent/inbox/item_resumed':
      case 'agent/created':
      case 'agent/inbox/reordered':
      case 'session/model_selected':
      case 'session/permission_changed':
      case 'session/execution_surface_changed':
      case 'session/project_root_bound':
      case 'session/renamed':
      case 'session/rewound':
      case 'request/context':
      case 'compaction/summary':
      case 'subagent/descriptor':
      case 'subagent/message':
      case 'subagent/settled':
      case 'subagent/detached':
      case 'task/linked':
      case 'task/plan':
      case 'task/evidence':
        break;
      case 'task/state':
        if (event.data.phase === 'reconciliation' || event.data.recovery?.status === 'required') {
          for (const [identity, tool] of tools) {
            if (tool.state !== 'running' || tool.idempotency === null) continue;
            const settled: AiToolNode = { ...tool, lastSeq: event.seq, state: 'uncertain' };
            tools.set(identity, settled);
            putProcessChild(tool.turnId, settled);
          }
        }
        break;
      case 'session/terminal_reconnected':
        skillObservations.reset();
        break;
      case 'compaction/start': {
        const id = event.data.compactionId;
        ensureTurn({ ...event, stepId: undefined });
        const node: AiCompactionNode = {
          kind: 'compaction', key: `compaction:${id}`, compactionId: id,
          sourceKind: 'agent', sessionId: event.sessionId, turnId: eventTurnId(event),
          stepId: eventStepId(event), firstSeq: event.seq, lastSeq: event.seq,
          timestamp: agentEventTimestamp(event.timeUnixMs), startedAtUnixMs: event.timeUnixMs,
          durationMs: null, state: 'running',
        };
        compactions.set(id, node);
        putProcessChild(node.turnId, node);
        break;
      }
      case 'compaction/end': {
        const id = event.data.compactionId;
        ensureTurn({ ...event, stepId: undefined });
        const previous = compactions.get(id);
        const post = event.data.status === 'completed' ? event.data.postCompactionContext : undefined;
        const hasTokenRange = post !== undefined
          && post.beforeInputTokens !== undefined
          && Number.isFinite(post.beforeInputTokens) && post.beforeInputTokens >= 0
          && Number.isFinite(post.inputTokens) && post.inputTokens >= 0;
        const node: AiCompactionNode = {
          kind: 'compaction', key: `compaction:${id}`, compactionId: id,
          sourceKind: 'agent', sessionId: event.sessionId, turnId: eventTurnId(event),
          stepId: eventStepId(event), firstSeq: previous?.firstSeq ?? event.seq, lastSeq: event.seq,
          timestamp: previous?.timestamp ?? agentEventTimestamp(event.timeUnixMs),
          startedAtUnixMs: previous?.startedAtUnixMs ?? null,
          durationMs: event.data.durationMs ?? null, state: event.data.status,
          ...(hasTokenRange ? {
            beforeInputTokens: post.beforeInputTokens,
            afterInputTokens: post.inputTokens,
          } : {}),
        };
        compactions.set(id, node);
        putProcessChild(node.turnId, node);
        break;
      }
      case 'agent/status': {
        const activeTurn = activeTurnId ? turns.get(activeTurnId) : undefined;
        if (activeTurn && activeTurn.endSeq === undefined) {
          if (event.data.status === 'waiting' && typeof activeTurn.activeRunningSince === 'number') {
            activeTurn.activeDurationMs = (activeTurn.activeDurationMs ?? 0)
              + Math.max(0, event.timeUnixMs - activeTurn.activeRunningSince);
            activeTurn.activeRunningSince = null;
          } else if (event.data.status === 'running' && activeTurn.activeRunningSince === null) {
            activeTurn.activeRunningSince = event.timeUnixMs;
          }
        }
        if (event.data.status !== 'running' && event.data.status !== 'waiting') stopCompactions(event);
        if (event.data.status === 'idle' && event.data.reason === 'stoppedByUser') {
          if (canAttachSessionCancellation(event)) {
            upsertTurnError(event, 'cancelled', event.data.reason, 'session');
          }
          settleStreamingOutput(event, 'cancelled', 'session');
        }
        if (event.data.status === 'completed' || event.data.status === 'failed'
          || event.data.status === 'cancelled') {
          settleStreamingOutput(event, event.data.status, 'session');
        }
        if (event.data.status === 'failed'
          || (event.data.status === 'cancelled' && canAttachSessionCancellation(event))) {
          upsertTurnError(event, event.data.status, event.data.reason ?? event.data.status, 'session');
        }
        break;
      }
      case 'session/ended':
        stopCompactions(event);
        settleStreamingOutput(event, event.data.status, 'session');
        if (event.data.status !== 'completed'
          && (event.data.status !== 'cancelled' || canAttachSessionCancellation(event))) {
          upsertTurnError(event, event.data.status, event.data.reason ?? event.data.status, 'session');
        }
        break;
      case 'agent/inbox/spliced':
        for (const message of event.data.messages) {
          if (message.source.kind !== 'user') continue;
          if (event.data.lane === 'nextStep' && !inputKinds.has(message.messageId)) {
            inputKinds.set(message.messageId, 'steer');
          }
          if (event.data.operation === 'discarded') {
            userMessages.delete(message.messageId);
            continue;
          }
          // Busy input stays exclusively in the queue until user/message records
          // its consumption. Immediate idle submissions retain their startup row.
          if (event.data.operation !== 'enqueued' || event.data.lane !== 'nextTurn'
            || activeTurnId !== null) continue;
          const key = `user:${message.messageId}`;
          const previous = userMessages.get(message.messageId);
          userMessages.set(message.messageId, {
            kind: 'userMessage',
            key,
            sourceKind: 'agent',
            sessionId: event.sessionId,
            turnId: previous?.turnId ?? null,
            stepId: previous?.stepId ?? null,
            firstSeq: previous?.firstSeq ?? event.seq,
            lastSeq: event.seq,
            timestamp: previous?.timestamp ?? agentEventTimestamp(event.timeUnixMs),
            messageId: message.messageId,
            ...(message.clientSubmissionId ? { clientSubmissionId: message.clientSubmissionId } : {}),
            content: message.content,
            images: message.images,
            delivery: 'pending',
          });
        }
        break;
      case 'session/resumed':
      case 'subagent/recovery_started':
        stopCompactions(event);
        settleStreamingOutput(event, 'incomplete', 'session');
        activeTurnId = null;
        break;
      case 'agent/inbox/paused':
        for (const id of event.data.itemIds) {
          if (userMessages.get(id)?.delivery === 'pending') userMessages.delete(id);
        }
        break;
      case 'agent/inbox/item_steered':
        inputKinds.set(event.data.itemId, 'steer');
        if (userMessages.get(event.data.itemId)?.delivery === 'pending') {
          userMessages.delete(event.data.itemId);
        }
        break;
      case 'step/input_claim':
        for (const message of [...event.data.turnMessages, ...event.data.stepMessages]) {
          inputKinds.set(message.messageId, event.data.startTurn ? 'initial' : 'steer');
        }
        break;
      case 'agent/inbox/item_updated': {
        const previous = userMessages.get(event.data.itemId);
        if (previous) {
          userMessages.set(event.data.itemId, {
            ...previous,
            lastSeq: event.seq,
            content: event.data.content,
            images: event.data.images ?? previous.images,
          });
        }
        break;
      }
      case 'agent/inbox/item_removed':
        userMessages.delete(event.data.itemId);
        break;
      case 'turn/start': {
        activeTurnId = eventTurnId(event);
        const turn = ensureTurn(event);
        if (turn) {
          turn.startSeq = event.seq;
          turn.startedAt = event.timeUnixMs;
          turn.activeDurationMs = 0;
          turn.activeRunningSince = event.timeUnixMs;
        }
        break;
      }
      case 'turn/end': {
        stopCompactions(event);
        if (event.turnId === activeTurnId) activeTurnId = null;
        const turn = ensureTurn(event);
        if (!turn) break;
        if (typeof turn.activeRunningSince === 'number') {
          turn.activeDurationMs = (turn.activeDurationMs ?? 0)
            + Math.max(0, event.timeUnixMs - turn.activeRunningSince);
          turn.activeRunningSince = null;
        }
        turn.endSeq = event.seq;
        turn.endTimestamp = agentEventTimestamp(event.timeUnixMs);
        turn.endReason = event.data.reason;
        turn.status = terminalStatusFromReason(event.data.reason);
        settleStreamingOutput(event, turn.status, 'turn');
        if (turn.status === 'failed' || turn.status === 'cancelled') {
          upsertTurnError(event, turn.status, event.data.reason, 'turn');
        }
        break;
      }
      case 'step/start': {
        const turn = ensureTurn(event);
        if (event.stepId) turn?.steps.add(event.stepId);
        break;
      }
      case 'step/end': {
        if (event.data.reason === 'outputLimitContinuation') {
          const turn = ensureTurn(event);
          settleStreamingOutput(event, 'incomplete', 'step');
          const requestId = event.stepId ? activeRequestByStep.get(event.stepId) : undefined;
          const key = `output-limit-continuation:${event.turnId}:${event.stepId ?? event.seq}`;
          const previous = turn?.children.get(key);
          const attempt = previous?.kind === 'retry' ? previous.attempt
            : 1 + [...(turn?.children.values() ?? [])].filter((node) => (
              node.kind === 'retry' && node.reason === 'outputLimitContinuation'
            )).length;
          putProcessChild(eventTurnId(event), {
            kind: 'retry', key, sourceKind: 'agent', sessionId: event.sessionId,
            turnId: eventTurnId(event), stepId: eventStepId(event),
            firstSeq: previous?.firstSeq ?? event.seq, lastSeq: event.seq,
            timestamp: agentEventTimestamp(event.timeUnixMs),
            requestId: requestId ?? key, previousRequestId: requestId ?? null,
            attempt, reason: 'outputLimitContinuation',
          });
          break;
        }
        const status = terminalStatusFromReason(event.data.reason);
        settleStreamingOutput(event, status, 'step');
        if (status === 'failed' || status === 'cancelled') {
          upsertTurnError(event, status, event.data.reason, 'step');
        }
        break;
      }
      case 'skill/catalog_published':
      case 'skill/catalog_observed':
      case 'skill/step_prepared': {
        if (event.type === 'skill/catalog_observed' && !skillObservations.accept(event.data.observation)) break;
        for (const context of skillContexts(event)) putProcessChild(eventTurnId(event), {
          kind: 'contextInjection', key: context.id, sourceKind: 'agent', sessionId: event.sessionId,
          turnId: eventTurnId(event), stepId: eventStepId(event), firstSeq: event.seq, lastSeq: event.seq,
          timestamp: agentEventTimestamp(event.timeUnixMs), messageId: context.id, content: context.content, provenance: context.source,
          ...(context.loaded ? { loadedSkill: context.loaded } : {}),
        });
        break;
      }
      case 'user/message': {
        const message = event.data.message;
        if (message.source.kind === 'user') {
          const previous = userMessages.get(message.messageId);
          userMessages.set(message.messageId, {
            kind: 'userMessage',
            key: `user:${message.messageId}`,
            sourceKind: 'agent',
            sessionId: event.sessionId,
            turnId: eventTurnId(event),
            stepId: eventStepId(event),
            firstSeq: previous?.firstSeq ?? event.seq,
            lastSeq: event.seq,
            timestamp: previous?.timestamp ?? agentEventTimestamp(event.timeUnixMs),
            messageId: message.messageId,
            ...(message.clientSubmissionId ? { clientSubmissionId: message.clientSubmissionId } : {}),
            content: message.content,
            images: message.images,
            delivery: 'committed',
            ...(inputKinds.get(message.messageId) === 'steer' ? { inputKind: 'steer' as const } : {}),
          });
        } else {
          const node: AiContextInjectionNode = {
            kind: 'contextInjection',
            key: `context:${message.messageId}`,
            sourceKind: 'agent',
            sessionId: event.sessionId,
            turnId: eventTurnId(event),
            stepId: eventStepId(event),
            firstSeq: event.seq,
            lastSeq: event.seq,
            timestamp: agentEventTimestamp(event.timeUnixMs),
            messageId: message.messageId,
            content: message.content,
            provenance: message.source,
          };
          putProcessChild(eventTurnId(event), node);
        }
        break;
      }
      case 'request/header':
      case 'request/start': {
        if (event.turnId) failures.delete(event.turnId);
        const turn = ensureTurn(event);
        {
          const facts: RequestFacts = {
            requestId: event.data.requestId,
            providerId: event.data.providerId,
            model: event.data.model,
            turnId: eventTurnId(event),
            stepId: eventStepId(event),
            startedAt: event.timeUnixMs,
          };
          requests.set(event.data.requestId, facts);
          if (event.stepId) activeRequestByStep.set(event.stepId, event.data.requestId);
          if (turn && !turn.requestIds.includes(event.data.requestId)) turn.requestIds.push(event.data.requestId);
        }

        const existing = latestPromptKey ? systemPrompts.get(latestPromptKey) : undefined;
        const requestIds = existing?.requestIds.includes(event.data.requestId)
          ? existing.requestIds
          : [...(existing?.requestIds ?? []), event.data.requestId];
        if (event.type === 'request/start') {
          if (existing) systemPrompts.set(existing.key, {
            ...existing, lastSeq: event.seq, requestId: event.data.requestId, requestIds,
          });
          break;
        }

        // Snapshot state spans Turns. Resume and replacement-series boundaries
        // intentionally re-state the prompt; config/tool-only changes do not.
        const boundary = event.data.snapshotReason === 'resume'
          || event.data.snapshotReason === 'series';
        const showsPrompt = previousPromptContent === undefined || boundary
          || previousPromptContent !== event.data.systemPrompt;
        previousPromptContent = event.data.systemPrompt;
        if (!event.data.systemPrompt) {
          latestPromptKey = undefined;
          break;
        }
        if (!showsPrompt && existing) {
          systemPrompts.set(existing.key, {
            ...existing, lastSeq: event.seq, requestId: event.data.requestId, requestIds,
            providerId: event.data.providerId,
            model: event.data.model,
            reasoningEffort: event.data.reasoningEffort ?? null,
            seriesId: event.data.series.seriesId,
            toolSchemas: event.data.toolSchemas,
          });
          break;
        }
        const key = `system-prompt:${event.data.requestId}`;
        latestPromptKey = key;
        systemPrompts.set(key, {
          kind: 'systemPrompt',
          key,
          sourceKind: 'agent',
          sessionId: event.sessionId,
          turnId: eventTurnId(event),
          stepId: eventStepId(event),
          firstSeq: event.seq,
          lastSeq: event.seq,
          timestamp: agentEventTimestamp(event.timeUnixMs),
          requestId: event.data.requestId,
          requestIds: [event.data.requestId],
          providerId: event.data.providerId,
          model: event.data.model,
          reasoningEffort: event.data.reasoningEffort ?? null,
          seriesId: event.data.series.seriesId,
          content: event.data.systemPrompt,
          toolSchemas: event.data.toolSchemas,
        });
        break;
      }
      case 'request/retry': {
        const previous = event.data.previousRequestId
          ? requests.get(event.data.previousRequestId)
          : undefined;
        if (previous && previous.completedAt === undefined) {
          previous.completedAt = event.timeUnixMs;
          const turn = previous.turnId ? turns.get(previous.turnId) : undefined;
          if (turn) {
            turn.lastSeq = Math.max(turn.lastSeq, event.seq);
            dirtyTurns.add(turn.id);
          }
        }
        const node: AiRetryNode = {
          kind: 'retry',
          key: `retry:${event.data.requestId}:${event.data.attempt}`,
          sourceKind: 'agent',
          sessionId: event.sessionId,
          turnId: eventTurnId(event),
          stepId: eventStepId(event),
          firstSeq: event.seq,
          lastSeq: event.seq,
          timestamp: agentEventTimestamp(event.timeUnixMs),
          requestId: event.data.requestId,
          previousRequestId: event.data.previousRequestId ?? null,
          attempt: event.data.attempt,
          reason: event.data.reason,
        };
        putProcessChild(eventTurnId(event), node);
        break;
      }
      case 'request/failure': {
        if (event.turnId) failures.set(event.turnId, {
          failure: event.data.failure,
          retryAt: event.data.failure.retryAfterMs === undefined ? undefined : event.timeUnixMs + event.data.failure.retryAfterMs,
        });
        const request = requests.get(event.data.requestId);
        if (request) {
          request.completedAt = event.timeUnixMs;
          request.stopReason = 'error';
        }
        // Keep the text from this attempt readable while the replacement gets
        // its own message. Reasoning from failed attempts remains in Activity.
        const turn = event.turnId ? turns.get(event.turnId) : undefined;
        for (const nodes of [turn?.assistants, turn?.children, unscopedNodes]) {
          if (!nodes) continue;
          for (const [key, node] of nodes) {
            if ((node.kind !== 'assistantMessage' && node.kind !== 'reasoning')
              || node.requestId !== event.data.requestId) continue;
            if (node.kind === 'assistantMessage' && node.state === 'streaming') {
              if (event.data.failure.code === 'MALFORMED_TOOL_MARKUP') {
                nodes.delete(key);
                if (turn) dirtyTurns.add(turn.id);
              } else {
                nodes.set(key, { ...node, lastSeq: event.seq,
                  state: event.data.failure.code === 'OUTPUT_LIMIT' ? 'interrupted' : 'failed',
                  partialReason: event.data.failure.code === 'OUTPUT_LIMIT' ? 'outputLimit' : 'requestFailed' });
              }
            } else if (node.kind === 'reasoning' && (node.state === 'streaming' || node.state === 'settled')) {
              nodes.delete(key);
              activeReasoningKeys.delete(key);
              reasoningTiming.delete(key);
            }
          }
        }
        break;
      }
      case 'assistant/chunk': {
        const request = requests.get(event.data.requestId);
        if (event.stepId) activeRequestByStep.set(event.stepId, event.data.requestId);
        if (event.data.toolCallDelta) requestsWithToolCalls.add(event.data.requestId);
        if (request && request.firstResponseAt === undefined
          && (event.data.reasoningDelta || event.data.textDelta || event.data.toolCallDelta)) {
          request.firstResponseAt = event.timeUnixMs;
        }
        if (event.data.usage) updateRequestUsage(event.data.requestId, event.data.usage);
        if (event.data.reasoningDelta) {
          upsertReasoning(event, event.data.reasoningDelta, 'streaming', false);
        }
        if (event.data.textDelta) {
          // Once answer text starts streaming, the provider has moved from its
          // reasoning phase to its response phase. Settle the visible reasoning
          // immediately instead of leaving "Thinking…" active beside the answer.
          // A later reasoning delta can still reopen the same node as streaming.
          if (event.data.textDelta.trim()) settleStreamingReasoning(event, 'settled');
          upsertAssistantText(event, event.data.requestId, event.data.textDelta, 'streaming');
        }
        if (event.data.toolCallDelta) {
          settleStreamingReasoning(event, 'settled');
        }
        break;
      }
      case 'assistant/message': {
        if (event.turnId && !event.data.interrupted) failures.delete(event.turnId);
        const requestId = event.stepId ? activeRequestByStep.get(event.stepId) ?? null : null;
        const reasoning = reasoningContent(event.data.content);
        if (reasoning) {
          upsertReasoning(
            event,
            reasoning,
            event.data.interrupted ? 'interrupted' : 'completed',
            true,
          );
        } else {
          // A committed assistant message closes any reasoning stream from the
          // same step even when the provider omits reasoning from final content.
          settleStreamingReasoning(
            event,
            event.data.interrupted ? 'interrupted' : 'completed',
          );
        }
        upsertAssistantText(
          event,
          requestId,
          textContent(event.data.content),
          event.data.interrupted ? 'interrupted' : 'completed',
          event.data.content,
          event.data.messageId,
          event.data.interrupted
            ? (event.data.stopReason === 'length' ? 'outputLimit' : 'interrupted')
            : undefined,
        );
        if (requestId) {
          updateRequestUsage(
            requestId,
            event.data.usage,
            event.data.stopReason,
            event.timeUnixMs,
          );
        }
        break;
      }
      case 'request/usage':
        updateRequestUsage(
          event.data.requestId,
          event.data.usage,
          event.data.finishReason,
          requests.get(event.data.requestId)?.completedAt ?? event.timeUnixMs,
        );
        break;
      case 'tool/call': {
        const call = event.data.call;
        const identity = agentToolEventKey(event, call.callId);
        const node: AiToolNode = {
          kind: 'tool',
          key: `tool:${identity}`,
          sourceKind: 'agent',
          sessionId: event.sessionId,
          turnId: eventTurnId(event),
          stepId: eventStepId(event),
          firstSeq: event.seq,
          lastSeq: event.seq,
          timestamp: agentEventTimestamp(event.timeUnixMs),
          callId: call.callId,
          name: call.name,
          nativeName: call.nativeName ?? null,
          title: call.title ?? null,
          summary: toolSummary(call.arguments),
          state: 'preparing',
          effect: call.effect ?? 'unknown',
          durationMs: null,
          detailRef: {
            kind: 'agentTool', sessionId: event.sessionId, callId: call.callId,
            turnId: eventTurnId(event), stepId: eventStepId(event),
          },
          evidenceRefs: [],
          input: call.arguments,
          output: null,
          error: null,
          target: call.target ?? null,
          idempotency: null,
          approval: null,
        };
        tools.set(identity, node);
        putProcessChild(eventTurnId(event), node);
        break;
      }
      case 'tool/approval': {
        const hasServerApprovalId = Boolean(event.data.approvalId);
        const approvalId = event.data.approvalId ?? `${event.data.requestId}:${event.data.callId}`;
        const turnId = eventTurnId(event);
        const turn = turnId ? turns.get(turnId) : undefined;
        const key = `approval:${approvalId}`;
        const previous = turn?.children.get(key) ?? unscopedNodes.get(key);
        const previousApproval = previous?.kind === 'approvalMarker' ? previous : undefined;
        const reason = event.data.reason ?? previousApproval?.reason ?? null;
        const automatic = event.data.status === 'approved' && (
          isAutomaticApprovalReason(reason)
          || (!hasServerApprovalId && previousApproval?.automatic !== false)
        );
        const node: AiApprovalMarkerNode = {
          kind: 'approvalMarker',
          key,
          sourceKind: 'agent',
          sessionId: event.sessionId,
          turnId,
          stepId: eventStepId(event),
          firstSeq: previousApproval?.firstSeq ?? event.seq,
          lastSeq: event.seq,
          timestamp: previousApproval?.timestamp ?? agentEventTimestamp(event.timeUnixMs),
          approvalId,
          requestId: event.data.requestId,
          callId: event.data.callId,
          status: event.data.status,
          risk: event.data.risk ?? previousApproval?.risk ?? 'unknown',
          prompt: event.data.prompt ?? previousApproval?.prompt ?? null,
          reason,
          expiresAtUnixMs: event.data.expiresAtUnixMs ?? previousApproval?.expiresAtUnixMs ?? null,
          automatic,
        };
        putProcessChild(turnId, node);
        updateTool(event, event.data.callId, (tool) => ({
          ...tool,
          state: approvalToolState(event.data.status),
          effect: event.data.risk ?? tool.effect,
          approval: {
            approvalId,
            requestId: event.data.requestId,
            status: event.data.status,
            risk: event.data.risk ?? tool.approval?.risk ?? tool.effect,
            prompt: event.data.prompt ?? tool.approval?.prompt ?? null,
            reason: event.data.reason ?? tool.approval?.reason ?? null,
            expiresAtUnixMs: event.data.expiresAtUnixMs ?? tool.approval?.expiresAtUnixMs ?? null,
          },
        }));
        break;
      }
      case 'tool/execution':
        updateTool(event, event.data.callId, (tool) => ({
          ...tool,
          state: 'running',
          idempotency: event.data.idempotency,
        }));
        break;
      case 'tool/result': {
        for (const context of skillContexts(event)) putProcessChild(eventTurnId(event), {
          kind: 'contextInjection', key: context.id, sourceKind: 'agent', sessionId: event.sessionId,
          turnId: eventTurnId(event), stepId: eventStepId(event), firstSeq: event.seq, lastSeq: event.seq,
          timestamp: agentEventTimestamp(event.timeUnixMs), messageId: context.id, content: context.content, provenance: context.source,
          ...(context.loaded ? { loadedSkill: context.loaded } : {}),
        });

        const identity = agentToolEventKey(event, event.data.callId);
        if (!tools.has(identity)) {
          const node: AiToolNode = {
            kind: 'tool',
            key: `tool:${identity}`,
            sourceKind: 'agent',
            sessionId: event.sessionId,
            turnId: eventTurnId(event),
            stepId: eventStepId(event),
            firstSeq: event.seq,
            lastSeq: event.seq,
            timestamp: agentEventTimestamp(event.timeUnixMs),
            callId: event.data.callId,
            name: event.data.name,
            nativeName: null,
            title: null,
            summary: event.data.summary,
            state: toolState(event.data.status),
            effect: 'unknown',
            durationMs: event.data.durationMs ?? null,
            detailRef: {
              kind: 'agentTool', sessionId: event.sessionId, callId: event.data.callId,
              turnId: eventTurnId(event), stepId: eventStepId(event),
            },
            evidenceRefs: event.data.evidenceRefs ?? [],
            input: null,
            output: event.data.data ?? event.data.summary,
            error: event.data.status === 'failed' || event.data.status === 'timedOut'
              || event.data.status === 'uncertain'
              ? event.data.summary
              : null,
            target: null,
            idempotency: null,
            approval: null,
          };
          tools.set(identity, node);
          putProcessChild(eventTurnId(event), node);
        } else {
          updateTool(event, event.data.callId, (tool) => ({
            ...tool,
            state: toolState(event.data.status),
            summary: event.data.summary,
            durationMs: event.data.durationMs ?? null,
            evidenceRefs: event.data.evidenceRefs ?? [],
            output: event.data.data ?? event.data.summary,
            error: event.data.status === 'failed' || event.data.status === 'timedOut'
              || event.data.status === 'uncertain'
              ? event.data.summary
              : null,
          }));
        }
        break;
      }
      case 'context/artifact': {
        const previous = artifacts.get(event.data.artifactId);
        artifacts.set(event.data.artifactId, {
          kind: 'artifact',
          key: `artifact:${event.data.artifactId}`,
          sourceKind: 'agent',
          sessionId: event.sessionId,
          turnId: eventTurnId(event),
          stepId: eventStepId(event),
          firstSeq: previous?.firstSeq ?? event.seq,
          lastSeq: event.seq,
          timestamp: previous?.timestamp ?? agentEventTimestamp(event.timeUnixMs),
          artifactId: event.data.artifactId,
          artifactKind: event.data.kind,
          title: event.data.title,
          sizeBytes: event.data.sizeBytes ?? null,
          mediaType: event.data.mediaType ?? null,
          sha256: event.data.sha256 ?? null,
          sensitivity: event.data.sensitivity ?? null,
        });
        break;
      }
      case 'step/preparation_abandoned': {
        if (event.turnId) abandonedPreparations.add(event.turnId);
        const admitted = [...turns.values()]
          .filter(turn => turn.startSeq !== undefined && !abandonedPreparations.has(turn.id))
          .sort((left, right) => (right.startSeq ?? 0) - (left.startSeq ?? 0));
        latestTurnId = admitted[0]?.id ?? null;
        activeTurnId = admitted.find(turn => turn.endSeq === undefined)?.id ?? null;
        break;
      }
      default:
        // Future Event v5 extensions remain visible in Activity, never as guessed chat copy.
        break;
    }
  };

  const completedStats = (turn: TurnState): AiDurableTurnStats => {
    const turnRequests = turn.requestIds
      .map((requestId) => requests.get(requestId))
      .filter((request): request is RequestFacts => request !== undefined);
    const modelDurations = turnRequests.flatMap((request) => (
      request.completedAt === undefined
        ? []
        : [Math.max(0, request.completedAt - request.startedAt)]
    ));
    const ttfts = turnRequests.flatMap((request) => (
      request.firstResponseAt === undefined
        ? []
        : [Math.max(0, request.firstResponseAt - request.startedAt)]
    ));
    const toolChildren = [...turn.children.values()].filter((child) => child.kind === 'tool');
    const toolCallIds = new Set(toolChildren.map((child) => child.callId));
    const questionCallIds = new Set(
      [...turn.children.values()].flatMap((child) =>
        child.kind === 'question' ? [child.question.identity.callId] : [],
      ),
    );
    const toolCount = toolChildren.length
      + [...questionCallIds].filter((callId) => !toolCallIds.has(callId)).length;
    const toolDurations = toolChildren.flatMap((child) => (
      child.durationMs === null ? [] : [child.durationMs]
    ));
    const modelDurationMs = modelDurations.length === 0
      || modelDurations.length !== turnRequests.length
      ? null
      : modelDurations.reduce((sum, duration) => sum + duration, 0);
    const timeToFirstTokenMs = ttfts.length === 0
      ? null
      : ttfts.reduce((sum, duration) => sum + duration, 0);
    const decodePairs = turnRequests.flatMap((request) => {
      const outputTokens = request.usage?.outputTokens;
      if (request.firstResponseAt === undefined || request.completedAt === undefined
        || outputTokens === undefined) return [];
      return [{
        durationMs: Math.max(0, request.completedAt - request.firstResponseAt),
        outputTokens,
      }];
    });
    const decodeDurationMs = decodePairs.length === 0
      ? null
      : decodePairs.reduce((sum, value) => sum + value.durationMs, 0);
    const decodeTokens = decodePairs.length === 0
      ? null
      : decodePairs.reduce((sum, value) => sum + value.outputTokens, 0);
    return {
      turnCount: 1,
      stepCount: turn.steps.size,
      requestCount: turnRequests.length,
      toolCount,
      modelDurationMs,
      toolDurationMs: toolDurations.length === 0 || toolDurations.length !== toolCount
        ? null
        : toolDurations.reduce((sum, duration) => sum + duration, 0),
      timeToFirstTokenMs,
      timeToFirstTokenCount: ttfts.length,
      averageTimeToFirstTokenMs: timeToFirstTokenMs === null
        ? null
        : Math.round(timeToFirstTokenMs / ttfts.length),
      decodeDurationMs,
      decodeTokens,
      uncachedInputTokens: usageField(turnRequests, 'uncachedInputTokens'),
      cacheReadTokens: usageField(turnRequests, 'cacheReadTokens'),
      cacheWriteTokens: usageField(turnRequests, 'cacheWriteTokens'),
      outputTokens: usageField(turnRequests, 'outputTokens'),
      reasoningTokens: usageField(turnRequests, 'reasoningTokens'),
      totalTokens: usageField(turnRequests, 'totalTokens'),
      tokensPerSecond: decodeTokens !== null && decodeDurationMs !== null && decodeDurationMs > 0
        ? decodeTokens / (decodeDurationMs / 1_000)
        : null,
      usageComplete: turnRequests.length > 0
        && turnRequests.every((request) => hasReportedUsage(request.usage)),
    };
  };

  const snapshot = (events: readonly AgentSessionEvent[]): readonly AiConversationNode[] => {
    const projectedUnscoped = new Map(unscopedNodes);
    const pendingUsers: AiUserMessageNode[] = [];
    const scopedUsers = new Map<string, AiUserMessageNode[]>();
    for (const node of userMessages.values()) {
      if (node.turnId === null) {
        pendingUsers.push(node);
        continue;
      }
      const values = scopedUsers.get(node.turnId) ?? [];
      values.push(node);
      scopedUsers.set(node.turnId, values);
    }

    const scopedPrompts = new Map<string, AiSystemPromptNode[]>();
    for (const node of systemPrompts.values()) {
      if (node.turnId === null) {
        projectedUnscoped.set(node.key, node);
        continue;
      }
      const values = scopedPrompts.get(node.turnId) ?? [];
      values.push(node);
      scopedPrompts.set(node.turnId, values);
    }

    const scopedArtifacts = new Map<string, AiArtifactNode[]>();
    for (const node of artifacts.values()) {
      // A preparation attempt is audit evidence until its input is admitted.
      if (node.artifactKind === 'compaction-attempt'
        && (node.turnId === null || turns.get(node.turnId)?.startSeq === undefined)) continue;
      if (node.turnId === null) {
        projectedUnscoped.set(node.key, node);
        continue;
      }
      const values = scopedArtifacts.get(node.turnId) ?? [];
      values.push(node);
      scopedArtifacts.set(node.turnId, values);
    }

    const questionNodes = projectQuestions(events).map((question): AiQuestionNode => ({
      kind: 'question', key: `question:${questionKey(question.identity)}`, sourceKind: 'agent',
      sessionId: question.identity.sessionId, turnId: question.identity.turnId, stepId: question.identity.stepId,
      firstSeq: question.firstSeq, lastSeq: question.lastSeq, timestamp: question.timestamp, question,
    }));
    for (const question of questionNodes) {
      const turn = question.turnId === null ? undefined : turns.get(question.turnId);
      if (turn) {
        if (turn.children.get(question.key)?.lastSeq !== question.lastSeq) {
          turn.children.set(question.key, question);
          turn.lastSeq = Math.max(turn.lastSeq, question.lastSeq);
          dirtyTurns.add(turn.id);
        }
      } else projectedUnscoped.set(question.key, question);
    }

    const unscoped = [...projectedUnscoped.values()].sort(topLevelSort);
    const nodes: AiConversationNode[] = [
      ...unscoped.filter(node => node.kind !== 'artifact'),
      ...groupConversationArtifacts(unscoped.filter((node): node is AiArtifactNode => node.kind === 'artifact')),
    ].sort(topLevelSort);
    const orderedTurns = [...turns.values()].sort((left, right) => (
      left.firstSeq - right.firstSeq || left.id.localeCompare(right.id)
    ));
    let sessionStats: AiDurableSessionStats | undefined;
    for (const turn of orderedTurns) {
      if (abandonedPreparations.has(turn.id)) continue;
      nodes.push(...(scopedPrompts.get(turn.id) ?? []).sort(topLevelSort));
      const users = (scopedUsers.get(turn.id) ?? []).sort(topLevelSort);

      const cached = turnSnapshots.get(turn.id);
      if (cached && !dirtyTurns.has(turn.id) && cached.previousStats === sessionStats) {
        nodes.push(...conversationTurnTimeline(users, cached.process, cached.outputs));
        nodes.push(...groupConversationArtifacts((scopedArtifacts.get(turn.id) ?? []).sort(topLevelSort)));
        if (cached.tail) {
          nodes.push(cached.tail);
          sessionStats = cached.tail.sessionStats;
        }
        continue;
      }
      const previousStats = sessionStats;

      const assistants = [...turn.assistants.values()].sort(topLevelSort);
      // Only the latest step can own the answer. A later empty, failed, or
      // tool-bearing step must not promote an earlier progress message.
      const steps = [...turn.steps];
      const latestStepId = steps[steps.length - 1] ?? null;
      const candidate = assistants[assistants.length - 1];
      const latestRequestId = latestStepId ? activeRequestByStep.get(latestStepId) : undefined;
      const isCandidateLatest = Boolean(
        candidate
        && candidate.stepId === latestStepId
        && (!latestRequestId || candidate.requestId === latestRequestId),
      );
      const closing = candidate
        && isCandidateLatest
        && candidate.partialReason === undefined
        && !requestsWithToolCalls.has(candidate.requestId ?? '')
        && textContent(candidate.blocks).trim() !== ''
        && !hasToolCall(candidate.blocks)
        ? candidate : undefined;
      const hasRecoveryForCandidate = Boolean(
        candidate
        && candidate.partialReason !== undefined
        && [...turn.children.values()].some((child) => child.kind === 'retry' && (
          (child.reason === 'outputLimitContinuation'
            && child.stepId !== null
            && child.stepId === candidate.stepId)
          || (child.previousRequestId !== null && child.previousRequestId === candidate.requestId)
        )),
      );
      const trailingPartial = candidate
        && isCandidateLatest
        && candidate.partialReason !== undefined
        && !hasRecoveryForCandidate
        && textContent(candidate.blocks).trim() !== ''
        ? candidate : undefined;
      const outputs = closing ? [closing] : trailingPartial ? [trailingPartial] : [];
      const outputKeys = new Set(outputs.map(assistant => assistant.key));
      const questionCallIds = new Set(
        [...turn.children.values()].flatMap((child) =>
          child.kind === 'question' ? [child.question.identity.callId] : [],
        ),
      );
      const rawChildren = [...turn.children.values(), ...assistants.filter((assistant) => !outputKeys.has(assistant.key))]
        .filter((child) => child.kind !== 'tool' || !questionCallIds.has(child.callId))
        .sort(processChildSort);
      const reuseCachedRawChildren = cached !== undefined
        && cached.rawChildren.length === rawChildren.length
        && cached.rawChildren.every((child, index) => child === rawChildren[index]);
      const children = reuseCachedRawChildren
        ? cached.process.children
        : linkBackgroundJobTools(markRecoveredToolReads(rawChildren));
      const status: AiTurnProcessStatus = turn.startSeq === undefined
        ? 'partial'
        : turn.status ?? (turn.endSeq === undefined ? 'running' : 'completed');
      const answerGeneration = [...turn.requestIds].reverse()[0] ?? `turn:${turn.id}`;
      const hasStartBoundary = turn.startSeq !== undefined;
      const hasEndBoundary = turn.endSeq !== undefined;
      const hasFinalAnswer = closing?.state === 'completed';
      const reuseCachedChildren = reuseCachedRawChildren || (
        cached !== undefined
        && cached.process.children.length === children.length
        && cached.process.children.every((child, index) => child === children[index])
      );
      const stableChildren = reuseCachedChildren ? cached.process.children : children;
      const stableChildKeys = reuseCachedChildren
        ? cached.process.childKeys
        : children.map((child) => child.key);
      const firstSeq = turn.startSeq ?? turn.firstSeq;
      const reuseCachedProcess = reuseCachedChildren
        && cached.process.firstSeq === firstSeq
        && cached.process.lastSeq === turn.lastSeq
        && cached.process.timestamp === turn.timestamp
        && cached.process.startedAtUnixMs === turn.startedAt
        && cached.process.status === status
        && cached.process.answerGeneration === answerGeneration
        && cached.process.hasStartBoundary === hasStartBoundary
        && cached.process.hasEndBoundary === hasEndBoundary
        && cached.process.hasFinalAnswer === hasFinalAnswer;
      const process: AiTurnProcessNode = reuseCachedProcess
        ? cached.process
        : {
            kind: 'turnProcess',
            key: `turn-process:${turn.id}`,
            sourceKind: 'agent',
            sessionId: turn.sessionId,
            turnId: turn.id,
            stepId: null,
            firstSeq,
            lastSeq: turn.lastSeq,
            timestamp: turn.timestamp,
            startedAtUnixMs: turn.startedAt,
            status,
            answerGeneration,
            hasStartBoundary,
            hasEndBoundary,
            hasFinalAnswer,
            childKeys: stableChildKeys,
            children: stableChildren,
          };
      const hasTurnTail = turn.startSeq !== undefined && turn.endSeq !== undefined
        && Boolean(turn.endReason && turn.endTimestamp);
      if (closing?.state === 'completed' && hasTurnTail) {
        const index = outputs.indexOf(closing);
        outputs[index] = { ...closing, hasTurnTail: true };
      }
      nodes.push(...conversationTurnTimeline(users, process, outputs));
      nodes.push(...groupConversationArtifacts((scopedArtifacts.get(turn.id) ?? []).sort(topLevelSort)));

      let tail: AiTurnTailNode | undefined;
      if (turn.startSeq !== undefined && turn.endSeq !== undefined && turn.endReason && turn.endTimestamp) {
        const stats = completedStats(turn);
        // Each prefix is folded once, rather than rescanning every earlier turn
        // for every footer. Unchanged prefixes are shared between publications.
        sessionStats = aggregateDurableSessionStats(
          previousStats ? [previousStats, stats] : [stats], events[0]?.seq === 0,
        );
        const latestRequest = [...turn.requestIds]
          .reverse()
          .map((requestId) => requests.get(requestId))
          .find((request) => request !== undefined);
        tail = {
          kind: 'turnTail',
          key: `turn-tail:${turn.id}`,
          sourceKind: 'agent',
          sessionId: turn.sessionId,
          turnId: turn.id,
          stepId: null,
          firstSeq: turn.endSeq,
          lastSeq: turn.lastSeq,
          timestamp: turn.endTimestamp,
          status: turn.status ?? 'completed',
          endReason: turn.endReason,
          stopReason: latestRequest?.stopReason ?? null,
          usage: aggregateUsage(stats),
          stats,
          sessionStats,
          summaryText: closing?.state === 'completed' ? textContent(closing.blocks) : undefined,
          durationMs: turn.startedAt === undefined ? undefined
            : (turn.activeDurationMs ?? Math.max(0, Date.parse(turn.endTimestamp) - turn.startedAt)),
          models: [...new Map(turn.requestIds.flatMap((requestId) => {
            const request = requests.get(requestId);
            return request ? [[JSON.stringify([request.providerId, request.model]), {
              providerId: request.providerId, model: request.model,
            }] as const] : [];
          })).values()],
        };
        nodes.push(tail);
      }
      turnSnapshots.set(turn.id, { process, rawChildren, outputs, tail, previousStats });
    }

    dirtyTurns.clear();
    nodes.push(...pendingUsers.sort(topLevelSort));
    return nodes;
  };
  return { apply, snapshot };
}
