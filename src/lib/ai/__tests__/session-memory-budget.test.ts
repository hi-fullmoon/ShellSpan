import { describe, expect, it, vi } from 'vitest';
import {
  AGENT_SESSION_EVENT_VERSION,
  type AgentSessionEvent,
  type AgentSessionSnapshot,
} from '@/types/agent-session';
import { CommittedEventBuffer, estimateAgentEventBytes } from '../committed-event-buffer';
import { createAgentSessionAdapter } from '../agent-session-adapter';
import type { AgentSessionStreamState } from '../agent-session-client';

function makeEvent(sessionId: string, seq: number, text: string): AgentSessionEvent {
  return {
    version: AGENT_SESSION_EVENT_VERSION,
    sessionId,
    seq,
    timeUnixMs: 1_700_000_000_000 + seq,
    turnId: `turn-${seq}`,
    type: 'assistant/message',
    data: {
      messageId: `msg-${seq}`,
      content: [{ type: 'text', text }],
    },
  } as unknown as AgentSessionEvent;
}

function makeSnapshot(sessionId: string, eventCount: number): AgentSessionSnapshot {
  return {
    header: {
      sessionId,
      createdAtUnixMs: 1_700_000_000_000,
      goal: 'test goal',
      target: { targetId: 'workbench-ai', kind: 'local', label: 'Local' },
    },
    status: 'idle',
    ended: false,
    archived: false,
    eventCount,
    surface: { messages: [] },
    task: {},
    recovery: { status: 'none' },
  } as unknown as AgentSessionSnapshot;
}

describe('CommittedEventBuffer estimatedBytes', () => {
  it('tracks incremental byte size on append, prepend, and clear', () => {
    const buffer = new CommittedEventBuffer();
    expect(buffer.estimatedBytes).toBe(0);

    const e2 = makeEvent('s1', 2, 'a'.repeat(1_000));
    buffer.append(e2);
    const bytesAfterAppend = buffer.estimatedBytes;
    expect(bytesAfterAppend).toBeGreaterThanOrEqual(2_000);
    expect(bytesAfterAppend).toBe(estimateAgentEventBytes(e2));

    const e0 = makeEvent('s1', 0, 'b'.repeat(500));
    const e1 = makeEvent('s1', 1, 'c'.repeat(500));
    buffer.prepend([e0, e1]);
    expect(buffer.estimatedBytes).toBe(
      estimateAgentEventBytes(e0) + estimateAgentEventBytes(e1) + estimateAgentEventBytes(e2),
    );

    buffer.clear();
    expect(buffer.estimatedBytes).toBe(0);
    expect(buffer.length).toBe(0);
  });
});

describe('createAgentSessionAdapter memory budget & stats', () => {
  function createFakeClientFactory(payloadBytesPerSession: Record<string, number>) {
    const disconnected: string[] = [];
    const client = (sessionId: string) => {
      const charCount = Math.max(1, Math.floor((payloadBytesPerSession[sessionId] ?? 1024) / 2));
      const events = [makeEvent(sessionId, 0, 'x'.repeat(charCount))];
      const buffer = new CommittedEventBuffer();
      buffer.append(events[0]);
      const streamState: AgentSessionStreamState = {
        snapshot: makeSnapshot(sessionId, 1),
        events: buffer.snapshot(),
        lastCommittedSeq: 0,
        hasOlderEvents: false,
        hasTerminalEvent: false,
      };
      return {
        get eventCount() { return buffer.length; },
        get estimatedBytes() { return buffer.estimatedBytes; },
        state: () => streamState,
        onChange: () => () => undefined,
        connect: async () => streamState,
        reconnect: async () => streamState,
        disconnect: () => { disconnected.push(sessionId); },
      };
    };
    return { client, disconnected };
  }

  function makeAdapter(payloadBytesPerSession: Record<string, number>) {
    const fake = createFakeClientFactory(payloadBytesPerSession);
    const noop = vi.fn(async () => ({})) as never;
    const adapter = createAgentSessionAdapter({
      createSession: noop,
      start: noop,
      answerQuestion: noop,
      followup: noop,
      steer: noop,
      stop: noop,
      sendChildInput: noop,
      cancelChild: noop,
      approve: noop,
      reject: noop,
      archive: noop,
      delete: noop,
      list: noop,
      mutateInbox: noop,
      rename: noop,
      loadArtifact: noop,
      client: fake.client,
    });
    return { adapter, disconnected: fake.disconnected };
  }

  it('evicts oldest idle sessions when estimated byte budget exceeds 32 MiB even with <= 3 sessions', async () => {
    const MIB = 1024 * 1024;
    const { adapter, disconnected } = makeAdapter({
      'heavy-1': 20 * MIB,
      'heavy-2': 20 * MIB,
    });

    await adapter.open('heavy-1');
    expect(adapter.getMemoryStats?.().idleSessions).toBe(1);

    // Opening heavy-2 brings total idle bytes to ~40 MiB (> 32 MiB), so heavy-1 is evicted.
    await adapter.open('heavy-2');
    expect(disconnected).toEqual(['heavy-1']);
    const stats = adapter.getMemoryStats?.();
    expect(stats?.totalSessions).toBe(1);
    expect(stats?.idleSessions).toBe(1);
    expect(stats?.estimatedEventBytes).toBeGreaterThanOrEqual(20 * MIB);

    adapter.dispose();
  });

  it('keeps active subscribed sessions intact while trimToBudget evicts idle ones', async () => {
    const MIB = 1024 * 1024;
    const { adapter, disconnected } = makeAdapter({
      'active-1': 12 * MIB,
      'idle-1': 10 * MIB,
    });

    const unsub = adapter.subscribe('active-1', () => undefined);
    await adapter.open('active-1');
    await adapter.open('idle-1');

    expect(adapter.getMemoryStats?.()).toMatchObject({
      totalSessions: 2,
      activeSessions: 1,
      idleSessions: 1,
    });

    // Tightening idle budget to 8 MiB evicts idle-1 but keeps active-1.
    const evicted = adapter.trimToBudget?.({ maxIdleBytes: 8 * MIB });
    expect(evicted).toBe(1);
    expect(disconnected).toEqual(['idle-1']);
    expect(adapter.getMemoryStats?.().activeSessions).toBe(1);

    // After unsubscribing active-1, tightening idle budget can evict it too.
    unsub();
    expect(adapter.trimToBudget?.({ maxIdleBytes: 8 * MIB })).toBe(1);
    expect(disconnected).toEqual(['idle-1', 'active-1']);
    expect(adapter.getMemoryStats?.().totalSessions).toBe(0);

    adapter.dispose();
  });
});
