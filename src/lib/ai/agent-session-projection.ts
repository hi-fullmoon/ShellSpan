import { createSkillObservationDeduplicator, skillContexts } from './skill-projection';
import { createQuestionProjection } from './question-projection';
import { questionKey } from '@/types/agent-question';
import { createCommittedEventProjection } from './committed-event-projection';
import {
  type AgentActivityAgent,
  type AgentActivityNode,
  type AgentActivityProjection,
  type AgentActivityRequest,
  type AgentActivityStep,
  type AgentActivityTool,
  type AgentActivityTurn,
  type AgentSessionEvent,
  type AgentSessionRuntimeStatus,
  type AgentSessionToolStatus,
} from '@/types/agent-session';
import {
  agentEventTimestamp,
  agentToolEventKey,
} from '@/lib/ai/agent-session-event-window';

function toolEventKey(stepId: string | undefined, callId: string): string {
  return `${stepId ?? 'unscoped'}\u0000${callId}`;
}

function terminalStatusFromReason(reason: string): AgentSessionRuntimeStatus {
  if (reason === 'outputLimitContinuation') return 'idle';
  if (
    reason === 'incomplete'
    || reason.startsWith('stepBudgetReached:')
    || reason.startsWith('activeTimeBudgetReached:')
  ) return 'idle';
  if (/waiting/i.test(reason)) return 'waiting';
  if (/cancel|stop|interrupt/i.test(reason)) return 'cancelled';
  if (/fail|error|limit|max.?token|timeout|exceed|exhaust|reject|restart|no.?progress|unavailable|recovery.?required/i.test(reason)) return 'failed';
  return 'completed';
}

function approvalToolStatus(
  status: Extract<AgentSessionEvent, { type: 'tool/approval' }>['data']['status'],
): AgentSessionToolStatus {
  switch (status) {
    case 'requested': return 'awaitingApproval';
    case 'approved': return 'running';
    case 'rejected': return 'rejected';
    case 'expired': return 'timedOut';
    case 'cancelled': return 'cancelled';
  }
}

function reportedInputTokens(
  usage: import('@/types/agent-session').AgentSessionTokenUsage,
): number | undefined {
  return usage.uncachedInputTokens !== undefined && usage.cacheReadTokens !== undefined
    ? usage.uncachedInputTokens + usage.cacheReadTokens + (usage.cacheWriteTokens ?? 0)
    : undefined;
}

function withRequestTiming(
  request: AgentActivityRequest,
  terminalAt?: number,
  interrupted = false,
): AgentActivityRequest {
  const firstResponseAt = [request.firstReasoningAt, request.firstTextAt, request.firstToolCallAt]
    .filter((value): value is number => value !== undefined)
    .sort((left, right) => left - right)[0];
  const firstPostReasoningAt = [request.firstTextAt, request.firstToolCallAt]
    .filter((value): value is number => value !== undefined
      && (request.firstReasoningAt === undefined || value >= request.firstReasoningAt))
    .sort((left, right) => left - right)[0];
  const reasoningEnd = firstPostReasoningAt ?? terminalAt;
  return {
    ...request,
    ...(terminalAt === undefined
      ? {}
      : interrupted ? { interruptedAt: terminalAt } : { completedAt: terminalAt }),
    ...(firstResponseAt === undefined
      ? {}
      : { ttftMs: Math.max(0, firstResponseAt - request.startedAt) }),
    ...(request.firstReasoningAt === undefined || reasoningEnd === undefined
      ? {}
      : { reasoningDurationMs: Math.max(0, reasoningEnd - request.firstReasoningAt) }),
    ...(terminalAt === undefined
      ? {}
      : { llmDurationMs: Math.max(0, terminalAt - request.startedAt) }),
  };
}

const ACTIVITY_KIND_ORDER = {
  session: 0,
  agent: 1,
  inbox: 2,
  turn: 3,
  step: 4,
  request: 5,
  requestContext: 6,
  retry: 7,
  assistantStream: 8,
  assistantMessage: 9,
  requestUsage: 10,
  tool: 11,
  approval: 12,
  artifact: 13,
  compaction: 14,
  subagent: 15,
  task: 16,
  evidence: 17,
  error: 18,
  cancellation: 19,
  unknown: 20,
  question: 21,
} satisfies Record<AgentActivityNode['kind'], number>;

type ActivityEventLike = Readonly<{
  type: string;
  sessionId: string;
  seq: number;
  timeUnixMs: number;
  turnId?: string;
  stepId?: string;
  data?: unknown;
}>;

function activityDiagnosticStatus(reason: string): 'failed' | 'cancelled' | null {
  const status = terminalStatusFromReason(reason);
  return status === 'failed' || status === 'cancelled' ? status : null;
}

function activityEventData(event: AgentSessionEvent): unknown {
  return 'data' in event ? event.data ?? null : null;
}

type MutableActivityNode = {
  -readonly [Field in keyof AgentActivityNode]: AgentActivityNode[Field];
} & {
  eventTypes: string[];
  eventSeqs: number[];
  records: AgentActivityNode['records'][number][];
};

interface ActivityNodeState {
  current: MutableActivityNode;
  published?: AgentActivityNode;
}

