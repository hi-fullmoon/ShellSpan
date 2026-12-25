export const AGENT_SESSION_EVENT_VERSION = 5 as const;

export interface AgentRequestBudget {
  readonly outputTokens: number;
  readonly safetyTokens: number;
  readonly usableInputTokens: number;
  readonly compactionThresholdTokens: number;
  readonly compactionTargetTokens: number;
  readonly inputMeasurement?: {
    readonly identity: string;
    readonly heuristicTokens: number;
    readonly usageAdjustmentTokens: number;
    readonly anchorRequestId?: string;
  };
}

export interface AgentRewindFileRollbackSummary {
  readonly mode: 'none' | 'restored' | 'partial';
  readonly restoredCount: number;
  readonly skippedConflictCount: number;
  readonly failedCount: number;
}

export interface AgentRewindSideEffect {
  readonly callId: string;
  readonly toolName: string;
  readonly summary: string;
  readonly effect: AgentSessionEffect;
  readonly targetLabel?: string;
}

export interface AgentRewindFileChange {
  readonly checkpointId: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly targetPath: string;
  readonly originalExists: boolean;
  readonly hasConflict: boolean;
  readonly editCount: number;
}

export interface AgentSessionRewindDraft {
  readonly content: string;
  readonly images?: readonly import('./agent-image').AgentImageRef[];
}

export interface AgentSessionRewindPreview {
  readonly targetMessageId: string;
  readonly targetMessageSeq: number;
  readonly keepThroughSeq: number;
  readonly targetTurnId?: string;
  readonly removedTurnCount: number;
  readonly removedUserMessageCount: number;
  readonly crossesCompaction: boolean;
  readonly restorableDraft: AgentSessionRewindDraft;
  readonly unrevertedSideEffects: readonly AgentRewindSideEffect[];
  readonly activeSubagentCount: number;
  readonly fileChanges: readonly AgentRewindFileChange[];
}

export interface AgentSessionRewindResult {
  readonly snapshot: AgentSessionSnapshot;
  readonly rewindId: string;
  readonly restoredDraft: AgentSessionRewindDraft;
  readonly fileRollback?: AgentRewindFileRollbackSummary;
  readonly skippedConflictPaths: readonly string[];
}

export interface AgentPostCompactionContext {
  readonly inputTokens: number;
  readonly beforeInputTokens?: number;
  readonly contextWindow: number;
  readonly requestBudget?: AgentRequestBudget;
  readonly systemTokens?: number;
  readonly toolSchemaTokens?: number;
  readonly messageTokens?: number;
}

export type AgentRequestSnapshot = {
  status: 'prepared'; routeId: string; routeRevision: number; adapterId: string;
  modelId: string; catalogVersion: number; capabilities: import('@/lib/ai/provider-contract').ModelDefinition;
  endpointIdentity: string; replayDomainId: string; reasoningEffort?: string;
  outputTokens: number; retryPolicy: import('@/lib/ai/retry-policy').AiRetryPolicy;
  timeouts: { requestHeadersMs: number; firstByteMs: number; streamIdleMs: number };
  purpose: string; preparationVersion: number; projectionPolicy: string;
  contentHash: string; images: readonly import('./agent-image').AgentImageRef[];
};

export type AgentReplayEnvelope =
  { status: 'prepared'; version: number; adapterId: string; replayFormatVersion: number;
      source: {
        requestId: string; requestSnapshotDigest: string; routeId: string; routeRevision: number;
        modelId: string; replayDomainId: string; requestContentHash: string;
        preparationVersion: number; projectionPolicy: string;
        imageProjectionRefs: readonly import('./agent-image').AgentImageRef[]; imageProjectionHash: string;
        assistantContentHash: string;
      };
      response: Readonly<Record<string, unknown>>;
      blocks: readonly {
        index: number; kind: 'text' | 'reasoning' | 'toolCall'; contentHash: string;
        metadata: Readonly<Record<string, unknown>>;
      }[] };
export type AgentSessionEventVersion = typeof AGENT_SESSION_EVENT_VERSION;

export function isSupportedAgentSessionEventVersion(
  version: number,
): version is AgentSessionEventVersion {
  return version === AGENT_SESSION_EVENT_VERSION;
}

export type AgentSessionRuntimeStatus =
  | 'idle'
  | 'running'
  | 'waiting'
  | 'cancelled'
  | 'completed'
  | 'failed';

export type AgentSessionToolStatus =
  | 'pending'
  | 'awaitingApproval'
  | 'running'
  | 'completed'
  | 'rejected'
  | 'failed'
  | 'timedOut'
  | 'cancelled'
  | 'uncertain';

export type AgentSessionEffect =
  | 'none'
  | 'readOnly'
  | 'sensitiveRead'
  | 'stateChange'
  | 'destructive'
  | 'externalSideEffect'
  | 'unknown';

export type AgentSessionPermissionMode = 'plan' | 'requestApproval' | 'scopedAutopilot' | 'operator';

export type AgentExecutionSurface = 'direct' | 'boundTerminal';

export type AgentTerminalLeaseReleaseReason =
  | 'completed'
  | 'cancelled'
  | 'timedOut'
  | 'failed'
  | 'takenOver'
  | 'handedOff'
  | 'terminalClosed'
  | 'shutdown';

