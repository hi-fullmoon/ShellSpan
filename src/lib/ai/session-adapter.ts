import type {
  AiProviderConfig,
} from '@/types/ai';
import type {
  AgentArtifactResponse,
  AgentActivityAgent,
  AgentActivityNode,
  AgentSessionSnapshot,
  CreateAgentSessionRequest,
} from '@/types/agent-session';
import type {
  AiConversationNode,
  AiSessionKind,
  AiSessionStatus,
} from './conversation-node';

export interface AiSessionSubagentSummary {
  readonly descriptorId: string;
  readonly role: AgentActivityAgent['role'];
  readonly continuable: boolean;
  readonly depth?: number;
}

export interface AiSessionSummary {
  readonly id: string;
  readonly kind: AiSessionKind;
  readonly title: string;
  readonly updatedAt: string;
  readonly status: AiSessionStatus;
  readonly scopeKey: string;
  /** The exact execution target, which changes when a terminal reconnects. */
  readonly targetId?: string;
  /** Readable target label (e.g. folder name or terminal host label). */
  readonly targetLabel?: string;
  /** Bound workspace root path for project-scoped sessions (local or remote). */
  readonly workspaceRoot?: string;
  /** Stable project identity (`local:<normPath>` or `remote:<profileOrLogin>:<normPath>`). */
  readonly projectKey?: string;
  /** Parent ownership is retained so subagent Sessions stay out of ordinary history. */
  readonly parentSessionId?: string;
  readonly subagent?: AiSessionSubagentSummary;
  readonly archived: boolean;
  readonly revision?: number | null;
}

export type AiSessionSourceSnapshot = Readonly<{
  kind: 'agent';
  value: AgentSessionSnapshot;
}>;

export interface AiInboxItem {
  readonly hasImages?: boolean;
  readonly confirming?: boolean;
  readonly waitingForAdmission?: boolean;
  readonly redirected?: boolean;
  readonly paused?: boolean;
  readonly id: string;
  readonly clientSubmissionId?: string;
  readonly lane: 'nextTurn' | 'nextStep';
  readonly content: string;
  readonly state: 'queued' | 'pending' | 'claimed';
  /** The durable user/message has replaced this item in the transcript. */
  readonly consumed?: boolean;
  /** Input accepted between turns; displayed in the conversation, without a queue row. */
  readonly startsTurn?: boolean;
  readonly images?: import('@/types/agent-session').AgentSessionInboxMessage['images'];
  readonly source: import('@/types/agent-session').AgentSessionProvenanceKind;
  readonly provenance?: import('@/types/agent-session').AgentSessionMessageSource;
}

export interface AiPendingApproval {
  readonly sessionId: string;
  readonly turnId: string;
  readonly stepId: string;
  readonly requestId: string;
  readonly callId: string;
  readonly approvalId: string;
  readonly risk: import('@/types/agent-session').AgentSessionEffect;
  readonly prompt: string | null;
  readonly reason: string | null;
  readonly expiresAtUnixMs: number | null;
  readonly toolName: string;
  readonly target: import('@/types/agent-session').AgentSessionTarget | null;
  readonly arguments: unknown;
  readonly commandSandbox?: 'local' | 'remote';
  readonly effect: import('@/types/agent-session').AgentSessionEffect;
  readonly evidenceRefs: readonly string[];
}

export interface AiSessionError {
  readonly kind: 'auth' | 'rateLimit' | 'offline' | 'conflict' | 'cancelled' | 'terminal' | 'unknown';
  readonly message: string;
  readonly retryable: boolean;
  readonly deliveryUnknown?: boolean;
  readonly currentRevision?: number;
}

export interface AiSessionSyncRecovery {
  readonly attempts: number;
  readonly retrying: boolean;
  readonly lastSyncedAt?: number;
}

export interface AiActiveRetry {
  readonly requestId: string;
  readonly attempt: number;
  readonly maxAttempts?: number;
  readonly delayMs?: number;
  readonly retryAt?: number;
  readonly reason: string;
  readonly isNetworkRecovery: boolean;
}