function createActivityNodesProjection() {
  const questionProjection = createQuestionProjection();
  const skillObservations = createSkillObservationDeduplicator();
  const nodes: ActivityNodeState[] = [];
  const nodesByKey = new Map<string, ActivityNodeState>();
  const currentRequestByStep = new Map<string, string>();
  const requestTurn = new Map<string, { readonly turnId: string | null; readonly stepId: string | null }>();
  const subagentKeys = new Map<string, string>();
  let published: readonly AgentActivityNode[] = [];
  let dirty = false;
  let orderDirty = false;
  let taskKey: string | undefined;
  let activeCompactionKey: string | null = null;
  let latestTurnId: string | null = null;

  const upsert = (
    key: string,
    kind: AgentActivityNode['kind'],
    event: ActivityEventLike,
    status: AgentActivityNode['status'],
    label: string,
    detail: string | null,
    data: unknown,
    requestId: string | null = null,
    coordinates?: Readonly<{ turnId?: string | null; stepId?: string | null }>,
    preserveData = false,
  ): void => {
    let state = nodesByKey.get(key);
    if (state === undefined) {
      state = {
        current: {
          key,
          kind,
          sessionId: event.sessionId,
          turnId: coordinates?.turnId ?? event.turnId ?? null,
          stepId: coordinates?.stepId ?? event.stepId ?? null,
          requestId,
          firstSeq: event.seq,
          lastSeq: event.seq,
          timestamp: agentEventTimestamp(event.timeUnixMs),
          status,
          label,
          detail,
          eventTypes: [],
          eventSeqs: [],
          records: [],
          data,
        },
      };
      nodesByKey.set(key, state);
      nodes.push(state);
      orderDirty = true;
    }
    const node = state.current;
    node.lastSeq = event.seq;
    node.status = status;
    node.label = label;
    node.detail = detail;
    node.eventTypes.push(event.type);
    node.eventSeqs.push(event.seq);
    node.records.push({ type: event.type, seq: event.seq, timeUnixMs: event.timeUnixMs, data });
    if (!preserveData) node.data = data;
    state.published = undefined;
    dirty = true;
  };

  const diagnostic = (
    scope: 'session' | 'agent' | 'turn' | 'step',
    identity: string,
    event: ActivityEventLike,
    state: 'failed' | 'cancelled',
    detail: string,
  ): void => {
    upsert(
      `activity:${state === 'cancelled' ? 'cancellation' : 'error'}:${scope}:${identity}`,
      state === 'cancelled' ? 'cancellation' : 'error',
      event,
      state,
      `${scope}/${state}`,
      detail,
      { scope, detail },
      null,
      { turnId: event.turnId ?? latestTurnId, stepId: event.stepId ?? null },
    );
  };

  const requestCoordinates = (requestId: string, event: ActivityEventLike) => (
    requestTurn.get(requestId) ?? {
      turnId: event.turnId ?? null,
      stepId: event.stepId ?? null,
    }
  );

  const apply = (event: AgentSessionEvent): void => {
    questionProjection.apply(event);
    taskKey ??= `activity:task:${event.sessionId}`;
    if (event.turnId) latestTurnId = event.turnId;
    switch (event.type) {
      case 'session/model_selected':
      case 'session/permission_changed':
      case 'session/execution_surface_changed':
      case 'session/project_root_bound':
        break;
      case 'session/terminal_reconnected':
        skillObservations.reset();
        break;
      case 'session/created':
        taskKey = `activity:task:${event.data.taskId}`;
        upsert(
          `activity:session:${event.sessionId}`,
          'session', event, 'started', 'session', event.data.goal, event.data,
        );
        break;
      case 'session/resumed':
      case 'subagent/recovery_started':
        upsert(`activity:session:${event.sessionId}`, 'session', event, 'idle', 'session', null, event.data);
        break;
      case 'session/ended':
        upsert(
          `activity:session:${event.sessionId}`,
          'session', event, event.data.status, 'session', event.data.reason ?? null, event.data,
        );
        if (event.data.status !== 'completed') {
          diagnostic('session', event.sessionId, event, event.data.status, event.data.reason ?? event.data.status);
        }
        break;
      case 'agent/created':
        upsert(
          `activity:agent:${event.sessionId}`,
          'agent', event, 'started', event.data.agentId, null, event.data,
        );
        break;
      case 'agent/status':
        upsert(
          `activity:agent:${event.sessionId}`,
          'agent', event, event.data.status, 'agent', event.data.reason ?? null, event.data,
        );
        if (event.data.status === 'failed' || event.data.status === 'cancelled') {
          diagnostic('agent', event.sessionId, event, event.data.status, event.data.reason ?? event.data.status);
        }
        break;
      case 'agent/inbox/paused':
        for (const itemId of event.data.itemIds) {
          upsert(`activity:inbox:${itemId}`, 'inbox', event, 'waiting', 'inbox/paused', null, event.data);
        }
        break;
      case 'agent/inbox/item_resumed':
        upsert(`activity:inbox:${event.data.itemId}`, 'inbox', event, 'started', 'inbox/resumed', null, event.data);
        break;
      case 'agent/inbox/spliced':
        for (const message of event.data.messages) {
          upsert(
            `activity:inbox:${message.messageId}`,
            'inbox', event,
            event.data.operation === 'discarded'
              ? 'cancelled'
              : event.data.operation === 'claimed' ? 'completed' : 'started',
            `${event.data.lane}/${event.data.operation}`,
            message.content,
            { ...event.data, messages: [message] },
          );
        }
        break;
      case 'agent/inbox/item_updated':
        upsert(
          `activity:inbox:${event.data.itemId}`,
          'inbox', event, 'updated', `${event.data.lane}/updated`, event.data.content, event.data,
        );
        break;
      case 'agent/inbox/item_removed':
        upsert(
          `activity:inbox:${event.data.itemId}`,
          'inbox', event, 'cancelled', `${event.data.lane}/removed`, event.data.itemId, event.data,
        );
        break;
      case 'agent/inbox/item_steered':
        upsert(
          `activity:inbox:${event.data.itemId}`,
          'inbox', event, 'updated', 'nextStep/steered', null, event.data,
        );
        break;
      case 'agent/inbox/reordered':
        upsert(
          `activity:inbox-order:${event.data.lane}`,
          'inbox', event, 'updated', `${event.data.lane}/reordered`, null, event.data,
        );
        break;
      case 'session/renamed':
        upsert(
          `activity:session:${event.sessionId}`,
          'session', event, 'updated', 'session', event.data.title, event.data,
        );
        break;
      case 'session/rewound':
        upsert(
          `activity:rewind:${event.data.rewindId}`,
          'session', event, 'updated', 'session/rewound',
          `keepThroughSeq=${event.data.keepThroughSeq}`, event.data,
        );
        break;
      case 'turn/start':
        upsert(
          `activity:turn:${event.turnId ?? 'unscoped'}`,
          'turn', event, 'started', 'turn', null, null,
        );
        break;
      case 'turn/end': {
        const status = terminalStatusFromReason(event.data.reason);
        upsert(
          `activity:turn:${event.turnId ?? 'unscoped'}`,
          'turn', event, status, 'turn', event.data.reason, event.data,
        );
        const diagnosticStatus = activityDiagnosticStatus(event.data.reason);
        if (diagnosticStatus) {
          diagnostic('turn', event.turnId ?? 'unscoped', event, diagnosticStatus, event.data.reason);
        }
        break;
      }
      case 'step/start':
        upsert(
          `activity:step:${event.stepId ?? 'unscoped'}`,
          'step', event, 'started', 'step', null, null,
        );
        break;
      case 'step/end': {
        const status = terminalStatusFromReason(event.data.reason);
        upsert(
          `activity:step:${event.stepId ?? 'unscoped'}`,
          'step', event, status, 'step', event.data.reason, event.data,
        );
        const diagnosticStatus = activityDiagnosticStatus(event.data.reason);
        if (diagnosticStatus) {
          diagnostic('step', event.stepId ?? 'unscoped', event, diagnosticStatus, event.data.reason);
        }
        break;
      }
      case 'skill/catalog_published':
      case 'skill/catalog_observed':
      case 'skill/step_prepared':
        if (event.type === 'skill/catalog_observed' && !skillObservations.accept(event.data.observation)) break;
        for (const context of skillContexts(event)) upsert(context.id, 'inbox', event, 'completed', context.source.label, context.content, { ...event.data, loadedSkill: context.loaded });
        break;
      case 'user/message':
        upsert(
          `activity:message:${event.data.message.messageId}`,
          'inbox', event, 'completed', event.data.message.source.label,
          event.data.message.content, event.data,
        );
        break;
      case 'request/header':
      case 'request/start': {
        if (event.type === 'request/header' && event.data.snapshotReason !== undefined) {
          upsert(
            `activity:request-header:${event.data.requestId}`,
            'requestContext', event, 'completed', 'request/header',
            event.data.snapshotReason, event.data, event.data.requestId,
          );
          break;
        }
        const coordinates = { turnId: event.turnId ?? null, stepId: event.stepId ?? null };
        requestTurn.set(event.data.requestId, coordinates);
        if (event.stepId) currentRequestByStep.set(event.stepId, event.data.requestId);
        upsert(
          `activity:request:${event.data.requestId}`,
          'request', event, 'started', `${event.data.providerId}/${event.data.model}`,
          event.data.reason, event.data, event.data.requestId,
        );
        break;
      }
      case 'request/context': {
        const coordinates = requestCoordinates(event.data.requestId, event);
        upsert(
          `activity:request:${event.data.requestId}`,
          'request', event, event.data.limited ? 'waiting' : 'running', 'request',
          event.data.limited ? `omittedMessages=${event.data.omittedMessages ?? 0}` : null,
          event.data, event.data.requestId, coordinates,
          true,
        );
        upsert(
          `activity:request-context:${event.data.requestId}`,
          'requestContext', event, event.data.limited ? 'waiting' : 'completed', 'request/context',
          event.data.limited ? `omittedMessages=${event.data.omittedMessages ?? 0}` : null,
          event.data, event.data.requestId, coordinates,
        );
        break;
      }
      case 'request/retry': {
        const coordinates = requestCoordinates(event.data.requestId, event);
        upsert(
          `activity:retry:${event.data.requestId}:${event.data.attempt}`,
          'retry', event, 'waiting', `retry/${event.data.attempt}`, event.data.reason,
          event.data, event.data.requestId, coordinates,
        );
        break;
      }
      case 'request/failure': {
        const coordinates = requestCoordinates(event.data.requestId, event);
        const streamKey = `activity:assistant-stream:${event.data.requestId}`;
        if (nodesByKey.has(streamKey)) {
          upsert(streamKey, 'assistantStream', event, 'interrupted', 'assistant/stream',
            event.data.failure.message, event.data, event.data.requestId, coordinates, true);
        }
        upsert(
          `activity:request:${event.data.requestId}`,
          'request', event, event.data.interrupted ? 'interrupted' : 'failed', 'request',
          event.data.failure.message, event.data, event.data.requestId, coordinates,
          true,
        );
        break;
      }
      case 'assistant/chunk': {
        const coordinates = requestCoordinates(event.data.requestId, event);
        const detail = [
          event.data.reasoningDelta ? 'reasoning' : null,
          event.data.textDelta ? 'text' : null,
          event.data.toolCallDelta ? 'toolCall' : null,
          event.data.usage ? 'usage' : null,
        ].filter((value): value is string => value !== null).join('+');
        upsert(
          `activity:assistant-stream:${event.data.requestId}`,
          'assistantStream', event, 'running', 'assistant/stream', detail || null,
          event.data, event.data.requestId, coordinates,
        );
        break;
      }
      case 'assistant/message': {
        const requestId = event.stepId ? currentRequestByStep.get(event.stepId) ?? null : null;
        const coordinates = requestId ? requestCoordinates(requestId, event) : undefined;
        upsert(
          `activity:assistant-message:${event.data.messageId}`,
          'assistantMessage', event, event.data.interrupted ? 'interrupted' : 'completed',
          'assistant/message', event.data.stopReason, event.data, requestId, coordinates,
        );
        if (requestId) {
          upsert(
            `activity:request:${requestId}`,
            'request', event, event.data.interrupted ? 'interrupted' : 'completed', 'request',
            event.data.stopReason, event.data, requestId, coordinates,
            true,
          );
        }
        break;
      }
      case 'request/usage': {
        const coordinates = requestCoordinates(event.data.requestId, event);
        upsert(
          `activity:request:${event.data.requestId}`,
          'request', event,
          event.data.finishReason === 'cancelled'
            ? 'cancelled'
            : event.data.finishReason === 'error' ? 'failed' : 'completed',
          'request', event.data.finishReason, event.data, event.data.requestId, coordinates,
          true,
        );
        upsert(
          `activity:request-usage:${event.data.requestId}`,
          'requestUsage', event, 'completed', 'request/usage', event.data.finishReason,
          event.data, event.data.requestId, coordinates,
        );
        break;
      }
      case 'tool/call': {
        const key = `activity:tool:${agentToolEventKey(event, event.data.call.callId)}`;
        upsert(
          key, 'tool', event, 'pending', event.data.call.name,
          event.data.call.title ?? null, event.data,
        );
        break;
      }
      case 'question/requested':
      case 'question/answered':
      case 'question/action_answered':
      case 'question/cancelled': {
        const identity = event.type === 'question/answered' || event.type === 'question/action_answered' ? event.data.submission.identity : event.data.identity;
        upsert(`activity:question:${identity.questionRequestId}`, 'question', event,
          questionProjection.get(questionKey(identity))?.status === 'pending' ? 'pending' : event.type !== 'question/cancelled' ? 'completed' : 'cancelled',
          event.type, null, event.data, identity.requestId);
        break;
      }
      case 'skill/proposal_requested':
      case 'skill/proposal_resolved':
      case 'skill/proposal_cancelled': {
        const identity = event.type === 'skill/proposal_resolved'
          ? event.data.resolution.identity
          : event.data.identity;
        const status = event.type === 'skill/proposal_requested'
          ? 'pending'
          : event.type === 'skill/proposal_resolved'
            ? 'completed'
            : 'cancelled';
        upsert(`activity:skill-proposal:${identity.proposalId}`, 'question', event, status, event.type, null, event.data, identity.requestId);
        break;
      }
      case 'app_action/dispatched':
      case 'app_action/card':
      case 'app_action/proposal_requested':
        break;
      case 'tool/approval': {
        const key = `activity:tool:${agentToolEventKey(event, event.data.callId)}`;
        const existingLabel = nodesByKey.get(key)?.current.label ?? event.data.callId;
        upsert(
          key, 'tool', event, approvalToolStatus(event.data.status), existingLabel,
          event.data.reason ?? null, event.data, event.data.requestId,
        );
        const approvalId = event.data.approvalId ?? `${event.data.requestId}:${event.data.callId}`;
        upsert(
          `activity:approval:${approvalId}`,
          'approval', event, approvalToolStatus(event.data.status), 'tool/approval',
          event.data.reason ?? event.data.prompt ?? null, event.data, event.data.requestId,
        );
        break;
      }
      case 'tool/execution': {
        const key = `activity:tool:${agentToolEventKey(event, event.data.callId)}`;
        const existingLabel = nodesByKey.get(key)?.current.label ?? event.data.callId;
        upsert(
          key,
          'tool', event, 'running', existingLabel, event.data.idempotency, event.data,
        );
        break;
      }
      case 'tool/result':
        upsert(
          `activity:tool:${agentToolEventKey(event, event.data.callId)}`,
          'tool', event, event.data.status, event.data.name, event.data.summary, event.data,
        );
        break;
      case 'context/artifact':
        upsert(
          `activity:artifact:${event.data.artifactId}`,
          'artifact', event, 'completed', event.data.title, event.data.kind, event.data,
        );
        break;
      case 'compaction/start':
        activeCompactionKey = `activity:compaction:${event.seq}`;
        upsert(
          activeCompactionKey, 'compaction', event, 'started', 'compaction', event.data.reason, event.data,
        );
        break;
      case 'compaction/summary':
        activeCompactionKey ??= `activity:compaction:generation:${event.data.surfaceGeneration}`;
        upsert(
          activeCompactionKey, 'compaction', event, 'updated', 'compaction', event.data.summary, event.data,
        );
        break;
      case 'compaction/end':
        activeCompactionKey ??= `activity:compaction:generation:${event.data.surfaceGeneration}`;
        upsert(
          activeCompactionKey, 'compaction', event, event.data.status, 'compaction',
          `surfaceGeneration=${event.data.surfaceGeneration}`, event.data,
        );
        activeCompactionKey = null;
        break;
      case 'subagent/descriptor': {
        const key = `activity:subagent:${event.data.descriptorId}`;
        subagentKeys.set(event.data.descriptorId, key);
        upsert(key, 'subagent', event, 'started', event.data.role, event.data.childSessionId, event.data);
        break;
      }
      case 'subagent/message':
        upsert(
          subagentKeys.get(event.data.descriptorId) ?? `activity:subagent:${event.data.descriptorId}`,
          'subagent', event, 'running', event.data.route, event.data.summary, event.data,
        );
        break;
      case 'subagent/settled':
        upsert(
          subagentKeys.get(event.data.descriptorId) ?? `activity:subagent:${event.data.descriptorId}`,
          'subagent', event, event.data.status, 'subagent', event.data.summary, event.data,
        );
        break;
      case 'subagent/detached':
        upsert(
          subagentKeys.get(event.data.descriptorId) ?? `activity:subagent:${event.data.descriptorId}`,
          'subagent', event, 'cancelled', 'subagent/detached', event.data.reason, event.data,
        );
        break;
      case 'task/linked':
        taskKey = `activity:task:${event.data.taskId}`;
        upsert(taskKey, 'task', event, 'started', 'task', event.data.goal ?? null, event.data);
        break;
      case 'task/plan':
        upsert(taskKey, 'task', event, 'updated', 'task/plan', `version=${event.data.version}`, event.data);
        break;
      case 'task/state':
        upsert(
          taskKey, 'task', event, 'updated', event.data.status, event.data.phase ?? null, event.data,
        );
        break;
      case 'task/evidence':
        upsert(
          `activity:evidence:${event.data.evidenceId}`,
          'evidence', event, 'completed', event.data.kind, event.data.summary, event.data,
        );
        break;
      default: {
        const runtimeEvent = event as ActivityEventLike;
        upsert(
          `activity:unknown:${runtimeEvent.type}:${runtimeEvent.seq}`,
          'unknown', runtimeEvent, 'unknown', runtimeEvent.type, null,
          activityEventData(event),
        );
        break;
      }
    }
  };

  const snapshot = (): readonly AgentActivityNode[] => {
    if (!dirty) return published;
    if (orderDirty) {
      nodes.sort(({ current: left }, { current: right }) => (
        left.firstSeq - right.firstSeq
        || ACTIVITY_KIND_ORDER[left.kind] - ACTIVITY_KIND_ORDER[right.kind]
        || left.key.localeCompare(right.key)
      ));
      orderDirty = false;
    }
    published = nodes.map((state) => {
      state.published ??= {
        ...state.current,
        eventTypes: state.current.eventTypes.slice(),
        eventSeqs: state.current.eventSeqs.slice(),
        records: state.current.records.slice(),
      };
      return state.published;
    });
    dirty = false;
    return published;
  };
  return { apply, snapshot };
}

