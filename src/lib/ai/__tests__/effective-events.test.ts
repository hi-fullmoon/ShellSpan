import { describe, expect, it } from 'vitest';
import type { AgentSessionEvent } from '@/types/agent-session';
import { selectEffectiveEvents } from '../effective-events';
import { createAgentChatProjector } from '../conversation-projection';
import { projectContextUsage } from '../context-usage';
import { projectAgentActivity } from '../agent-session-projection';

function ev(seq: number, event: Record<string, unknown>): AgentSessionEvent {
  return {
    version: 5,
    sessionId: 'sess-rw',
    seq,
    timeUnixMs: 1_797_678_000_000 + seq * 1_000,
    ...event,
  } as unknown as AgentSessionEvent;
}

const baseEvents = (): AgentSessionEvent[] => [
  ev(0, { type: 'session/created', data: { taskId: 't-1', goal: 'test', executionSurface: 'direct' } }),
  ev(1, { type: 'agent/created', data: { agentId: 'a-1' } }),
  ev(2, { type: 'turn/start', turnId: 'turn-1' }),
  ev(3, { type: 'step/start', turnId: 'turn-1', stepId: 'step-1' }),
  ev(4, { type: 'user/message', turnId: 'turn-1', stepId: 'step-1', data: { message: { messageId: 'm-1', content: 'first', source: { kind: 'user', label: 'User', producerId: 'user' } } } }),
  ev(5, { type: 'request/context', turnId: 'turn-1', stepId: 'step-1', data: { requestId: 'r-1', inputTokens: 1_000, contextWindow: 100_000, surfaceGeneration: 0 } }),
  ev(6, { type: 'request/usage', turnId: 'turn-1', stepId: 'step-1', data: { requestId: 'r-1', finishReason: 'endTurn', usage: { uncachedInputTokens: 1_200, cacheReadTokens: 0, outputTokens: 100 } } }),
  ev(7, { type: 'assistant/message', turnId: 'turn-1', stepId: 'step-1', data: { messageId: 'a-m1', content: [{ type: 'text', text: 'reply 1' }], stopReason: 'endTurn', interrupted: false } }),
  ev(8, { type: 'step/end', turnId: 'turn-1', stepId: 'step-1', data: { reason: 'completed' } }),
  ev(9, { type: 'turn/end', turnId: 'turn-1', data: { reason: 'completed' } }),
  ev(10, { type: 'session/permission_changed', data: { mode: 'scopedAutopilot' } }),
  ev(11, { type: 'turn/start', turnId: 'turn-2' }),
  ev(12, { type: 'step/start', turnId: 'turn-2', stepId: 'step-2' }),
  ev(13, { type: 'user/message', turnId: 'turn-2', stepId: 'step-2', data: { message: { messageId: 'm-2', content: 'second', source: { kind: 'user', label: 'User', producerId: 'user' } } } }),
  ev(14, { type: 'request/context', turnId: 'turn-2', stepId: 'step-2', data: { requestId: 'r-2', inputTokens: 5_000, contextWindow: 100_000, surfaceGeneration: 0 } }),
  ev(15, { type: 'request/usage', turnId: 'turn-2', stepId: 'step-2', data: { requestId: 'r-2', finishReason: 'endTurn', usage: { uncachedInputTokens: 5_500, cacheReadTokens: 0, outputTokens: 200 } } }),
  ev(16, { type: 'assistant/message', turnId: 'turn-2', stepId: 'step-2', data: { messageId: 'a-m2', content: [{ type: 'text', text: 'reply 2' }], stopReason: 'endTurn', interrupted: false } }),
  ev(17, { type: 'step/end', turnId: 'turn-2', stepId: 'step-2', data: { reason: 'completed' } }),
  ev(18, { type: 'turn/end', turnId: 'turn-2', data: { reason: 'completed' } }),
];

describe('session rewind effective timeline', () => {
  it('masks rewound turns while preserving session-level config and raw audit history', () => {
    const events = baseEvents();
    const projector = createAgentChatProjector();
    const before = projector(events);
    expect(before.filter(node => node.kind === 'userMessage')).toHaveLength(2);
    expect(projectContextUsage(events)).toMatchObject({ usedTokens: 5_500, source: 'reported' });

    const rewound = [
      ...events,
      ev(19, {
        type: 'session/rewound',
        data: {
          rewindId: 'rw-1',
          keepThroughSeq: 10,
          targetMessageSeq: 13,
          targetMessageId: 'm-2',
          targetTurnId: 'turn-2',
          surfaceGeneration: 1,
        },
      }),
    ];

    const effective = selectEffectiveEvents(rewound);
    expect(effective.some(item => item.type === 'session/permission_changed')).toBe(true);
    expect(effective.some(item => item.type === 'user/message' && item.data.message.messageId === 'm-2')).toBe(false);

    // Incremental projector must reset cleanly on appended session/rewound.
    const after = projector(rewound);
    const users = after.filter(node => node.kind === 'userMessage');
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ messageId: 'm-1' });

    // Stale provider usage from turn-2 must be discarded once generation advances.
    const usage = projectContextUsage(rewound);
    expect(usage).toMatchObject({ source: 'pending', usedTokens: null });

    // Raw audit activity keeps the session/rewound entry.
    const activity = projectAgentActivity(rewound);
    expect(activity.nodes.some(node => node.label === 'session/rewound')).toBe(true);
  });

  it('supports appending new turns after a rewind incrementally', () => {
    const rewound = [
      ...baseEvents(),
      ev(19, {
        type: 'session/rewound',
        data: {
          rewindId: 'rw-2',
          keepThroughSeq: 10,
          targetMessageSeq: 13,
          targetMessageId: 'm-2',
          targetTurnId: 'turn-2',
          surfaceGeneration: 1,
        },
      }),
    ];
    const projector = createAgentChatProjector();
    expect(projector(rewound).filter(node => node.kind === 'userMessage')).toHaveLength(1);

    const next = [
      ...rewound,
      ev(20, { type: 'turn/start', turnId: 'turn-3' }),
      ev(21, { type: 'step/start', turnId: 'turn-3', stepId: 'step-3' }),
      ev(22, { type: 'user/message', turnId: 'turn-3', stepId: 'step-3', data: { message: { messageId: 'm-3', content: 'third', source: { kind: 'user', label: 'User', producerId: 'user' } } } }),
    ];
    const projected = projector(next).filter(node => node.kind === 'userMessage');
    expect(projected.map(node => node.kind === 'userMessage' ? node.messageId : '')).toEqual(['m-1', 'm-3']);
  });
});