export interface AiSessionView {
  readonly pendingQuestion?: import('@/types/agent-question').AgentQuestionView | null;
  readonly pendingSkillProposal?: import('@/types/agent-skill').AgentSkillProposalView | null;
  readonly summary: AiSessionSummary;
  readonly snapshot: AiSessionSourceSnapshot;
  readonly nodes: readonly AiConversationNode[];
  readonly activityNodes: readonly AgentActivityNode[];
  /** Narrow subagent-only activity subset with stable reference during text streaming. */
  readonly subagentActivityNodes?: readonly AgentActivityNode[];
  /** A retained plan stays paused until the current turn records a plan update. */
  readonly taskPlanActive?: boolean;
  /** Direct children projected from the selected Session's durable subagent events. */
  readonly subagents?: readonly AgentActivityAgent[];
  readonly inbox: readonly AiInboxItem[];
  readonly pendingApproval: AiPendingApproval | null;
  readonly status: AiSessionStatus;
  readonly statusReason?: string;
  readonly activeRetry?: AiActiveRetry;
  /** Latest committed task recovery state, including updates after the initial snapshot. */
  readonly recovery?: import('@/types/agent-session').AgentSessionRecoveryState;
  readonly error: AiSessionError | null;
  /** Client synchronization failure; does not change the backend task status. */
  readonly syncError?: AiSessionError;
  readonly syncRecovery?: AiSessionSyncRecovery;
  /** The backend stopped but could not save the settlement. */
  readonly storageFaultAtSeq?: number;
  readonly throughSeq: number | null;
  readonly revision?: number | null;
  readonly committedOperationIds?: readonly string[];
  readonly canLoadOlder: boolean;
  readonly contextUsage?: AiContextUsage;
  /** Whether the session has completed uncompacted turns available for manual compaction. */
  readonly canCompactContext?: boolean;
}

/**
 * Shallow-clone an `AiSessionView` with field overrides while preserving
 * property descriptors (such as lazy `activityNodes` getters) without eagerly
 * evaluating them on every streaming frame.
 */
export function cloneSessionView(
  view: AiSessionView,
  overrides: Partial<AiSessionView>,
): AiSessionView {
  const next = Object.create(Object.prototype) as AiSessionView;
  Object.defineProperties(next, Object.getOwnPropertyDescriptors(view));
  Object.defineProperties(next, Object.getOwnPropertyDescriptors(overrides));
  return next;
}

export type AiInboxMutationInput = Readonly<{
  sessionId: string;
  expectedRevision: number;
  clientOperationId: string;
}> & import('@/types/agent-session').AgentInboxMutation;

export interface AiSessionRenameInput {
  readonly sessionId: string;
  readonly title: string;
  readonly expectedRevision: number;
  readonly clientOperationId: string;
}

export interface ListSessionsInput {
  readonly scopeKey?: string;
  readonly targetId?: string;
  readonly archived?: boolean;
  readonly cursor?: string;
  readonly limit: number;
}

export interface AiSessionSummaryPage {
  readonly sessions: readonly AiSessionSummary[];
  readonly nextCursor?: string;
}

export type AiContextUsage = Readonly<{
  readonly contextWindow: number;
  readonly requestBudget?: import('@/types/agent-session').AgentRequestBudget;
  /** Current prepared request estimate, separate from the last confirmed input. */
  readonly estimatedTokens?: number;
  /** A new compacted surface has no provider-confirmed usage yet. */
  readonly afterCompaction?: boolean;
  /** The selected model's capacity differs from the last recorded request. */
  readonly capacitySource?: 'selectedModel';
  readonly breakdown?: Readonly<{
    readonly systemTokens: number;
    readonly toolsTokens: number;
    readonly messageTokens: number;
  }>;
}> & (Readonly<{ source: 'reported' | 'estimated'; usedTokens: number }>
  | Readonly<{ source: 'pending'; usedTokens: null }>);

export type AiCreateSessionInput = Readonly<{
  kind: 'agent';
  request: CreateAgentSessionRequest;
}>;

export type AiSubmissionMode = 'start' | 'nextTurn' | 'nextStep';

export interface AiSubmitInput<Kind extends AiSessionKind = AiSessionKind> {
  readonly paused?: boolean;
  readonly targetTurnId?: string;
  readonly queued?: boolean;
  readonly images?: readonly import('@/types/agent-image').AgentImageUpload[];
  readonly content: string;
  readonly mode: AiSubmissionMode;
  readonly clientOperationId: string;
  readonly provider: AiProviderConfig;
  readonly terminalContext?: import('@/types/agent-session').AgentTerminalContextSnapshot;
  readonly create?: Extract<AiCreateSessionInput, { readonly kind: Kind }>;
}

export interface AiSubmitReceipt {
  readonly paused?: boolean;
  readonly sessionId: string;
  readonly clientOperationId: string;
  readonly mode: AiSubmissionMode;
}

