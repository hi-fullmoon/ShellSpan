import { expect, it } from 'vitest';
import { createAgentChatProjector, projectAgentChatNodes } from '../conversation-projection';
import type { AiCompactionNode, AiConversationNode } from '../conversation-node';
import type { AgentSessionEvent } from '@/types/agent-session';
import capture from '@/tests/fixtures/compaction-progress.json';
import { projectAgentActivity } from '../agent-session-projection';

const traces = capture as unknown as Record<'completed' | 'failed' | 'cancelled', readonly AgentSessionEvent[]>;
function compactions(nodes: readonly AiConversationNode[]): AiCompactionNode[] {
  return nodes.flatMap(node => node.kind === 'compaction' ? [node]
    : node.kind === 'turnProcess' ? compactions(node.children) : []);
}

it.each(['completed', 'failed', 'cancelled'] as const)('replays real %s progress with its recorded duration', state => {
  const events = traces[state];
  const start = events.findIndex(event => event.type === 'compaction/start');
  const end = events.find(event => event.type === 'compaction/end');
  if (end?.type !== 'compaction/end') throw new Error('Recorded compaction end required');
  const project = createAgentChatProjector();
  for (let length = 1; length <= events.length; length += 1) {
    const prefix = events.slice(0, length);
    expect(project(prefix)).toEqual(projectAgentChatNodes(prefix));
  }
  const active = compactions(projectAgentChatNodes(events.slice(0, start + 1)));
  // Preparation can run before the driver's first running status is committed.
  expect(projectAgentActivity(events.slice(0, start)).status).toBe('idle');
  expect(projectAgentActivity(events.slice(0, start + 1)).status).toBe('running');
  expect(projectAgentActivity(events).status).toBe('idle');
  expect(active).toHaveLength(1);
  expect(active[0]).toMatchObject({ state: 'running', durationMs: null, startedAtUnixMs: events[start].timeUnixMs });
  const settled = compactions(project(events));
  expect(settled).toHaveLength(1);
  expect(settled[0]).toMatchObject({ state, durationMs: end.data.durationMs, compactionId: end.data.compactionId });
  // A paged history window can contain an end without its start. The backend
  // duration remains available, while an unknown start must stay unknown.
  expect(compactions(projectAgentChatNodes([end]))[0]).toMatchObject({ state, durationMs: end.data.durationMs, startedAtUnixMs: null });
});

it('does not infer fast durations from legacy atomic compaction events', () => {
  const events: AgentSessionEvent[] = traces.completed.map(event => {
    if (event.type === 'compaction/start') return { ...event, data: { reason: event.data.reason } };
    if (event.type === 'compaction/end') return { ...event, data: {
      status: event.data.status, surfaceGeneration: event.data.surfaceGeneration,
      replacedThroughSeq: event.data.replacedThroughSeq,
    } };
    return event;
  });
  expect(compactions(projectAgentChatNodes(events))).toEqual([]);
});

it('projects pre- and post-compaction estimated token counts only on completed compactions with both values', () => {
  const events: AgentSessionEvent[] = traces.completed.map(event => event.type === 'compaction/end'
    ? {
        ...event,
        data: {
          ...event.data,
          postCompactionContext: {
            inputTokens: 24_200,
            beforeInputTokens: 180_400,
            contextWindow: 200_000,
          },
        },
      }
    : event);
  const [completed] = compactions(projectAgentChatNodes(events));
  expect(completed).toMatchObject({
    state: 'completed',
    beforeInputTokens: 180_400,
    afterInputTokens: 24_200,
  });

  // Historical completed events without beforeInputTokens omit token range fields.
  const withoutBefore: AgentSessionEvent[] = traces.completed.map(event => event.type === 'compaction/end'
    ? {
        ...event,
        data: {
          ...event.data,
          postCompactionContext: { inputTokens: 24_200, contextWindow: 200_000 },
        },
      }
    : event);
  const [legacy] = compactions(projectAgentChatNodes(withoutBefore));
  expect(legacy.beforeInputTokens).toBeUndefined();
  expect(legacy.afterInputTokens).toBeUndefined();

  // Failed compactions must not project a token range even if malformed data carried one.
  const failedEvents: AgentSessionEvent[] = traces.failed.map(event => event.type === 'compaction/end'
    ? {
        ...event,
        data: {
          ...event.data,
          postCompactionContext: { inputTokens: 24_200, beforeInputTokens: 180_400, contextWindow: 200_000 },
        },
      }
    : event);
  const [failed] = compactions(projectAgentChatNodes(failedEvents));
  expect(failed.beforeInputTokens).toBeUndefined();
  expect(failed.afterInputTokens).toBeUndefined();
});

it('does not attach a Stopped error node when cancelling standalone manual compaction', () => {
  const base = { version: 5 as const, sessionId: 'session-manual' };
  const events: AgentSessionEvent[] = [
    { ...base, seq: 0, timeUnixMs: 1_000, type: 'session/created', data: { taskId: 'session-manual', goal: 'Test', executionSurface: 'direct' } },
    { ...base, seq: 1, timeUnixMs: 1_010, type: 'turn/start', turnId: 'turn-1' },
    { ...base, seq: 2, timeUnixMs: 1_020, type: 'assistant/message', turnId: 'turn-1', stepId: 'step-1', data: {
      messageId: 'msg-1', content: [{ type: 'text', text: 'Done.' }], usage: {}, stopReason: 'stop', interrupted: false,
    } },
    { ...base, seq: 3, timeUnixMs: 1_030, type: 'turn/end', turnId: 'turn-1', data: { reason: 'completed' } },
    { ...base, seq: 4, timeUnixMs: 2_000, type: 'compaction/start', turnId: 'manual-compact-turn-1', stepId: 'manual-compact-step-1', data: {
      reason: 'manualCompact', compactionId: 'cmp-manual-cancel',
    } },
    { ...base, seq: 5, timeUnixMs: 4_000, type: 'compaction/end', turnId: 'manual-compact-turn-1', stepId: 'manual-compact-step-1', data: {
      status: 'cancelled', compactionId: 'cmp-manual-cancel', durationMs: 2_000, replacedThroughSeq: 3, surfaceGeneration: 1, reason: 'cancelled',
    } },
    { ...base, seq: 6, timeUnixMs: 4_010, type: 'agent/status', data: { status: 'idle', reason: 'stoppedByUser' } },
  ];

  const projected = projectAgentChatNodes(events);
  const errors = projected.flatMap(node => (
    node.kind === 'error' ? [node] : node.kind === 'turnProcess' ? node.children.filter(child => child.kind === 'error') : []
  ));
  expect(errors).toEqual([]);
  expect(compactions(projected)).toEqual([
    expect.objectContaining({ compactionId: 'cmp-manual-cancel', state: 'cancelled', durationMs: 2_000 }),
  ]);

  // Also ensure session/ended(cancelled) right after standalone manual compaction
  // does not pollute the compaction turn or the earlier completed turn.
  const endedNodes = projectAgentChatNodes([
    ...events,
    { ...base, seq: 7, timeUnixMs: 4_020, type: 'session/ended', data: { status: 'cancelled', reason: 'stoppedByUser' } },
  ]);
  const endedErrors = endedNodes.flatMap(node => (
    node.kind === 'error' ? [node] : node.kind === 'turnProcess' ? node.children.filter(child => child.kind === 'error') : []
  ));
  expect(endedErrors).toEqual([]);
});
