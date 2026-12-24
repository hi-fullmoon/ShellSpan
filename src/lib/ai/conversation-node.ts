import type {
  AgentSessionAssistantContentBlock,
  AgentSessionEffect,
  AgentSessionMessageSource,
  AgentSessionRequestToolSchema,
  AgentSessionRuntimeStatus,
  AgentSessionStopReason,
  AgentSessionTokenUsage,
} from '@/types/agent-session';

export type AiSessionKind = 'agent';

export type AiSessionStatus = AgentSessionRuntimeStatus;

export interface AiConversationNodeBase {
  readonly key: string;
  readonly sourceKind: AiSessionKind;
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly stepId: string | null;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly timestamp: string;
}

export interface AiUserMessageNode extends AiConversationNodeBase {
  readonly images?: readonly import('@/types/agent-image').AgentImageRef[];
  readonly kind: 'userMessage';
  readonly messageId: string;
  readonly clientSubmissionId?: string;
  readonly content: string;
  readonly delivery: 'committed' | 'pending' | 'confirming' | 'unconfirmed' | 'failed';
  /** Guidance consumed within the active turn rather than starting a new one. */
  readonly inputKind?: 'steer';
}

export interface AiSystemPromptNode extends AiConversationNodeBase {
  readonly kind: 'systemPrompt';
  readonly requestId: string;
  readonly requestIds: readonly string[];
  readonly providerId: string;
  readonly model: string;
  readonly reasoningEffort: string | null;
  readonly seriesId: string;
  readonly content: string;
  readonly toolSchemas: readonly AgentSessionRequestToolSchema[];
}

export interface AiContextInjectionNode extends AiConversationNodeBase {
  readonly loadedSkill?: import('@/types/agent-skill').LoadedSkill;
  readonly kind: 'contextInjection';
  readonly messageId: string;
  readonly content: string;
  readonly provenance: AgentSessionMessageSource;
}

export interface AiAssistantMessageNode extends AiConversationNodeBase {
  readonly kind: 'assistantMessage';
  readonly messageId: string;
  readonly requestId: string | null;
  /** Provider-ordered durable blocks. */
  readonly blocks: readonly AgentSessionAssistantContentBlock[];
  readonly state: 'streaming' | 'completed' | 'interrupted' | 'failed' | 'cancelled';
  readonly partialReason?: 'interrupted' | 'requestFailed' | 'outputLimit';
  /** The settled turn footer owns this answer's copy action and timestamp. */
  readonly hasTurnTail?: boolean;
}

export interface AiReasoningNode extends AiConversationNodeBase {
  readonly kind: 'reasoning';
  readonly requestId: string | null;
  readonly summary: string;
  readonly content: string;
  /** `settled` means reasoning output stopped, but the assistant message is not committed yet. */
  readonly state: 'streaming' | 'settled' | 'completed' | 'interrupted';
  readonly startedAtUnixMs?: number;
  readonly durationMs?: number | null;
}

export interface AiToolDetailRef {
  readonly kind: 'agentTool';
  readonly sessionId: string;
  readonly callId: string;
  readonly turnId?: string | null;
  readonly stepId?: string | null;
}

export interface AiBackgroundJobObservationSummary {
  readonly processHandle: string;
  readonly state: 'running' | 'exited' | 'rejected' | 'uncertain' | 'unknown';
  readonly exitCode: number | null;
  readonly output: string;
  readonly observing: boolean;
  readonly stopRequested?: boolean;
  readonly latestObserverToolKey: string;
  readonly observationCount: number;
}

export interface AiBackgroundJobLink {
  readonly launchToolKey: string;
  readonly processHandle: string;
  readonly action: 'wait' | 'kill';
  readonly observedState: 'running' | 'exited' | 'rejected' | 'uncertain' | 'unknown';
  readonly exitCode: number | null;
}