export interface AiApprovalDecisionInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly stepId: string;
  readonly requestId: string;
  readonly callId: string;
  readonly approvalId: string;
  readonly allowForSession?: boolean;
  readonly allowForHost?: boolean;
}

export interface AiApprovalRejectionInput extends AiApprovalDecisionInput {
  readonly rejectionReason?: string;
}

export type AiSessionListener = (view: AiSessionView) => void;

export interface AiSessionAdapterMemoryStats {
  readonly totalSessions: number;
  readonly activeSessions: number;
  readonly idleSessions: number;
  readonly totalEvents: number;
  readonly estimatedEventBytes: number;
}

export interface AiSessionAdapterTrimBudget {
  readonly maxIdleSessions?: number;
  readonly maxIdleEvents?: number;
  readonly maxIdleBytes?: number;
}

/** UI-facing operations backed exclusively by the Agent Runtime. */
export interface AiSessionAdapter<Kind extends AiSessionKind = AiSessionKind> {
  getMemoryStats?(): AiSessionAdapterMemoryStats;
  trimToBudget?(budget?: AiSessionAdapterTrimBudget): number;
  listFileReferences?(sessionId: string, query: string, signal: AbortSignal): Promise<import('@/types/agent-file-reference').FileReferenceList>;
  listSkills?(sessionId: string): Promise<import('@/types/agent-skill').SkillUserList>;
  resolveSkillProposal?(input: import('@/types/agent-skill').ResolveSkillProposalInput): Promise<void>;
  inspectSkillTarget?(input: import('@/types/agent-skill').InspectSkillTargetInput): Promise<import('@/types/agent-skill').SkillTargetInspection>;
  answerQuestion(input: import('@/types/agent-question').AnswerQuestionInput): Promise<void>;
  readonly kind: Kind;
  list(input: ListSessionsInput): Promise<AiSessionSummaryPage>;
  create(
    input: Extract<AiCreateSessionInput, { readonly kind: Kind }>,
  ): Promise<AiSessionView>;
  continueOnTarget?(input: Extract<AiCreateSessionInput, { readonly kind: Kind }>): Promise<AiSessionView>;
  open(sessionId: string): Promise<AiSessionView>;
  /** Latest committed view in the warm cache; never starts IO or a runtime. */
  peek?(sessionId: string): AiSessionView | undefined;
  selectModel?(sessionId: string, provider: AiProviderConfig): Promise<void>;
  setPermission?(sessionId: string, mode: import('@/types/agent-session').AgentSessionPermissionMode): Promise<void>;
  setExecutionSurface?(sessionId: string, surface: import('@/types/agent-session').AgentExecutionSurface): Promise<void>;
  reconnectTerminal?(sessionId: string, previousSessionId: string, terminalSessionId: string): Promise<AiSessionView>;
  bindProjectRoot?(sessionId: string, root: string): Promise<void>;
  subscribe(sessionId: string, listener: AiSessionListener): () => void;
  submit(sessionId: string | null, input: AiSubmitInput<Kind>): Promise<AiSubmitReceipt>;
  stop(sessionId: string): Promise<void>;
  approve(input: AiApprovalDecisionInput): Promise<void>;
  reject(input: AiApprovalRejectionInput): Promise<void>;
  loadApprovalArguments?(input: AiApprovalDecisionInput): Promise<unknown | null>;
  archive(sessionId: string): Promise<void>;
  delete(sessionId: string): Promise<void>;
  evict?(sessionId: string): void;
  mutateInbox(input: AiInboxMutationInput): Promise<void>;
  rename(input: AiSessionRenameInput): Promise<void>;
  refresh(sessionId: string): Promise<AiSessionView>;
  retrySync?(sessionId: string): Promise<AiSessionView>;
  retryModel?(sessionId: string, turnId: string): Promise<void>;
  wakeRetry?(sessionId: string): Promise<boolean>;
  compactSession?(sessionId: string): Promise<AiSessionView>;
  previewRewind?(sessionId: string, targetMessageId: string): Promise<import('@/types/agent-session').AgentSessionRewindPreview>;
  rewindSession?(sessionId: string, targetMessageId: string, rollbackFiles?: boolean): Promise<{
    readonly view: AiSessionView;
    readonly result: import('@/types/agent-session').AgentSessionRewindResult;
  }>;
  loadOlder(sessionId: string, cursor: string): Promise<readonly AiConversationNode[]>;
  loadArtifact(sessionId: string, artifactId: string, maxBytes: number): Promise<AgentArtifactResponse>;
  dispose(): void;
}
