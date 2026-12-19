import type { AgentSessionEvent } from '@/types/agent-session';
import type { AiContextUsage } from './session-adapter';
import { selectEffectiveEvents } from './effective-events';

const validCount = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value >= 0;

/** Replay one session's committed accounting; estimates never replace a confirmed input. */
export function projectContextUsage(events: readonly AgentSessionEvent[]): AiContextUsage | undefined {
  const effective = selectEffectiveEvents(events);
  let generation = -1;
  let contextWindow: number | undefined;
  let estimatedTokens: number | undefined;
  let breakdown: AiContextUsage['breakdown'];
  let requestBudget: AiContextUsage['requestBudget'];
  let afterCompaction = false;
  let reported: { requestSeq: number; tokens: number } | undefined;
  const requests = new Map<string, number>();
  const advance = (next: number): void => {
    if (next <= generation) return;
    afterCompaction = generation >= 0 || next > 0;
    generation = next;
    estimatedTokens = undefined;
    breakdown = undefined;
    requestBudget = undefined;
    reported = undefined;
    requests.clear();
  };

  const validBudget = (nextBudget: AiContextUsage['requestBudget']): AiContextUsage['requestBudget'] =>
    nextBudget && [nextBudget.outputTokens, nextBudget.safetyTokens,
      nextBudget.usableInputTokens, nextBudget.compactionThresholdTokens,
      nextBudget.compactionTargetTokens].every(value => validCount(value) && Number.isSafeInteger(value) && value > 0)
      ? nextBudget : undefined;

  for (const event of effective) {
    if (event.type === 'session/rewound') {
      advance(event.data.surfaceGeneration);
      afterCompaction = false;
      continue;
    }
    if (event.type === 'compaction/summary'
      || (event.type === 'compaction/end' && event.data.status === 'completed')) {
      advance(event.data.surfaceGeneration);
      if (event.type === 'compaction/end'
        && event.data.surfaceGeneration === generation
        && event.data.postCompactionContext
        && !reported
        && estimatedTokens === undefined) {
        const post = event.data.postCompactionContext;
        if (validCount(post.contextWindow) && post.contextWindow > 0) {
          contextWindow = post.contextWindow;
        }
        estimatedTokens = validCount(post.inputTokens) ? post.inputTokens : undefined;
        requestBudget = validBudget(post.requestBudget);
        const { systemTokens, toolSchemaTokens: toolsTokens, messageTokens } = post;
        breakdown = validCount(systemTokens) && validCount(toolsTokens) && validCount(messageTokens)
          ? { systemTokens, toolsTokens, messageTokens } : undefined;
      }
    } else if (event.type === 'request/context') {
      if (event.data.surfaceGeneration < generation) continue;
      advance(event.data.surfaceGeneration);
      requests.set(event.data.requestId, event.seq);
      if (validCount(event.data.contextWindow) && event.data.contextWindow > 0) {
        contextWindow = event.data.contextWindow;
      }
      estimatedTokens = validCount(event.data.inputTokens) ? event.data.inputTokens : undefined;
      requestBudget = validBudget(event.data.requestBudget);
      const { systemTokens, toolSchemaTokens: toolsTokens, messageTokens } = event.data;
      breakdown = validCount(systemTokens) && validCount(toolsTokens) && validCount(messageTokens)
        ? { systemTokens, toolsTokens, messageTokens } : undefined;
    } else if (event.type === 'request/usage') {
      const requestSeq = requests.get(event.data.requestId);
      const { uncachedInputTokens, cacheReadTokens, cacheWriteTokens } = event.data.usage;
      if (requestSeq === undefined || requestSeq > event.seq
        || requestSeq < (reported?.requestSeq ?? -1)
        || !validCount(uncachedInputTokens) || !validCount(cacheReadTokens)
        || (cacheWriteTokens !== undefined && !validCount(cacheWriteTokens))) continue;
      const tokens = uncachedInputTokens + cacheReadTokens + (cacheWriteTokens ?? 0);
      if (!Number.isFinite(tokens)) continue;
      reported = { requestSeq, tokens };
    }
  }
  if (contextWindow === undefined) return undefined;
  const details = {
    contextWindow,
    ...(requestBudget === undefined ? {} : { requestBudget }),
    ...(estimatedTokens === undefined ? {} : { estimatedTokens }),
    ...(breakdown === undefined ? {} : { breakdown }),
    ...(afterCompaction && !reported ? { afterCompaction: true } : {}),
  };
  if (reported) return { ...details, usedTokens: reported.tokens, source: 'reported' };
  if (estimatedTokens !== undefined) return { ...details, usedTokens: estimatedTokens, source: 'estimated' };
  return { ...details, usedTokens: null, source: 'pending' };
}
