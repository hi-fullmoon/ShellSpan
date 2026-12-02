import type { AiConversationNode, AiErrorNode } from './conversation-node';
import type { AiSessionView } from './session-adapter';
import { childBudgetExhausted } from './subagent-continuation';

const OBSERVATION_TOOL_EFFECTS = new Set(['none', 'readOnly', 'sensitiveRead']);
const SETTLED_TOOL_STATES = new Set(['succeeded', 'failed', 'rejected']);

function nodeNeedsVerification(node: AiConversationNode): boolean {
  if (node.kind === 'question') return true;
  if (node.kind !== 'tool') return false;
  if (node.name === 'propose_skill') return true;
  return !OBSERVATION_TOOL_EFFECTS.has(node.effect) || !SETTLED_TOOL_STATES.has(node.state);
}

export interface AiRemoteProcessReceipt {
  readonly pidFile: string;
  readonly exitFile: string;
}

export function latestUncertainRemoteReceipt(
  nodes: readonly AiConversationNode[],
  turnId?: string,
): AiRemoteProcessReceipt | null {
  const extract = (node: AiConversationNode): AiRemoteProcessReceipt | null => {
    if (turnId !== undefined && node.turnId !== turnId) return null;
    if (node.kind !== 'tool' || node.state !== 'uncertain') return null;
    if (typeof node.output !== 'object' || node.output === null || !('remoteReceipt' in node.output)) return null;
    const raw = (node.output as { remoteReceipt?: unknown }).remoteReceipt;
    if (typeof raw !== 'object' || raw === null) return null;
    const pidFile = 'pidFile' in raw && typeof raw.pidFile === 'string' ? raw.pidFile : null;
    const exitFile = 'exitFile' in raw && typeof raw.exitFile === 'string' ? raw.exitFile : null;
    return pidFile && exitFile ? { pidFile, exitFile } : null;
  };
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node.kind === 'turnProcess') {
      if (turnId !== undefined && node.turnId !== turnId) continue;
      for (let childIndex = node.children.length - 1; childIndex >= 0; childIndex -= 1) {
        const found = extract(node.children[childIndex]);
        if (found) return found;
      }
    } else {
      const found = extract(node);
      if (found) return found;
    }
  }
  return null;
}

export type AiFailureRecovery = Readonly<{
  turnId: string;
  kind: 'retry' | 'settings' | 'input' | 'verify';
  retryAt?: number;
  networkFailure?: boolean;
  uncertainEffects?: boolean;
  hasPartialText?: boolean;
}>;

export function modelFailureRecovery(error: AiErrorNode): AiFailureRecovery['kind'] {
  // A later context pause supersedes an earlier provider failure on this turn.
  if (error.message.startsWith('contextBudgetExceeded:')) return 'input';
  const failure = error.failure;
  if (!failure) return 'input';
  // Status and typed codes take precedence over a broad retryable category.
  const code = failure.code?.toLowerCase();
  if (code === 'content_policy_violation' || code === 'context_length_exceeded' || code === 'invalid_request_error') return 'input';
  if (code === 'insufficient_quota' || code === 'billing_hard_limit_reached' || code === 'model_not_found') return 'settings';
  if (failure.kind === 'authentication' || [401, 402, 403, 404].includes(failure.status ?? 0)) return 'settings';
  if (['retryable', 'transport', 'timeout', 'emptyResponse', 'rateLimited'].includes(failure.kind)) return 'retry';
  return 'input';
}

/** Admission and explicit resume have different durable acknowledgement rules. */
export function modelRetryConfirmation(before: AiSessionView, turnId: string): (view: AiSessionView) => boolean {
  const id = `${before.snapshot.value.header.subagent ? 'child' : 'model'}-retry-${turnId}`;
  const original = before.inbox.find(item => item.clientSubmissionId === id && !item.consumed);
  return view => {
    if (!view.committedOperationIds?.includes(id)) return false;
    const pending = view.inbox.find(item => item.clientSubmissionId === id && !item.consumed);
    if (pending?.paused) return false;
    return !original || original.paused || !pending || pending.state === 'claimed';
  };
}

/** Only a complete, settled latest turn can offer a recovery operation. */
export function latestFailureRecovery(view: AiSessionView, now = Date.now()): AiFailureRecovery | null {
  const snapshot = view.snapshot.value;
  if (snapshot.archived || view.summary.archived || view.syncError
    || view.pendingApproval || view.pendingQuestion || view.pendingSkillProposal
    || !['failed', 'idle'].includes(view.status)) return null;
  let latest: AiConversationNode | undefined;
  for (let index = view.nodes.length - 1; index >= 0; index -= 1) {
    const node = view.nodes[index];
    if (node?.kind === 'turnProcess') { latest = node; break; }
  }
  if (latest?.kind !== 'turnProcess' || latest.status !== 'failed'
    || !latest.hasEndBoundary || !latest.turnId) return null;
  const segments = latest.hasInterleavedInput
    ? view.nodes.filter(
        (node): node is Extract<AiConversationNode, { kind: 'turnProcess' }> =>
          node.kind === 'turnProcess' && node.turnId === latest.turnId,
      )
    : [latest];
  const firstSegment = segments[0];
  if (!firstSegment?.hasStartBoundary) return null;
  const allChildren = segments.flatMap((segment) => segment.children);
  const error = [...allChildren].reverse().find((node): node is AiErrorNode => node.kind === 'error' && node.state === 'failed');
  if (!error) return null;
  if (snapshot.header.subagent) {
    const child = snapshot.header.subagent;
    const recovery = snapshot.childFailureRecovery;
    if (!child.continuable || !recovery?.retryable || recovery.turnId !== latest.turnId
      || snapshot.uncertainNativeEffects
      || childBudgetExhausted(snapshot, now)
      || view.inbox.some(item => !item.consumed && (!item.paused
        || item.clientSubmissionId !== `child-retry-${latest.turnId}`
        || item.provenance?.label !== 'child-failure-retry'))) return null;
    return { turnId: recovery.turnId, kind: 'retry', ...(recovery.retryAt ? { retryAt: recovery.retryAt } : {}) };
  }
  const kind = modelFailureRecovery(error);
  if (kind !== 'retry') return { turnId: latest.turnId, kind };
  if (snapshot.uncertainNativeEffects || allChildren.some(nodeNeedsVerification)) {
    return {
      turnId: latest.turnId,
      kind: 'verify',
      ...(snapshot.uncertainNativeEffects ? { uncertainEffects: true } : {}),
    };
  }
  const pending = view.inbox.filter(item => !item.consumed);
  // A restart pauses the durable recovery input. Keep its human recovery action
  // visible, while other queued work continues to block a new retry.
  if (pending.some(item => item.source !== 'runtime'
    || item.provenance?.label !== 'model-failure-retry'
    || item.provenance.metadata?.retryTurnId !== latest.turnId
    || item.state !== 'queued' || !item.paused)) return null;
  const networkFailure = error.failure !== undefined
    && ['transport', 'timeout', 'retryable'].includes(error.failure.kind);
  const hasPartialText = [...allChildren, ...view.nodes].some(
    node => node.kind === 'assistantMessage'
      && node.turnId === latest.turnId
      && node.state === 'interrupted'
      && node.blocks.some(block => block.type === 'text' && block.text.trim().length > 0),
  );
  return {
    turnId: latest.turnId,
    kind,
    retryAt: error.retryAt,
    ...(networkFailure ? { networkFailure: true } : {}),
    ...(hasPartialText ? { hasPartialText: true } : {}),
  };
}