export interface AiToolNode extends AiConversationNodeBase {
  readonly kind: 'tool';
  readonly callId: string;
  readonly name: string;
  readonly nativeName: string | null;
  readonly title: string | null;
  readonly summary: string;
  readonly state: 'preparing' | 'approval' | 'running' | 'succeeded' | 'failed' | 'rejected' | 'uncertain';
  readonly effect: AgentSessionEffect;
  readonly durationMs: number | null;
  readonly detailRef: AiToolDetailRef;
  readonly evidenceRefs: readonly string[];
  readonly input: unknown;
  readonly output: unknown | null;
  readonly error: string | null;
  /** A later successful retry (stored-result read or unexecuted preparation-rejected tool call); the original state remains intact. */
  readonly recoveredByToolKey?: string;
  /** Aggregated lifecycle and output from later process observations targeting the same handle. */
  readonly backgroundJob?: AiBackgroundJobObservationSummary;
  /** Present on wait_process / kill_process nodes linked to an earlier background launch in this turn. */
  readonly linkedBackgroundJob?: AiBackgroundJobLink;
  readonly target: import('@/types/agent-session').AgentSessionTarget | null;
  readonly idempotency: 'yes' | 'no' | 'conditional' | null;
  readonly approval: Readonly<{
    approvalId: string;
    requestId: string;
    status: 'requested' | 'approved' | 'rejected' | 'expired' | 'cancelled';
    risk: AgentSessionEffect;
    prompt: string | null;
    reason: string | null;
    expiresAtUnixMs: number | null;
  }> | null;
}

export interface AiArtifactNode extends AiConversationNodeBase {
  readonly kind: 'artifact';
  readonly artifactId: string;
  readonly artifactKind: string;
  readonly title: string;
  readonly sizeBytes: number | null;
  readonly mediaType: string | null;
  readonly sha256: string | null;
  readonly sensitivity: 'internal' | 'sensitiveRedacted' | null;
}

export interface AiApprovalMarkerNode extends AiConversationNodeBase {
  readonly kind: 'approvalMarker';
  readonly approvalId: string;
  readonly requestId: string;
  readonly callId: string;
  readonly status: 'requested' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  readonly risk: AgentSessionEffect;
  readonly prompt: string | null;
  readonly reason: string | null;
  readonly expiresAtUnixMs: number | null;
  /** True when the runtime auto-authorized the call without prompting the user. */
  readonly automatic?: boolean;
}

export interface AiRuntimeArtifactsNode extends AiConversationNodeBase {
  readonly kind: 'runtimeArtifacts';
  readonly artifacts: readonly AiArtifactNode[];
}

export interface AiRetryNode extends AiConversationNodeBase {
  readonly kind: 'retry';
  readonly requestId: string;
  readonly previousRequestId: string | null;
  readonly attempt: number;
  readonly reason: string;
}

export interface AiErrorNode extends AiConversationNodeBase {
  readonly kind: 'error';
  readonly scope: 'request' | 'turn' | 'step' | 'session' | 'unknown';
  readonly message: string;
  readonly code: string | null;
  readonly state: 'failed' | 'cancelled' | 'unknown';
  readonly failure?: Extract<import('@/types/agent-session').AgentSessionEvent, { type: 'request/failure' }>['data']['failure'];
  readonly retryAt?: number;
}

export interface AiDurableTurnStats {
  readonly turnCount: 1;
  readonly stepCount: number;
  readonly requestCount: number;
  readonly toolCount: number;
  readonly modelDurationMs: number | null;
  readonly toolDurationMs: number | null;
  /** Sum of recorded request-to-first-response intervals. */
  readonly timeToFirstTokenMs: number | null;
  /** Requests contributing to `timeToFirstTokenMs`. */
  readonly timeToFirstTokenCount: number;
  readonly averageTimeToFirstTokenMs: number | null;
  /** Sum of recorded first-response-to-completion intervals carrying output usage. */
  readonly decodeDurationMs: number | null;
  /** Output tokens paired with `decodeDurationMs`. */
  readonly decodeTokens: number | null;
  readonly uncachedInputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly totalTokens: number | null;
  readonly tokensPerSecond: number | null;
  readonly usageComplete: boolean;
}