export interface TerminalManualHandoff {
  readonly sessionId: string;
  readonly agentSessionId: string;
  readonly taskId: string;
  readonly turnId: string;
  readonly throughSeq: number;
  readonly acquiredAtUnixMs: number;
}

export interface TerminalDisplayBinding {
  readonly terminalSessionId: string;
  readonly terminalGeneration: number;
}

export interface TerminalDisplayFrame extends TerminalDisplayBinding {
  readonly sequence: number;
  readonly text: string;
}

export interface TerminalDisplaySnapshot {
  readonly throughSequence: number;
  readonly rows: number;
  readonly columns: number;
  readonly contents: string;
}

export interface LiveTerminalManualHandoff {
  readonly handoff: TerminalManualHandoff;
  readonly terminal: import('@/types').SessionSummary;
  readonly profileId: string | null;
}

export interface AgentTerminalLeaseEvent {
  sessionId: string;
  agentSessionId: string;
  taskId: string;
  operationId: string;
  acquiredAtUnixMs: number;
  state: 'acquired' | 'activity' | 'released';
  commandDisplay?: string;
  commandSubmission?: string;
  /** true: visible command; false: internal control boundary; omitted: no command scope. */
  commandExecution?: boolean;
  commandPhase?: 'typing' | 'running';
  reason?: AgentTerminalLeaseReleaseReason;
}

export interface AgentTerminalLeaseControlInput {
  sessionId: string;
  agentSessionId: string;
  operationId: string;
  terminalConnected?: boolean;
  outputListenerReady?: boolean;
  hasPendingUserInput?: boolean;
  hasUnverifiedUserSubmission?: boolean;
  hasCredentialPrompt?: boolean;
  reducedMotion?: boolean;
}

export interface AgentToolProgressEvent {
  readonly sessionId: string;
  readonly callId: string;
  readonly revision: number;
  readonly tail: string;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly alternateScreen: boolean;
}

export type AgentSessionInboxLane = 'nextTurn' | 'nextStep';
export type AgentSessionInboxOperation = 'enqueued' | 'claimed' | 'discarded';

export type AgentSessionProvenanceKind =
  | 'user'
  | 'runtime'
  | 'plugin'
  | 'skill-catalog'
  | 'agent-instructions'
  | 'skill-invocation'
  | 'session-reference'
  | 'form';

