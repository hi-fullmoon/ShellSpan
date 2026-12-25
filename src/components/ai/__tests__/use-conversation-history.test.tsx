import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useConversationHistory } from '../workspace/use-conversation-history';
import { projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import { taskTokenBudgetEvidence } from '@/tests/fixtures/task-token-budget';
import type { AiConversationNode } from '@/lib/ai/conversation-node';

// Use actual runtime nodes with a small page to exercise every boundary.
const nodes = projectAgentChatNodes(taskTokenBudgetEvidence.events);

it('bounds a live conversation that grows from empty without remounting its prefix on detach', () => {
  const { result, rerender } = renderHook(({ current }) => useConversationHistory(current, 2), {
    initialProps: { current: [] as readonly AiConversationNode[] },
  });
  for (let count = 1; count <= nodes.length; count += 1) {
    rerender({ current: nodes.slice(0, count) });
    expect(result.current.nodes).toEqual(nodes.slice(Math.max(0, count - 2), count));
  }
  const firstKey = result.current.nodes[0].key;
  act(() => result.current.saveAnchor({ nodeKey: firstKey, offset: 0, scrollTop: 0, atBottom: false }));
  expect(result.current.nodes[0].key).toBe(firstKey);
});

it('preserves a reader and explicitly expanded history until following resumes', () => {
  const { result, rerender } = renderHook(({ current }) => useConversationHistory(current, 2), {
    initialProps: { current: nodes.slice(0, 3) as readonly AiConversationNode[] },
  });
  const firstKey = result.current.nodes[0].key;
  act(() => result.current.saveAnchor({ nodeKey: firstKey, offset: 0, scrollTop: 0, atBottom: false }));
  rerender({ current: nodes });
  expect(result.current.nodes[0].key).toBe(firstKey);
  act(() => result.current.revealOlder());
  expect(result.current.nodes).toEqual(nodes);
  // A programmatic scroll caused by prepending must not immediately undo it.
  act(() => result.current.saveAnchor({ nodeKey: nodes[0].key, offset: 0, scrollTop: 0, atBottom: true }));
  expect(result.current.nodes).toEqual(nodes);
  act(() => result.current.resumeFollowing());
  expect(result.current.nodes).toEqual(nodes.slice(-2));
});

it('preserves older nodes delivered by the external loader', () => {
  const { result, rerender } = renderHook(({ current }) => useConversationHistory(current, 2), {
    initialProps: { current: nodes.slice(-2) as readonly AiConversationNode[] },
  });
  act(() => result.current.revealOlder());
  rerender({ current: nodes });
  expect(result.current.nodes).toEqual(nodes);
});

it('supports turn-aligned pagination, bidirectional tail trimming, and restoring newer nodes', () => {
  const turns: AiConversationNode[] = [];
  for (let turn = 0; turn < 12; turn += 1) {
    turns.push(
      {
        kind: 'userMessage',
        key: `user:t-${turn}`,
        sourceKind: 'agent',
        sessionId: 'sess-bi',
        turnId: `t-${turn}`,
        stepId: null,
        firstSeq: turn * 2,
        lastSeq: turn * 2,
        timestamp: '2026-12-25T00:00:00.000Z',
        messageId: `u-${turn}`,
        content: `Q ${turn}`,
        delivery: 'committed',
      },
      {
        kind: 'assistantMessage',
        key: `assistant:t-${turn}`,
        sourceKind: 'agent',
        sessionId: 'sess-bi',
        turnId: `t-${turn}`,
        stepId: `s-${turn}`,
        firstSeq: turn * 2 + 1,
        lastSeq: turn * 2 + 1,
        timestamp: '2026-12-25T00:00:01.000Z',
        messageId: `a-${turn}`,
        requestId: `r-${turn}`,
        blocks: [{ type: 'text', text: `A ${turn}` }],
        state: 'completed',
      },
    );
  }

  const { result } = renderHook(() =>
    useConversationHistory(turns, 5, undefined, undefined, undefined, undefined, {
      alignToTurn: true,
      maxWindowNodes: 10,
    }),
  );
  // Raw start 24 - 5 = 19 (assistant of turn 9) aligns to userMessage at 18.
  expect(result.current.startIndex).toBe(18);
  expect(result.current.hasNewer).toBe(false);

  // Reveal older twice with allowTrimTail: window stays bounded and trims the tail.
  act(() => result.current.revealOlder({ allowTrimTail: true }));
  expect(result.current.startIndex).toBe(12);
  expect(result.current.hasNewer).toBe(true);
  expect(result.current.endIndex).toBe(22);
  expect(result.current.nodes[0].kind).toBe('userMessage');

  act(() => result.current.revealOlder({ allowTrimTail: true }));
  expect(result.current.startIndex).toBe(6);
  expect(result.current.endIndex).toBe(16);
  expect(result.current.hasNewer).toBe(true);

  // Reveal newer advances endIndex and trims far head when allowed.
  act(() => result.current.revealNewer({ allowTrimHead: true }));
  expect(result.current.endIndex).toBe(21);
  expect(result.current.startIndex).toBe(10);
  expect(result.current.hasNewer).toBe(true);

  // Resuming following resets to the latest turn-aligned page with no trimmed tail.
  act(() => result.current.resumeFollowing());
  expect(result.current.hasNewer).toBe(false);
  expect(result.current.endIndex).toBe(24);
  expect(result.current.startIndex).toBe(18);
});

it('reveals externally prepended older batches one page at a time when bounded windowing is active', () => {
  const turns: AiConversationNode[] = [];
  for (let turn = 0; turn < 12; turn += 1) {
    turns.push(
      {
        kind: 'userMessage',
        key: `user:ext-${turn}`,
        sourceKind: 'agent',
        sessionId: 'sess-ext',
        turnId: `ext-${turn}`,
        stepId: null,
        firstSeq: turn * 2,
        lastSeq: turn * 2,
        timestamp: '2026-12-25T00:00:00.000Z',
        messageId: `u-${turn}`,
        content: `Q ${turn}`,
        delivery: 'committed',
      },
      {
        kind: 'assistantMessage',
        key: `assistant:ext-${turn}`,
        sourceKind: 'agent',
        sessionId: 'sess-ext',
        turnId: `ext-${turn}`,
        stepId: `s-${turn}`,
        firstSeq: turn * 2 + 1,
        lastSeq: turn * 2 + 1,
        timestamp: '2026-12-25T00:00:01.000Z',
        messageId: `a-${turn}`,
        requestId: `r-${turn}`,
        blocks: [{ type: 'text', text: `A ${turn}` }],
        state: 'completed',
      },
    );
  }

  let loaderCalled = 0;
  const { result, rerender } = renderHook(
    ({ current }) =>
      useConversationHistory(current, 4, undefined, undefined, () => { loaderCalled += 1; }, undefined, {
        alignToTurn: true,
        maxWindowNodes: 10,
      }),
    { initialProps: { current: turns.slice(18) as readonly AiConversationNode[] } },
  );
  // Step to index 0 first, then trigger external loadOlder.
  act(() => result.current.revealOlder());
  expect(result.current.startIndex).toBe(0);
  act(() => result.current.revealOlder({ allowTrimTail: true }));
  expect(loaderCalled).toBe(1);

  // External loader prepends 18 nodes at once: only 1 page (4 nodes) is revealed
  // immediately instead of dumping all 24 nodes into DOM.
  rerender({ current: turns });
  expect(result.current.startIndex).toBe(14);
  expect(result.current.endIndex).toBe(24);
  expect(result.current.nodes[0].kind).toBe('userMessage');
});