/** Project the complete diagnostic Activity trail without exposing it as chat copy. */
export function projectAgentActivityNodes(
  events: readonly AgentSessionEvent[],
): readonly AgentActivityNode[] {
  return createCommittedEventProjection(createActivityNodesProjection)(events);
}

interface MutableActivityStep {
  id: string;
  index: number;
  status: AgentSessionRuntimeStatus;
  startedAt?: number;
  endedAt?: number;
  endReason?: string;
  requests: AgentActivityRequest[];
  tools: AgentActivityTool[];
}

interface MutableActivityTurn {
  id: string;
  index: number;
  status: AgentSessionRuntimeStatus;
  startedAt?: number;
  endedAt?: number;
  endReason?: string;
  steps: MutableActivityStep[];
}

function createActivityProjection() {
  const turns: MutableActivityTurn[] = [];
  const turnById = new Map<string, MutableActivityTurn>();
  const stepById = new Map<string, MutableActivityStep>();
  const requestLocation = new Map<string, { step: MutableActivityStep; index: number }>();
  const pendingRetryReason = new Map<string, string>();
  const headers = new Map<string, Extract<AgentSessionEvent, { type: 'request/header' }>['data']>();
  const toolLocation = new Map<string, { step: MutableActivityStep; index: number }>();
  const latestToolLocation = new Map<string, { step: MutableActivityStep; index: number }>();
  const agents = new Map<string, AgentActivityAgent>();
  const artifacts: AgentActivityProjection['context']['artifacts'][number][] = [];
  let status: AgentSessionRuntimeStatus = 'idle';
  let statusReason: string | undefined;
  let activeRetry: AgentActivityProjection['activeRetry'];
  const failureMaxAttemptsByRequest = new Map<string, number>();
  let plan: AgentActivityProjection['plan'];
  let planTurnId: string | undefined;
  let activeTurnId: string | undefined;
  let recovery: AgentActivityProjection['recovery'] = { status: 'none' };
  let fleet: AgentActivityProjection['fleet'];
  let evidenceCount = 0;
  let inputTokens: number | undefined;
  let contextWindow: number | undefined;
  let surfaceGeneration = 0;
  let compactionCount = 0;
  const liveCompactions = new Map<string, string | undefined>();
  let primaryAgentId: string | undefined;
  let dirty = true;
  let agentsDirty = true;
  let cachedAgents: readonly AgentActivityAgent[] = [];
  let cachedSnapshot: Omit<AgentActivityProjection, 'nodes'> | undefined;
  let cachedSessionId: string | undefined;

  const ensureTurn = (event: AgentSessionEvent): MutableActivityTurn => {
    const id = event.turnId ?? 'unscoped-turn';
    const existing = turnById.get(id);
    if (existing) return existing;
    const turn: MutableActivityTurn = {
      id,
      index: turns.length + 1,
      status: 'running',
      steps: [],
    };
    turns.push(turn);
    turnById.set(id, turn);
    return turn;
  };

  const ensureStep = (event: AgentSessionEvent): MutableActivityStep => {
    const id = event.stepId ?? `${event.turnId ?? 'unscoped-turn'}:unscoped-step`;
    const existing = stepById.get(id);
    if (existing) return existing;
    const turn = ensureTurn(event);
    const step: MutableActivityStep = {
      id,
      index: turn.steps.length + 1,
      status: 'running',
      requests: [],
      tools: [],
    };
    turn.steps.push(step);
    stepById.set(id, step);
    return step;
  };

  const updateActivityTool = (
    stepId: string | undefined,
    callId: string,
    update: (tool: AgentActivityTool) => AgentActivityTool,
  ): void => {
    const location = toolLocation.get(toolEventKey(stepId, callId)) ?? latestToolLocation.get(callId);
    if (!location) return;
    location.step.tools[location.index] = update(location.step.tools[location.index]);
  };

  const updateActivityRequest = (
    requestId: string,
    event: AgentSessionEvent,
    update: (request: AgentActivityRequest) => AgentActivityRequest,
  ): MutableActivityStep => {
    const location = requestLocation.get(requestId);
    if (location) {
      location.step.requests[location.index] = update(location.step.requests[location.index]);
      return location.step;
    }
    return ensureStep(event);
  };

  const latestActivityRequest = (step: MutableActivityStep): AgentActivityRequest | undefined => (
    step.requests[step.requests.length - 1]
  );

  const apply = (event: AgentSessionEvent): void => {
    switch (event.type) {
      case 'session/created':
        agents.set(event.sessionId, {
          sessionId: event.sessionId,
          parentSessionId: event.data.parentSessionId,
          role: 'primary',
          continuable: true,
          status,
        });
        agentsDirty = true;
        dirty = true;
        break;
      case 'agent/created': {
        primaryAgentId = event.data.agentId;
        const current = agents.get(event.sessionId);
        agents.set(event.sessionId, {
          sessionId: event.sessionId,
          agentId: event.data.agentId,
          parentSessionId: current?.parentSessionId,
          role: current?.role ?? 'primary',
          continuable: current?.continuable ?? true,
          status: current?.status ?? status,
        });
        agentsDirty = true;
        dirty = true;
        break;
      }
      case 'agent/status': {
        status = event.data.status;
        if (status !== 'running' && status !== 'waiting') liveCompactions.clear();
        statusReason = event.data.reason;
        if (status !== 'waiting' || statusReason !== 'waitingForNetwork') {
          activeRetry = undefined;
        }
        const current = agents.get(event.sessionId);
        agents.set(event.sessionId, {
          sessionId: event.sessionId,
          agentId: current?.agentId ?? primaryAgentId,
          parentSessionId: current?.parentSessionId,
          role: current?.role ?? 'primary',
          continuable: current?.continuable ?? true,
          status,
          summary: event.data.reason,
        });
        agentsDirty = true;
        dirty = true;
        break;
      }
      case 'session/resumed':
      case 'subagent/recovery_started':
        liveCompactions.clear();
        status = 'idle';
        statusReason = undefined;
        activeRetry = undefined;
        activeTurnId = undefined;
        dirty = true;
        break;
      case 'session/ended':
        liveCompactions.clear();
        status = event.data.status;
        statusReason = event.data.reason;
        activeRetry = undefined;
        activeTurnId = undefined;
        dirty = true;
        break;
      case 'agent/inbox/spliced':
        // Retire settled, completed work as soon as a new user message is committed.
        // Draft edits and rejected submissions do not produce this event.
        if (!activeTurnId && event.data.operation === 'enqueued'
          && event.data.lane === 'nextTurn'
          && event.data.messages.some((message) => message.source.kind === 'user')
          && plan?.steps.every((step) => step.status === 'completed')) {
          plan = null;
          planTurnId = undefined;
          dirty = true;
        }
        break;
      case 'turn/start': {
        // Keep unfinished work visible when an interrupted conversation continues.
        // Match the runtime: only retire a completed plan on a new turn.
        if (!plan || plan.steps.every((step) => step.status === 'completed')) plan = null;
        activeTurnId = event.turnId;
        const turn = ensureTurn(event);
        turn.startedAt = event.timeUnixMs;
        turn.status = 'running';
        dirty = true;
        break;
      }
      case 'turn/end': {
        for (const [id, turnId] of liveCompactions) {
          if (turnId === event.turnId) liveCompactions.delete(id);
        }
        if (event.turnId === activeTurnId) activeTurnId = undefined;
        activeRetry = undefined;
        const turn = ensureTurn(event);
        turn.endedAt = event.timeUnixMs;
        turn.endReason = event.data.reason;
        turn.status = terminalStatusFromReason(event.data.reason);
        dirty = true;
        break;
      }
      case 'step/start': {
        const step = ensureStep(event);
        step.startedAt = event.timeUnixMs;
        step.status = 'running';
        dirty = true;
        break;
      }
      case 'step/end': {
        activeRetry = undefined;
        const step = ensureStep(event);
        step.endedAt = event.timeUnixMs;
        step.endReason = event.data.reason;
        step.status = terminalStatusFromReason(event.data.reason);
        dirty = true;
        break;
      }
      case 'request/header':
      case 'request/start': {
        if (event.type === 'request/header') headers.set(event.data.requestId, event.data);
        if (event.type === 'request/header' && event.data.snapshotReason !== undefined) break;
        if (activeRetry?.requestId === event.data.requestId) {
          activeRetry = undefined;
        }
        const header = event.type === 'request/header'
          ? event.data
          : headers.get(event.data.headerRequestId);
        const step = ensureStep(event);
        const request: AgentActivityRequest = {
          requestId: event.data.requestId,
          providerId: event.data.providerId,
          model: event.data.model,
          reasoningEffort: event.data.reasoningEffort,
          reason: event.data.reason,
          series: event.data.series,
          systemPrompt: header?.systemPrompt ?? null,
          toolSchemas: header?.toolSchemas ?? null,
          attempt: event.data.attempt,
          startedAt: event.timeUnixMs,
          surfaceGeneration,
          ...(pendingRetryReason.has(event.data.requestId)
            ? { retryReason: pendingRetryReason.get(event.data.requestId) }
            : {}),
        };
        const existing = requestLocation.get(event.data.requestId);
        if (existing) {
          existing.step.requests[existing.index] = request;
        } else {
          requestLocation.set(event.data.requestId, { step, index: step.requests.length });
          step.requests.push(request);
        }
        dirty = true;
        break;
      }
      case 'request/context': {
        updateActivityRequest(event.data.requestId, event, (request) => ({
          ...request,
          inputTokens: event.data.inputTokens,
          contextWindow: event.data.contextWindow,
          surfaceGeneration: event.data.surfaceGeneration,
        }));
        inputTokens = event.data.inputTokens ?? inputTokens;
        contextWindow = event.data.contextWindow ?? contextWindow;
        surfaceGeneration = Math.max(surfaceGeneration, event.data.surfaceGeneration);
        dirty = true;
        break;
      }
      case 'request/retry': {
        pendingRetryReason.set(event.data.requestId, event.data.reason);
        const maxAttempts = event.data.previousRequestId
          ? failureMaxAttemptsByRequest.get(event.data.previousRequestId)
          : undefined;
        activeRetry = {
          requestId: event.data.requestId,
          attempt: event.data.attempt,
          ...(maxAttempts !== undefined ? { maxAttempts } : {}),
          ...(event.data.delayMs !== undefined
            ? { delayMs: event.data.delayMs, retryAt: event.timeUnixMs + event.data.delayMs }
            : {}),
          reason: event.data.reason,
          isNetworkRecovery: statusReason === 'waitingForNetwork'
            || event.data.reason.startsWith('network recovery'),
        };
        updateActivityRequest(event.data.requestId, event, (request) => ({
          ...request,
          attempt: event.data.attempt,
          retryReason: event.data.reason,
        }));
        dirty = true;
        break;
      }
      case 'request/failure': {
        failureMaxAttemptsByRequest.set(event.data.requestId, event.data.maxAttempts);
        updateActivityRequest(event.data.requestId, event, (request) => withRequestTiming({
          ...request,
          finishReason: 'error',
          failure: event.data,
        }, event.timeUnixMs, event.data.interrupted));
        dirty = true;
        break;
      }
      case 'assistant/chunk': {
        const currentLocation = requestLocation.get(event.data.requestId);
        const existingRequest = currentLocation ? currentLocation.step.requests[currentLocation.index] : undefined;
        const setsReasoning = Boolean(event.data.reasoningDelta) && existingRequest?.firstReasoningAt === undefined;
        const hasVisibleText = Boolean(event.data.textDelta?.trim());
        const setsText = hasVisibleText && existingRequest?.firstTextAt === undefined;
        const setsToolCall = Boolean(event.data.toolCallDelta) && existingRequest?.firstToolCallAt === undefined;
        if (!setsReasoning && !setsText && !setsToolCall && !event.data.usage) break;
        updateActivityRequest(event.data.requestId, event, (request) => (
          withRequestTiming({
            ...request,
            ...(request.firstReasoningAt === undefined && event.data.reasoningDelta
              ? { firstReasoningAt: event.timeUnixMs }
              : {}),
            ...(request.firstTextAt === undefined && hasVisibleText
              ? { firstTextAt: event.timeUnixMs }
              : {}),
            ...(request.firstToolCallAt === undefined && event.data.toolCallDelta
              ? { firstToolCallAt: event.timeUnixMs }
              : {}),
            ...(event.data.usage ? { usage: event.data.usage } : {}),
          })
        ));
        dirty = true;
        break;
      }
      case 'assistant/message': {
        const step = ensureStep(event);
        const request = latestActivityRequest(step);
        if (request) {
          updateActivityRequest(request.requestId, event, (current) => withRequestTiming({
            ...current,
            usage: event.data.usage,
            finishReason: event.data.stopReason,
          }, event.timeUnixMs, event.data.interrupted));
        }
        dirty = true;
        break;
      }
      case 'request/usage': {
        updateActivityRequest(event.data.requestId, event, (request) => ({
            ...request,
            inputTokens: reportedInputTokens(event.data.usage) ?? request.inputTokens,
            usage: event.data.usage,
            outputTokens: event.data.usage.outputTokens,
            totalTokens: event.data.usage.totalTokens,
            finishReason: event.data.finishReason,
          }));
        dirty = true;
        break;
      }
      case 'tool/call': {
        const step = ensureStep(event);
        const tool: AgentActivityTool = {
          callId: event.data.call.callId,
          name: event.data.call.name,
          title: event.data.call.title ?? event.data.call.name,
          status: 'pending',
          effect: event.data.call.effect ?? 'unknown',
        };
        const location = { step, index: step.tools.length };
        toolLocation.set(toolEventKey(event.stepId, tool.callId), location);
        latestToolLocation.set(tool.callId, location);
        step.tools.push(tool);
        dirty = true;
        break;
      }
      case 'tool/approval':
        updateActivityTool(event.stepId, event.data.callId, (tool) => ({
          ...tool,
          status: approvalToolStatus(event.data.status),
          effect: event.data.risk ?? tool.effect,
        }));
        dirty = true;
        break;
      case 'tool/execution':
        updateActivityTool(event.stepId, event.data.callId, (tool) => ({
          ...tool,
          status: 'running',
        }));
        dirty = true;
        break;
      case 'tool/result':
        updateActivityTool(event.stepId, event.data.callId, (tool) => ({
          ...tool,
          status: event.data.status,
          durationMs: event.data.durationMs,
        }));
        dirty = true;
        break;
      case 'context/artifact':
        artifacts.push(event.data);
        dirty = true;
        break;
      case 'compaction/start':
        liveCompactions.set(event.data.compactionId, event.turnId);
        dirty = true;
        break;
      case 'compaction/summary':
        compactionCount += 1;
        surfaceGeneration = Math.max(surfaceGeneration, event.data.surfaceGeneration);
        dirty = true;
        break;
      case 'compaction/end':
        liveCompactions.delete(event.data.compactionId);
        if (event.data.status === 'completed') {
          surfaceGeneration = Math.max(surfaceGeneration, event.data.surfaceGeneration);
        }
        dirty = true;
        break;
      case 'subagent/descriptor':
        agents.set(event.data.childSessionId, {
          sessionId: event.data.childSessionId,
          parentSessionId: event.data.parentSessionId,
          descriptorId: event.data.descriptorId,
          role: event.data.role,
          continuable: event.data.continuable,
          depth: event.data.depth,
          inheritance: event.data.inheritance,
          capabilityScope: event.data.capabilityScope,
          targetScope: event.data.targetScope,
          budget: event.data.budget,
          status: 'running',
        });
        agentsDirty = true;
        dirty = true;
        break;
      case 'subagent/settled': {
        const current = agents.get(event.data.childSessionId);
        agents.set(event.data.childSessionId, {
          sessionId: event.data.childSessionId,
          parentSessionId: current?.parentSessionId ?? event.sessionId,
          descriptorId: event.data.descriptorId,
          role: current?.role ?? 'subagent',
          continuable: current?.continuable ?? false,
          depth: current?.depth,
          inheritance: current?.inheritance,
          capabilityScope: current?.capabilityScope,
          targetScope: current?.targetScope,
          budget: current?.budget,
          status: event.data.status,
          summary: event.data.summary,
        });
        agentsDirty = true;
        dirty = true;
        break;
      }
      case 'subagent/detached': {
        const current = agents.get(event.data.childSessionId);
        if (current) {
          agents.set(event.data.childSessionId, {
            ...current,
            detached: true,
            summary: current.summary ?? event.data.reason,
          });
          agentsDirty = true;
          dirty = true;
        }
        break;
      }
      case 'task/plan':
        plan = event.data;
        planTurnId = event.turnId;
        dirty = true;
        break;
      case 'task/state':
        recovery = event.data.recovery ?? recovery;
        fleet = event.data.fleet ?? fleet;
        dirty = true;
        break;
      case 'task/evidence':
        evidenceCount += 1;
        dirty = true;
        break;
      default:
        break;
    }
  };

  const snapshot = (events: readonly AgentSessionEvent[]): Omit<AgentActivityProjection, 'nodes'> => {
    const sessionId = events[0]?.sessionId;
    if (!dirty && cachedSnapshot !== undefined && cachedSessionId === sessionId) {
      return cachedSnapshot;
    }
    if (agentsDirty) {
      cachedAgents = [...agents.values()];
      agentsDirty = false;
    }
    const projectedTurns: AgentActivityTurn[] = turns.map((turn) => ({
      id: turn.id,
      index: turn.index,
      status: turn.status,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      durationMs: turn.startedAt !== undefined && turn.endedAt !== undefined
        ? Math.max(0, turn.endedAt - turn.startedAt)
        : undefined,
      endReason: turn.endReason,
      steps: turn.steps.map((step): AgentActivityStep => ({
        id: step.id,
        index: step.index,
        status: step.status,
        startedAt: step.startedAt,
        endedAt: step.endedAt,
        durationMs: step.startedAt !== undefined && step.endedAt !== undefined
          ? Math.max(0, step.endedAt - step.startedAt)
          : undefined,
        endReason: step.endReason,
        requests: [...step.requests],
        tools: [...step.tools],
      })),
    }));

    cachedSessionId = sessionId;
    cachedSnapshot = {
      sessionId,
      status: liveCompactions.size > 0 ? 'running' : status,
      statusReason,
      ...(activeRetry ? { activeRetry } : {}),
      turns: projectedTurns,
      plan,
      planActive: Boolean(plan?.steps.length && planTurnId && planTurnId === activeTurnId),
      context: {
        inputTokens,
        contextWindow,
        surfaceGeneration,
        compactionCount,
        artifacts: [...artifacts],
      },
      agents: cachedAgents,
      recovery,
      fleet,
      evidenceCount,
    };
    dirty = false;
    return cachedSnapshot;
  };
  return { apply, snapshot };
}