export interface AiDurableSessionStats {
  /** False when the committed event window starts after seq 0. */
  readonly historyComplete: boolean;
  readonly turnCount: number;
  readonly stepCount: number;
  readonly requestCount: number;
  readonly toolCount: number;
  readonly modelDurationMs: number | null;
  readonly toolDurationMs: number | null;
  readonly timeToFirstTokenMs: number | null;
  readonly timeToFirstTokenCount: number;
  readonly averageTimeToFirstTokenMs: number | null;
  readonly decodeDurationMs: number | null;
  readonly decodeTokens: number | null;
  readonly uncachedInputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly totalTokens: number | null;
  readonly tokensPerSecond: number | null;
  readonly usageComplete: boolean;
}

export type AiTurnProcessStatus =
  | 'running'
  | 'waiting'
  | 'completed'
  | 'incomplete'
  | 'failed'
  | 'cancelled'
  | 'partial';

export interface AiCompactionNode extends AiConversationNodeBase {
  readonly kind: 'compaction';
  readonly compactionId: string;
  readonly state: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly startedAtUnixMs: number | null;
  readonly durationMs: number | null;
  readonly beforeInputTokens?: number;
  readonly afterInputTokens?: number;
}

export type AiTurnProcessChildNode =
  | AiCompactionNode
  | AiAssistantMessageNode
  | AiContextInjectionNode
  | AiReasoningNode
  | AiToolNode
  | AiQuestionNode
  | AiApprovalMarkerNode
  | AiRetryNode
  | AiErrorNode;

export interface AiTurnProcessNode extends AiConversationNodeBase {
  readonly kind: 'turnProcess';
  readonly status: AiTurnProcessStatus;
  readonly startedAtUnixMs?: number;
  /** Stable request generation used to scope disclosure state across stream revisions. */
  readonly answerGeneration: string;
  readonly hasStartBoundary: boolean;
  readonly hasEndBoundary: boolean;
  /** A committed reply from the latest step, separate from execution progress. */
  readonly hasFinalAnswer?: boolean;
  /** Keep corrections and the surrounding execution visible in their original order. */
  readonly hasInterleavedInput?: boolean;
  readonly childKeys: readonly string[];
  readonly children: readonly AiTurnProcessChildNode[];
}

export interface AiTurnTailNode extends AiConversationNodeBase {
  readonly kind: 'turnTail';
  readonly status: Exclude<AiTurnProcessStatus, 'running' | 'partial'>;
  readonly endReason: string;
  readonly stopReason: AgentSessionStopReason | null;
  readonly usage: AgentSessionTokenUsage | null;
  readonly stats: AiDurableTurnStats;
  readonly sessionStats: AiDurableSessionStats;
  readonly summaryText?: string;
  readonly durationMs?: number;
  readonly models?: readonly { readonly providerId: string; readonly model: string }[];
}

export type AiConversationNode =
  | AiCompactionNode
  | AiQuestionNode
  | AiSystemPromptNode
  | AiContextInjectionNode
  | AiUserMessageNode
  | AiAssistantMessageNode
  | AiReasoningNode
  | AiToolNode
  | AiArtifactNode
  | AiRuntimeArtifactsNode
  | AiApprovalMarkerNode
  | AiRetryNode
  | AiErrorNode
  | AiTurnProcessNode
  | AiTurnTailNode;

export function latestTurnReachedTokenBudget(nodes: readonly AiConversationNode[]): boolean {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node?.kind === 'turnTail') return node.endReason.startsWith('taskTokenBudgetExceeded:');
  }
  return false;
}

export interface AiQuestionNode extends AiConversationNodeBase {
  readonly kind: 'question';
  readonly question: import('@/types/agent-question').AgentQuestionView;
}

export type AiConversationNodeOf<Kind extends AiConversationNode['kind']> = Extract<
  AiConversationNode,
  { readonly kind: Kind }
>;