export interface AgentSessionMessageSource {
  readonly kind: AgentSessionProvenanceKind;
  readonly label: string;
  readonly producerId: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface AgentSessionInboxMessage {
  readonly images?: readonly import('./agent-image').AgentImageRef[];
  readonly messageId: string;
  readonly clientSubmissionId?: string;
  readonly content: string;
  readonly source: AgentSessionMessageSource;
  readonly terminalContext?: AgentTerminalContextSnapshot;
}

export interface AgentTerminalContextSnapshot {
  readonly sessionId: string;
  readonly version: number;
  readonly maxLines: number;
  readonly maxBytes: number;
  readonly content: string;
}

export type LocalSandboxKind = 'windowsAppContainer' | 'macNono';

export interface AgentSessionTarget {
  readonly kind: 'local' | 'remote';
  readonly targetId: string;
  readonly sessionId: string;
  readonly label?: string;
  readonly profileId?: string;
  readonly host?: string;
  readonly port?: number;
  readonly username?: string;
  readonly cwd?: string;
  readonly rootPath?: string;
  readonly localRoot?: string;
  readonly sourceRoot?: string;
  readonly remoteSandboxRequired?: boolean;
  readonly localSandboxRequired?: LocalSandboxKind;
  readonly windowsSandboxRequired?: boolean;
}

export interface AgentCapabilityScope {
  readonly toolNames: readonly string[];
  readonly effects: readonly AgentSessionEffect[];
  readonly targetIds: readonly string[];
}

export type AgentSubagentRole = 'general' | 'explorer' | 'diagnostician' | 'operator' | 'verifier' | 'reviewer';

export type AgentSubagentInheritance =
  | Readonly<{ mode: 'blank' }>
  | Readonly<{ mode: 'safePrefix'; parentThroughSeq?: number }>;

export interface AgentSubagentBudget {
  readonly maxStepsPerTurn?: number;
  readonly maxTurns: number;
  readonly maxToolCalls?: number;
  readonly maxTokens?: number;
  readonly timeoutMs: number;
}

export interface AgentSubagentModel {
  readonly routeId: string;
  readonly modelId: string;
  readonly reasoningEffort?: string;
  readonly routeRevision?: number;
}

export interface AgentSubagentSession {
  readonly descriptorId: string;
  readonly parentTaskId: string;
  readonly role: AgentSubagentRole;
  readonly continuable: boolean;
  readonly depth: number;
  readonly inheritance: AgentSubagentInheritance;
  readonly capabilityScope: AgentCapabilityScope;
  readonly targetScope: readonly AgentSessionTarget[];
  readonly budget: AgentSubagentBudget;
  readonly provider?: AgentSubagentModel;
}

export interface AgentSessionRecordedToolCall {
  readonly callId: string;
  readonly providerCallId?: string;
  readonly name: string;
  readonly nativeName?: string;
  readonly arguments: unknown;
  readonly title?: string;
  readonly effect?: AgentSessionEffect;
  readonly target?: AgentSessionTarget;
}

export interface AgentSessionTokenUsage {
  /** Provider-reported input tokens that were not read from cache. Missing means unknown. */
  readonly uncachedInputTokens?: number;
  /** Provider-reported input tokens served from cache. Missing means unknown. */
  readonly cacheReadTokens?: number;
  /** Provider-reported input tokens written to cache. Missing means unknown. */
  readonly cacheWriteTokens?: number;
  /** Provider-reported generated output tokens. Missing means unknown. */
  readonly outputTokens?: number;
  /** Provider-reported reasoning tokens. Missing means unknown. */
  readonly reasoningTokens?: number;
  /** Provider-reported total tokens. Missing means unknown. */
  readonly totalTokens?: number;
}

export type AgentSessionStopReason =
  | 'stop'
  | 'toolCalls'
  | 'length'
  | 'contentFilter'
  | 'cancelled'
  | 'error'
  | 'other';

export type AgentSessionRequestReason =
  | 'initial'
  | 'retry'
  | 'toolContinuation'
  | 'recovery';

export interface AgentSessionRequestSeries {
  readonly seriesId: string;
  readonly requestIndex: number;
  readonly startsSeries: boolean;
}

export interface AgentSessionRequestToolSchema {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

export interface AgentSessionToolCallDelta {
  readonly index: number;
  readonly callId?: string;
  readonly nameDelta?: string;
  readonly argumentsDelta?: string;
}

export type AgentSessionAssistantContentBlock =
  | Readonly<{ type: 'text'; text: string }>
  | Readonly<{ type: 'reasoning'; text: string; providerItem?: unknown }>
  | Readonly<{ type: 'toolCall'; call: AgentSessionRecordedToolCall }>;

export interface AgentSessionPlanStep {
  readonly id: string;
  readonly title: string;
  readonly status: 'pending' | 'inProgress' | 'completed' | 'blocked' | 'failed';
  readonly detail?: string;
  readonly evidenceRefs?: readonly string[];
}

export interface AgentSessionRecoveryState {
  readonly status: 'none' | 'available' | 'required' | 'reconciling' | 'completed';
  readonly summary?: string;
}

export type AgentRecoveryCheckpointKind =
  | 'idle'
  | 'openModelRequest'
  | 'waitingApproval'
  | 'waitingQuestion'
  | 'questionContinuation'
  | 'waitingSkillProposal'
  | 'skillProposalContinuation'
  | 'authorizedBeforeExecute'
  | 'executionInFlight'
  | 'toolResultCommitted'
  | 'compactionInFlight'
  | 'artifactIntegrity'
  | 'cancelled'
  | 'terminal';

export interface AgentRecoveryCheckpoint {
  readonly toolName?: string;
  readonly command?: string;
  readonly kind: AgentRecoveryCheckpointKind;
  readonly status: AgentSessionRecoveryState['status'];
  readonly summary: string;
  readonly lastCommittedSeq: number;
  readonly turnId?: string;
  readonly stepId?: string;
  readonly requestId?: string;
  readonly callId?: string;
  readonly effect?: AgentSessionEffect;
  readonly idempotency?: 'yes' | 'no' | 'conditional';
}

export interface AgentSessionFleetTargetState {
  readonly targetId: string;
  readonly taskId: string;
  readonly goal: string;
  readonly wave: number;
  readonly state: string;
  readonly childSessionIds?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly recovery?: string;
}

export interface AgentSessionFleetState {
  readonly fleetId?: string;
  readonly status?: string;
  readonly wave: number;
  readonly totalWaves: number;
  readonly targetsCompleted: number;
  readonly targetsTotal: number;
  readonly canarySize?: number;
  readonly waveSize?: number;
  readonly failureThreshold?: number;
  readonly failures?: number;
  readonly budget?: AgentSubagentBudget;
  readonly targets?: readonly AgentSessionFleetTargetState[];
}

interface AgentSessionEventBase {
  readonly version: AgentSessionEventVersion;
  readonly sessionId: string;
  readonly seq: number;
  readonly timeUnixMs: number;
  readonly turnId?: string;
  readonly stepId?: string;
}

type AgentSessionEventWithData<Type extends string, Data> = AgentSessionEventBase & Readonly<{
  type: Type;
  data: Readonly<Data>;
}>;

type AgentSessionEventWithoutData<Type extends string> = AgentSessionEventBase & Readonly<{
  type: Type;
  data?: never;
}>;

/**
 * Canonical UI wire contract for the append-only Agent Session Event Log.
 * The envelope deliberately matches the Rust serde representation so fixtures,
 * durable replay, and live events all use the same v5 data model.
 */
export type AgentSessionEvent =
  | AgentSessionEventWithData<'session/resumed', Record<string, never>>
  | AgentSessionEventWithData<'subagent/recovery_started', { failedTurnId: string; recoveryId: string; message: AgentSessionInboxMessage }>
  | AgentSessionEventWithData<'agent/inbox/paused', { itemIds: readonly string[] }>
  | AgentSessionEventWithData<'agent/inbox/item_resumed', { itemId: string; previousRevision: number; clientOperationId: string }>
  | AgentSessionEventWithData<'session/created', {
      taskId: string;
      goal: string;
      parentSessionId?: string;
      continuedFromSessionId?: string;
      target?: AgentSessionTarget;
      permissionMode?: AgentSessionPermissionMode;
      executionSurface: AgentExecutionSurface;
      successCriteria?: readonly string[];
      capabilityScope?: AgentCapabilityScope;
      subagent?: AgentSubagentSession;
    }>
  | AgentSessionEventWithData<'agent/created', {
      agentId: string;
      parentAgentId?: string;
    }>
  | AgentSessionEventWithData<'agent/status', {
      status: AgentSessionRuntimeStatus;
      reason?: string;
    }>
  | AgentSessionEventWithData<'session/ended', {
      status: Extract<AgentSessionRuntimeStatus, 'cancelled' | 'completed' | 'failed'>;
      reason?: string;
    }>
  | AgentSessionEventWithData<'agent/inbox/spliced', {
      operation: AgentSessionInboxOperation;
      lane: AgentSessionInboxLane;
      messages: readonly AgentSessionInboxMessage[];
    }>
  | AgentSessionEventWithData<'agent/inbox/item_updated', {
      itemId: string;
      lane: AgentSessionInboxLane;
      content: string;
      contentFingerprint?: string;
      images?: readonly import('./agent-image').AgentImageRef[];
      imageEditFingerprint?: string;
      previousRevision: number;
      clientOperationId: string;
    }>
  | AgentSessionEventWithData<'agent/inbox/item_removed', {
      itemId: string;
      lane: AgentSessionInboxLane;
      previousRevision: number;
      clientOperationId: string;
    }>
  | AgentSessionEventWithData<'agent/inbox/reordered', {
      lane: AgentSessionInboxLane;
      orderedItemIds: readonly string[];
      previousRevision: number;
      clientOperationId: string;
    }>
  | AgentSessionEventWithData<'agent/inbox/item_steered', {
      itemId: string;
      previousRevision: number;
      clientOperationId: string;
    }>
  | AgentSessionEventWithData<'session/model_selected', { provider: AgentSubagentModel }>
  | AgentSessionEventWithData<'session/permission_changed', { mode: AgentSessionPermissionMode }>
  | AgentSessionEventWithData<'session/execution_surface_changed', { surface: AgentExecutionSurface }>
  | AgentSessionEventWithData<'session/terminal_reconnected', { previousSessionId: string; target: AgentSessionTarget; permissionMode?: AgentSessionPermissionMode }>
  | AgentSessionEventWithData<'session/project_root_bound', { root: string }>
  | AgentSessionEventWithData<'session/renamed', {
      title: string;
      previousRevision: number;
      clientOperationId: string;
    }>
  | AgentSessionEventWithData<'session/rewound', {
      rewindId: string;
      keepThroughSeq: number;
      targetMessageSeq: number;
      targetMessageId: string;
      targetTurnId?: string;
      surfaceGeneration: number;
      fileRollback?: AgentRewindFileRollbackSummary;
      unrevertedSideEffectCount?: number;
    }>
  | AgentSessionEventWithoutData<'turn/start'>
  | AgentSessionEventWithData<'turn/end', { reason: string }>
  | AgentSessionEventWithoutData<'step/start'>
  | AgentSessionEventWithData<'step/end', { reason: string }>
  | AgentSessionEventWithData<'step/input_claim', { startTurn: boolean; turnMessages: readonly AgentSessionInboxMessage[]; stepMessages: readonly AgentSessionInboxMessage[] }>
  | AgentSessionEventWithData<'file_reference/scope_bound', { scope: import('./agent-skill').SkillScope }>
  | AgentSessionEventWithData<'skill/catalog_observed', { observation: import('./agent-skill').SkillObservation }>
  | AgentSessionEventWithData<'skill/catalog_published', { catalog: import('./agent-skill').SkillCatalogPublication }>
  | AgentSessionEventWithData<'skill/step_prepared', { prepared: import('./agent-skill').SkillStepPrepared }>
  | AgentSessionEventWithData<'user/message', { message: AgentSessionInboxMessage }>
  | AgentSessionEventWithData<'assistant/chunk', {
      requestId: string;
      textDelta?: string;
      reasoningDelta?: string;
      toolCallDelta?: AgentSessionToolCallDelta;
      usage?: AgentSessionTokenUsage;
    }>
  | AgentSessionEventWithData<'assistant/message', {
      messageId: string;
      content: readonly AgentSessionAssistantContentBlock[];
      usage: AgentSessionTokenUsage;
      stopReason: AgentSessionStopReason;
      interrupted: boolean;
      replay?: AgentReplayEnvelope | { readonly kind: 'artifact'; readonly artifact: AgentArtifactMetadata };
    }>
  | AgentSessionEventWithData<'request/header', {
      requestId: string;
      snapshot: AgentRequestSnapshot;
      snapshotDigest: string;
      providerId: string;
      model: string;
      reasoningEffort?: string;
      reason: AgentSessionRequestReason;
      series: AgentSessionRequestSeries;
      snapshotReason: 'initial' | 'change' | 'resume' | 'series';
      systemPrompt: string;
      toolSchemas: readonly AgentSessionRequestToolSchema[];
      attempt: number;
    }>
  | AgentSessionEventWithData<'request/start', {
      requestId: string;
      headerRequestId: string;
      providerId: string;
      model: string;
      reasoningEffort?: string;
      reason: AgentSessionRequestReason;
      series: AgentSessionRequestSeries;
      attempt: number;
    }>
  | AgentSessionEventWithData<'request/context', {
      requestId: string;
      inputTokens?: number;
      contextWindow?: number;
      requestBudget?: AgentRequestBudget;
      systemTokens?: number;
      toolSchemaTokens?: number;
      messageTokens?: number;
      surfaceGeneration: number;
      limited?: boolean;
      omittedMessages?: number;
    }>
  | AgentSessionEventWithData<'request/retry', {
      requestId: string;
      previousRequestId?: string;
      attempt: number;
      reason: string;
      delayMs?: number;
      cumulativeDelayMs?: number;
      serverRetryAfterMs?: number;
      serverHintCapped?: boolean;
      errorKind?: string;
      errorStatus?: number;
      errorCode?: string;
    }>
  | AgentSessionEventWithData<'request/usage', {
      requestId: string;
      usage: AgentSessionTokenUsage;
      finishReason: AgentSessionStopReason;
    }>
  | AgentSessionEventWithData<'request/failure', {
      requestId: string;
      attempt: number;
      maxAttempts: number;
      cumulativeDelayMs: number;
      interrupted: boolean;
      failure: {
        kind: 'cancelled' | 'retryable' | 'transport' | 'timeout' | 'emptyResponse'
          | 'protocol' | 'contextTooLarge' | 'authentication' | 'rateLimited' | 'terminal';
        message: string;
        status?: number;
        code?: string;
        retryAfterMs?: number;
      };
    }>
  | AgentSessionEventWithData<'tool/call', { call: AgentSessionRecordedToolCall }>
  | AgentSessionEventWithData<'question/requested', {
    identity: import('./agent-question').QuestionIdentity;
    arguments: { questions: readonly import('./agent-question').AgentQuestion[] };
    provider: AgentSubagentModel;
  }>
  | AgentSessionEventWithData<'question/answered', { submission: import('./agent-question').AnswerQuestionInput; fingerprint: string }>
  | AgentSessionEventWithData<'question/action_answered', { submission: import('./agent-question').AnswerQuestionInput; fingerprint: string }>
  | AgentSessionEventWithData<'question/cancelled', { identity: import('./agent-question').QuestionIdentity }>
  | AgentSessionEventWithData<'skill/proposal_requested', {
    identity: import('./agent-skill').SkillProposalIdentity;
    proposal: import('./agent-skill').PreparedSkillProposal;
    provider: AgentSubagentModel;
  }>
  | AgentSessionEventWithData<'skill/proposal_resolved', {
    resolution: import('./agent-skill').SkillProposalResolution;
    fingerprint: string;
  }>
  | AgentSessionEventWithData<'skill/proposal_cancelled', {
    identity: import('./agent-skill').SkillProposalIdentity;
  }>
  | AgentSessionEventWithData<'app_action/dispatched', import('./agent-app-action').AppActionDispatchedData>
  | AgentSessionEventWithData<'app_action/card', import('./agent-app-action').AppActionCardData>
  | AgentSessionEventWithData<'app_action/proposal_requested', import('./agent-app-action').AppActionProposalRequestedData>
  | AgentSessionEventWithData<'tool/approval', {
      requestId: string;
      callId: string;
      approvalId?: string;
      status: 'requested' | 'approved' | 'rejected' | 'expired' | 'cancelled';
      risk?: AgentSessionEffect;
      reason?: string;
      expiresAtUnixMs?: number;
      prompt?: string;
    }>
  | AgentSessionEventWithData<'tool/execution', {
      callId: string;
      status: 'dispatched';
      idempotency: 'yes' | 'no' | 'conditional';
    }>
  | AgentSessionEventWithData<'tool/result', {
      callId: string;
      name: string;
      status: Extract<AgentSessionToolStatus, 'completed' | 'rejected' | 'failed' | 'timedOut' | 'cancelled' | 'uncertain'>;
      summary: string;
      data?: unknown;
      durationMs?: number;
      evidenceRefs?: readonly string[];
    }>
  | AgentSessionEventWithData<'context/artifact', {
      artifactId: string;
      kind: string;
      title: string;
      sizeBytes?: number;
      mediaType?: string;
      sha256?: string;
      sensitivity?: 'internal' | 'sensitiveRedacted';
    }>
  | AgentSessionEventWithData<'compaction/start', { reason: string; compactionId?: string }>
  | AgentSessionEventWithData<'step/preparation_abandoned', {
      reason: string;
      inputMessageIds: readonly string[];
    }>
  | AgentSessionEventWithData<'compaction/summary', {
      summary: string;
      replacedThroughSeq: number;
      surfaceGeneration: number;
    }>
  | AgentSessionEventWithData<'compaction/end', {
      surfaceGeneration: number;
      replacedThroughSeq: number;
      status: 'completed' | 'failed' | 'cancelled';
      compactionId?: string;
      durationMs?: number;
      reason?: string;
      postCompactionContext?: AgentPostCompactionContext;
    }>
  | AgentSessionEventWithData<'subagent/descriptor', {
      descriptorId: string;
      childSessionId: string;
      parentSessionId: string;
      parentTaskId: string;
      role: AgentSubagentRole;
      continuable: boolean;
      depth: number;
      inheritance: AgentSubagentInheritance;
      capabilityScope: AgentCapabilityScope;
      targetScope: readonly AgentSessionTarget[];
      budget: AgentSubagentBudget;
    }>
  | AgentSessionEventWithData<'subagent/message', {
      descriptorId: string;
      childSessionId: string;
      direction: 'inbound' | 'outbound';
      route: 'steer' | 'followup' | 'inject' | 'toolResult';
      summary: string;
    }>
  | AgentSessionEventWithData<'subagent/settled', {
      descriptorId: string;
      settlementId: string;
      childSessionId: string;
      status: AgentSessionRuntimeStatus;
      summary: string;
      evidenceRefs?: readonly string[];
    }>
  | AgentSessionEventWithData<'subagent/detached', {
      descriptorId: string;
      childSessionId: string;
      reason: string;
    }>
  | AgentSessionEventWithData<'task/linked', { taskId: string; goal?: string }>
  | AgentSessionEventWithData<'task/plan', {
      version: number;
      steps: readonly AgentSessionPlanStep[];
    }>
  | AgentSessionEventWithData<'task/state', {
      status: string;
      phase?: string;
      progress?: number;
      recovery?: AgentSessionRecoveryState;
      fleet?: AgentSessionFleetState;
    }>
  | AgentSessionEventWithData<'task/evidence', {
      evidenceId: string;
      kind: string;
      summary: string;
    }>;

export type AgentModelSurfaceMessage =
  | Readonly<{ role: 'userImages'; messageId: string; content: string; source: AgentSessionMessageSource; images: readonly import('./agent-image').AgentImageRef[] }>
  | Readonly<{
      role: 'user';
      messageId: string;
      content: string;
      source: AgentSessionMessageSource;
    }>
  | Readonly<{
      role: 'assistant';
      messageId: string;
      content: readonly AgentSessionAssistantContentBlock[];
      interrupted: boolean;
    }>
  | Readonly<{
      role: 'tool';
      callId: string;
      name: string;
      status: Extract<
        AgentSessionToolStatus,
        'completed' | 'rejected' | 'failed' | 'timedOut' | 'cancelled' | 'uncertain'
      >;
      content: string;
    }>;

export interface AgentModelSurfaceSnapshot {
  readonly generation: number;
  readonly replacedThroughSeq?: number;
  readonly messages: readonly AgentModelSurfaceMessage[];
}

export interface AgentTaskEvidenceProjection {
  readonly evidenceId: string;
  readonly kind: string;
  readonly summary: string;
  readonly recordedAtSeq: number;
}

export interface AgentTaskProjection {
  readonly taskId?: string;
  readonly goal?: string;
  readonly status?: string;
  readonly phase?: string;
  readonly progress?: number;
  readonly plan?: Readonly<{
    version: number;
    steps: readonly AgentSessionPlanStep[];
  }>;
  readonly recovery?: AgentSessionRecoveryState;
  readonly fleet?: AgentSessionFleetState;
  readonly evidence: readonly AgentTaskEvidenceProjection[];
}

export interface AgentSessionHeader {
  readonly modelSelection?: AgentSubagentModel;
  readonly sessionId: string;
  readonly taskId: string;
  readonly goal: string;
  readonly title?: string;
  readonly parentSessionId?: string;
  readonly continuedFromSessionId?: string;
  readonly target?: AgentSessionTarget;
  readonly permissionMode?: AgentSessionPermissionMode;
  readonly executionSurface: AgentExecutionSurface;
  readonly successCriteria?: readonly string[];
  readonly capabilityScope?: AgentCapabilityScope;
  readonly subagent?: AgentSubagentSession;
  readonly createdAtUnixMs: number;
}

export interface AgentSessionSnapshot {
  readonly header: AgentSessionHeader;
  readonly status: AgentSessionRuntimeStatus;
  readonly ended: boolean;
  readonly archived: boolean;
  /** A dispatched tool call lacks a durable result; a new terminal must not imply it was safe to replay. */
  readonly uncertainNativeEffects?: boolean;
  readonly childFailureRecovery?: Readonly<{ turnId: string; retryable: boolean; retryAt: number | null }>;
  /** Cumulative admission limits; the deadline keeps idle UI current without new events. */
  readonly childContinuation?: Readonly<{ budgetExhausted: boolean; expiresAtUnixMs: number }>;
  readonly eventCount: number;
  readonly surface: AgentModelSurfaceSnapshot;
  readonly inbox: Readonly<{
    pausedIds?: readonly string[];
    nextTurn: readonly AgentSessionInboxMessage[];
    nextStep: readonly AgentSessionInboxMessage[];
  }>;
  readonly task: AgentTaskProjection;
  readonly recovery: AgentRecoveryCheckpoint;
}

export interface AgentSessionListItem {
  readonly header: AgentSessionHeader;
  readonly status: AgentSessionRuntimeStatus;
  readonly ended: boolean;
  readonly archived: boolean;
  readonly eventCount: number;
  readonly updatedAtUnixMs?: number;
  readonly pendingTurns: number;
  readonly pendingStepMessages: number;
}

export interface AgentSessionRecoveryNotice {
  readonly fileName: string;
  readonly action: 'badTailDiscarded' | 'corruptLogQuarantined';
  readonly reason: string;
  readonly evidenceFileName: string;
  readonly recordedAtUnixMs: number;
}

export interface AgentSessionListPage {
  readonly sessions: readonly AgentSessionListItem[];
  readonly nextCursor?: string;
  readonly recoveryNotices: readonly AgentSessionRecoveryNotice[];
}

export interface AgentSessionEventPage {
  readonly events: readonly AgentSessionEvent[];
  readonly nextCursor?: number;
  readonly prevCursor?: number;
  /** The running process could not write its settlement. This is not a journal event. */
  readonly storageFaultAtSeq?: number;
}

export interface CreateAgentSessionRequest {
  readonly sessionId: string;
  readonly taskId: string;
  readonly goal: string;
  readonly continuedFromSessionId?: string;
  readonly target?: AgentSessionTarget;
  readonly permissionMode?: AgentSessionPermissionMode;
  readonly executionSurface: AgentExecutionSurface;
  readonly successCriteria?: readonly string[];
  readonly capabilityScope?: AgentCapabilityScope;
  readonly bypassLocalSandbox?: boolean;
}

export interface AgentSessionListRequest {
  readonly cursor?: string;
  readonly limit: number;
}

export interface AgentSessionEventsRequest {
  readonly sessionId: string;
  readonly cursor?: number;
  readonly limit: number;
}

export interface AgentCommittedEventsRequest {
  readonly sessionId: string;
  readonly afterSeq?: number;
  readonly beforeSeq?: number;
  readonly tail?: boolean;
  readonly limit: number;
}

export interface AgentArtifactRequest {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly maxBytes: number;
}

export interface AgentArtifactMetadata {
  readonly artifactId: string;
  readonly kind: string;
  readonly title: string;
  readonly mediaType: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly sensitivity: 'internal' | 'sensitiveRedacted';
  readonly createdAtUnixMs: number;
}

export interface AgentArtifactResponse {
  readonly metadata: AgentArtifactMetadata;
  readonly bodyBase64: string;
  readonly truncated: boolean;
}

export interface AgentSessionMessageInput {
  readonly paused?: boolean;
  readonly targetTurnId?: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly clientSubmissionId?: string;
  readonly content: string;
  readonly terminalContext?: AgentTerminalContextSnapshot;
}

export type AgentInboxMutation =
  | Readonly<{ type: 'resume'; itemId: string }>
  | Readonly<{ type: 'update'; itemId: string; content: string }>
  | Readonly<{ type: 'updateWithImages'; itemId: string; content: string; images: import('./agent-image').AgentInboxImageEdit }>
  | Readonly<{ type: 'remove'; itemId: string }>
  | Readonly<{ type: 'steer'; itemId: string }>
  | Readonly<{
      type: 'reorder';
      lane: AgentSessionInboxLane;
      orderedItemIds: readonly string[];
    }>;

export interface AgentInboxMutationInput {
  readonly sessionId: string;
  readonly expectedRevision: number;
  readonly clientOperationId: string;
  readonly mutation: AgentInboxMutation;
}

export interface AgentSessionRenameInput {
  readonly sessionId: string;
  readonly expectedRevision: number;
  readonly clientOperationId: string;
  readonly title: string;
}

export interface AgentRuntimeStartInput {
  readonly sessionId: string;
  readonly selection: import('./ai').ModelSelection;
}

export interface AgentSessionIdInput {
  readonly sessionId: string;
}

export interface AgentRuntimeToolDecisionInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly stepId: string;
  readonly requestId: string;
  readonly callId: string;
  readonly approvalId: string;
  readonly reason?: string;
  readonly allowForSession?: boolean;
  readonly allowForHost?: boolean;
}

export interface AgentSubagentSpawnRequest {
  readonly parentSessionId: string;
  readonly goal: string;
  readonly role: AgentSubagentRole;
  readonly inheritanceMode: 'blank' | 'safePrefix';
  readonly targetIds: readonly string[];
  readonly budget?: AgentSubagentBudget;
  readonly continuable?: boolean;
}

export interface AgentChildInputRequest {
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly content: string;
  readonly clientSubmissionId?: string;
}

export interface AgentChildRequest {
  readonly parentSessionId: string;
  readonly childSessionId: string;
}

export interface AgentActivityRequest {
  readonly requestId: string;
  readonly providerId: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly reason: AgentSessionRequestReason;
  readonly series: AgentSessionRequestSeries;
  /** Unknown when the referenced snapshot precedes the loaded event window. */
  readonly systemPrompt: string | null;
  readonly toolSchemas: readonly AgentSessionRequestToolSchema[] | null;
  readonly attempt: number;
  readonly startedAt: number;
  readonly firstReasoningAt?: number;
  readonly firstTextAt?: number;
  readonly firstToolCallAt?: number;
  readonly completedAt?: number;
  readonly interruptedAt?: number;
  readonly ttftMs?: number;
  readonly reasoningDurationMs?: number;
  readonly llmDurationMs?: number;
  readonly inputTokens?: number;
  readonly contextWindow?: number;
  readonly surfaceGeneration: number;
  readonly usage?: AgentSessionTokenUsage;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly finishReason?: AgentSessionStopReason;
  readonly retryReason?: string;
  readonly failure?: Extract<AgentSessionEvent, { type: 'request/failure' }>['data'];
}

export interface AgentActivityTool {
  readonly callId: string;
  readonly name: string;
  readonly title: string;
  readonly status: AgentSessionToolStatus;
  readonly effect: AgentSessionEffect;
  readonly durationMs?: number;
}

export interface AgentActivityStep {
  readonly id: string;
  readonly index: number;
  readonly status: AgentSessionRuntimeStatus;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly durationMs?: number;
  readonly endReason?: string;
  readonly requests: readonly AgentActivityRequest[];
  readonly tools: readonly AgentActivityTool[];
}

export interface AgentActivityTurn {
  readonly id: string;
  readonly index: number;
  readonly status: AgentSessionRuntimeStatus;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly durationMs?: number;
  readonly endReason?: string;
  readonly steps: readonly AgentActivityStep[];
}

export interface AgentActivityContext {
  readonly inputTokens?: number;
  readonly contextWindow?: number;
  readonly surfaceGeneration: number;
  readonly compactionCount: number;
  readonly artifacts: readonly Readonly<{
    artifactId: string;
    kind: string;
    title: string;
    sizeBytes?: number;
    mediaType?: string;
    sha256?: string;
    sensitivity?: 'internal' | 'sensitiveRedacted';
  }>[];
}

export interface AgentActivityAgent {
  readonly sessionId: string;
  readonly agentId?: string;
  readonly parentSessionId?: string;
  readonly descriptorId?: string;
  readonly role: string;
  readonly continuable: boolean;
  readonly depth?: number;
  readonly inheritance?: AgentSubagentInheritance;
  readonly capabilityScope?: AgentCapabilityScope;
  readonly targetScope?: readonly AgentSessionTarget[];
  readonly budget?: AgentSubagentBudget;
  readonly detached?: boolean;
  readonly status: AgentSessionRuntimeStatus;
  readonly summary?: string;
}

export type AgentActivityNodeKind =
  | 'question'
  | 'session'
  | 'agent'
  | 'inbox'
  | 'turn'
  | 'step'
  | 'request'
  | 'requestContext'
  | 'requestUsage'
  | 'assistantStream'
  | 'assistantMessage'
  | 'tool'
  | 'approval'
  | 'retry'
  | 'artifact'
  | 'compaction'
  | 'subagent'
  | 'task'
  | 'evidence'
  | 'error'
  | 'cancellation'
  | 'unknown';

export type AgentActivityNodeStatus =
  | AgentSessionRuntimeStatus
  | AgentSessionToolStatus
  | 'started'
  | 'updated'
  | 'info'
  | 'interrupted'
  | 'unknown';

/** Stable, ordered audit row derived from one committed event window. */
export interface AgentActivityNode {
  readonly key: string;
  readonly kind: AgentActivityNodeKind;
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly stepId: string | null;
  readonly requestId: string | null;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly timestamp: string;
  readonly status: AgentActivityNodeStatus;
  readonly label: string;
  readonly detail: string | null;
  readonly eventTypes: readonly string[];
  readonly eventSeqs: readonly number[];
  readonly records: readonly Readonly<{
    type: string;
    seq: number;
    timeUnixMs: number;
    data: unknown;
  }>[];
  readonly data: unknown;
}

export interface AgentActiveRetry {
  readonly requestId: string;
  readonly attempt: number;
  readonly maxAttempts?: number;
  readonly delayMs?: number;
  readonly retryAt?: number;
  readonly reason: string;
  readonly isNetworkRecovery: boolean;
}

export interface AgentActivityProjection {
  readonly sessionId?: string;
  readonly status: AgentSessionRuntimeStatus;
  readonly statusReason?: string;
  readonly activeRetry?: AgentActiveRetry;
  readonly turns: readonly AgentActivityTurn[];
  /** `null` means the previous plan was retired by a new submission or turn. */
  readonly plan?: Readonly<{
    version: number;
    steps: readonly AgentSessionPlanStep[];
  }> | null;
  /** Only a plan written by the currently open turn may show active work. */
  readonly planActive: boolean;
  readonly context: AgentActivityContext;
  readonly agents: readonly AgentActivityAgent[];
  readonly recovery: AgentSessionRecoveryState;
  readonly fleet?: AgentSessionFleetState;
  readonly evidenceCount: number;
  readonly nodes: readonly AgentActivityNode[];
}

export type KillProcessResultState =
  | 'terminationRequested'
  | 'terminated'
  | 'unknown'
  | 'running'
  | 'exited'
  | 'cancelled'
  | 'timedOut'
  | 'failed';

export type LegacyKillProcessResultState =
  | 'Running'
  | 'Exited'
  | 'Cancelled'
  | 'TimedOut'
  | 'Failed';

export interface KillProcessResultData {
  readonly state: KillProcessResultState;
  readonly terminationConfirmed?: boolean;
}

const KILL_PROCESS_STATE_MAP: ReadonlyMap<string, KillProcessResultState> = new Map([
  ['terminationRequested', 'terminationRequested'],
  ['terminated', 'terminated'],
  ['unknown', 'unknown'],
  ['running', 'running'],
  ['exited', 'exited'],
  ['cancelled', 'cancelled'],
  ['timedOut', 'timedOut'],
  ['failed', 'failed'],
  ['Running', 'running'],
  ['Exited', 'exited'],
  ['Cancelled', 'cancelled'],
  ['TimedOut', 'timedOut'],
  ['Failed', 'failed'],
]);

/** Normalize canonical lowerCamelCase and legacy PascalCase `kill_process` states. */
export function normalizeKillProcessResultState(
  state: string,
): KillProcessResultState | undefined {
  return KILL_PROCESS_STATE_MAP.get(state);
}