export function projectAgentActivity(
  events: readonly AgentSessionEvent[],
): AgentActivityProjection {
  return createAgentActivityProjector()(events);
}

export function createAgentActivitySummaryProjector(): (
  events: readonly AgentSessionEvent[],
) => Omit<AgentActivityProjection, 'nodes'> {
  return createCommittedEventProjection(createActivityProjection);
}

export function createAgentActivityNodesProjector(): (
  events: readonly AgentSessionEvent[],
) => readonly AgentActivityNode[] {
  return createCommittedEventProjection(createActivityNodesProjection);
}

export function createAgentSubagentActivityNodesProjector(): (
  events: readonly AgentSessionEvent[],
) => readonly AgentActivityNode[] {
  return createCommittedEventProjection(() => {
    const nodes = createActivityNodesProjection();
    return {
      apply(event) {
        if (
          event.type === 'subagent/descriptor'
          || event.type === 'subagent/message'
          || event.type === 'subagent/settled'
          || event.type === 'subagent/detached'
        ) {
          nodes.apply(event);
        }
      },
      snapshot() {
        return nodes.snapshot();
      },
    };
  });
}

export function createAgentActivityProjector(): (events: readonly AgentSessionEvent[]) => AgentActivityProjection {
  return createCommittedEventProjection(() => {
    const activity = createActivityProjection();
    const nodes = createActivityNodesProjection();
    return {
      apply(event) {
        activity.apply(event);
        nodes.apply(event);
      },
      snapshot(events) {
        return { ...activity.snapshot(events), nodes: nodes.snapshot() };
      },
    };
  });
}
