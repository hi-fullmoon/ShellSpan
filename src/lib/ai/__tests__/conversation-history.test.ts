import { expect, it } from 'vitest';
import {
  alignHistoryEndToTurnBoundary,
  alignHistoryStartToTurnBoundary,
  initialConversationHistoryIndex,
} from '../conversation-history';
import { projectAgentChatNodes } from '../conversation-projection';
import { taskTokenBudgetEvidence } from '@/tests/fixtures/task-token-budget';
import type { AiConversationNode } from '../conversation-node';

const nodes = projectAgentChatNodes(taskTokenBudgetEvidence.events);

function makeTurns(turnCount: number): AiConversationNode[] {
  const result: AiConversationNode[] = [];
  for (let turn = 0; turn < turnCount; turn += 1) {
    const seq = turn * 3;
    result.push(
      {
        kind: 'userMessage',
        key: `user:turn-${turn}`,
        sourceKind: 'agent',
        sessionId: 'sess-turns',
        turnId: `turn-${turn}`,
        stepId: null,
        firstSeq: seq,
        lastSeq: seq,
        timestamp: '2026-12-25T00:00:00.000Z',
        messageId: `u-${turn}`,
        content: `Question ${turn}`,
        delivery: 'committed',
      },
      {
        kind: 'assistantMessage',
        key: `assistant:turn-${turn}`,
        sourceKind: 'agent',
        sessionId: 'sess-turns',
        turnId: `turn-${turn}`,
        stepId: `step-${turn}`,
        firstSeq: seq + 1,
        lastSeq: seq + 1,
        timestamp: '2026-12-25T00:00:01.000Z',
        messageId: `a-${turn}`,
        requestId: `req-${turn}`,
        blocks: [{ type: 'text', text: `Answer ${turn}` }],
        state: 'completed',
      },
      {
        kind: 'turnTail',
        key: `tail:turn-${turn}`,
        sourceKind: 'agent',
        sessionId: 'sess-turns',
        turnId: `turn-${turn}`,
        stepId: null,
        firstSeq: seq + 2,
        lastSeq: seq + 2,
        timestamp: '2026-12-25T00:00:02.000Z',
        status: 'completed',
        endReason: 'completed',
        stopReason: 'stop',
        usage: null,
        stats: {
          turnCount: 1,
          stepCount: 1,
          requestCount: 1,
          toolCount: 0,
          modelDurationMs: null,
          toolDurationMs: null,
          timeToFirstTokenMs: null,
          timeToFirstTokenCount: 0,
          averageTimeToFirstTokenMs: null,
          decodeDurationMs: null,
          decodeTokens: null,
          uncachedInputTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          totalTokens: null,
          tokensPerSecond: null,
          usageComplete: false,
        },
        sessionStats: {
          turnCount: turn + 1,
          historyComplete: true,
          stepCount: turn + 1,
          requestCount: turn + 1,
          toolCount: 0,
          modelDurationMs: null,
          toolDurationMs: null,
          timeToFirstTokenMs: null,
          timeToFirstTokenCount: 0,
          averageTimeToFirstTokenMs: null,
          decodeDurationMs: null,
          decodeTokens: null,
          uncachedInputTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          totalTokens: null,
          tokensPerSecond: null,
          usageComplete: false,
        },
      },
    );
  }
  return result;
}

it('limits initial history while preserving saved reading positions', () => {
  expect(nodes.length).toBeGreaterThan(2);
  expect(initialConversationHistoryIndex(nodes, 2)).toBe(nodes.length - 2);
  expect(initialConversationHistoryIndex(nodes, 80)).toBe(0);
  const anchor = { nodeKey: nodes[0].key, offset: -20, scrollTop: 120, atBottom: false };
  expect(initialConversationHistoryIndex(nodes, 2, anchor)).toBe(0);
  expect(initialConversationHistoryIndex(nodes, 2, { ...anchor, atBottom: true })).toBe(nodes.length - 2);
  expect(initialConversationHistoryIndex(nodes, 2, { ...anchor, nodeKey: 'removed' })).toBe(0);
});

it('aligns history window start and trimmed end to complete user turn boundaries', () => {
  const turns = makeTurns(10); // 30 nodes, 3 per turn
  // Index 25 is assistantMessage of turn 8 -> aligns back to userMessage at 24.
  expect(alignHistoryStartToTurnBoundary(turns, 25)).toBe(24);
  expect(alignHistoryStartToTurnBoundary(turns, 24)).toBe(24);
  // Page size 5 from 30 -> raw 25 -> aligned to 24 (complete turns 8 and 9).
  expect(initialConversationHistoryIndex(turns, 5, undefined, true)).toBe(24);
  // End boundary 14 (mid turn 4) -> aligns back to 12 (end of turn 3 / start of turn 4).
  expect(alignHistoryEndToTurnBoundary(turns, 14, 6)).toBe(12);
});
