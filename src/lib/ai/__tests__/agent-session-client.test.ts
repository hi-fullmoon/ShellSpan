import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AgentSessionCommittedClient,
  type AgentSessionStreamState,
  type AgentSessionStreamTransport,
} from '@/lib/ai/agent-session-client';
import { agentSessionSteerFixture, sessionEvent } from '@/tests/fixtures/agent-session';
import { agentSessionView } from '@/lib/ai/agent-session-adapter';
import type {
  AgentSessionEvent,
  AgentSessionSnapshot,
} from '@/types/agent-session';

const clients: AgentSessionCommittedClient[] = [];

function createClient(...args: ConstructorParameters<typeof AgentSessionCommittedClient>) {
  const client = new AgentSessionCommittedClient(...args);
  clients.push(client);
  return client;
}

afterEach(() => {
  for (const client of clients.splice(0)) client.disconnect();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function snapshot(ended = false): AgentSessionSnapshot {
  return {
    header: {
      sessionId: 'session-fixture',
      taskId: 'task-fixture',
      goal: 'test reconnect',
      executionSurface: 'direct',
      createdAtUnixMs: 1,
    },
    status: ended ? 'completed' : 'running',
    ended,
    archived: false,
    eventCount: 0,
    surface: { generation: 0, messages: [] },
    inbox: { nextTurn: [], nextStep: [] },
    task: { evidence: [] },
    recovery: {
      kind: ended ? 'terminal' : 'idle',
      status: 'none',
      summary: 'fixture',
      lastCommittedSeq: 0,
    },
  };
}

function transport(initial: AgentSessionEvent[], ended = false): AgentSessionStreamTransport & {
  publish(event: AgentSessionEvent): void;
  replace(events: AgentSessionEvent[]): void;
} {
  let events = [...initial];
  let listener: ((event: AgentSessionEvent) => void) | undefined;
  return {
    snapshot: async () => snapshot(ended),
    committedEvents: async ({ afterSeq, limit }) => {
      const remaining = events.filter((event) => afterSeq === undefined || event.seq > afterSeq);
      const page = remaining.slice(0, limit);
      return {
        events: page,
        nextCursor: page.length < remaining.length
          ? (page[page.length - 1]?.seq ?? 0) + 1
          : undefined,
      };
    },
    subscribe: async (callback) => {
      listener = callback;
      return () => { listener = undefined; };
    },
    publish: (event) => listener?.(event),
    replace: (value) => { events = [...value]; },
  };
}

const created = sessionEvent(0, {
  type: 'session/created',
  data: { taskId: 'task-fixture', goal: 'test reconnect' },
});

describe('AgentSessionCommittedClient', () => {
  it('can connect after a missing-session probe and releases the failed subscription', async () => {
    const source = transport([created]);
    let exists = false;
    let subscriptions = 0;
    let releases = 0;
    const client = createClient('session-fixture', {
      ...source,
      snapshot: async () => { if (!exists) throw new Error('Agent session was not found'); return snapshot(); },
      subscribe: async listener => {
        subscriptions++;
        const release = await source.subscribe(listener);
        return () => { releases++; release(); };
      },
    });
    await expect(client.connect()).rejects.toThrow('Agent session was not found');
    expect(releases).toBe(1);
    exists = true;
    const connected = await client.connect();
    expect(connected.snapshot).toEqual(snapshot());
    expect(connected.events).toEqual([created]);
    expect(subscriptions).toBe(2);
    client.disconnect();
  });

  it('subscribes before backfill and deduplicates an event observed on both paths', async () => {
    const source = transport([created]);
    const client = createClient('session-fixture', source);
    const connected = await client.connect();
    source.publish(created);
    const state = await client.settled();
    expect(connected.events).toEqual([created]);
    expect(state.events).toEqual([created]);
  });

  it('fills a live sequence gap with afterSeq before publishing the later event', async () => {
    const running = sessionEvent(1, {
      type: 'agent/status',
      data: { status: 'running' },
    });
    const turn = sessionEvent(2, { type: 'turn/start', turnId: 'turn-1' });
    const source = transport([created]);
    const client = createClient('session-fixture', source);
    await client.connect();
    source.replace([created, running, turn]);
    source.publish(turn);
    expect((await client.settled()).events.map((event) => event.seq)).toEqual([0, 1, 2]);
  });

  it('coalesces a burst of live stream chunks into one published state', async () => {
    const source = transport([created]);
    const client = createClient('session-fixture', source);
    const published: AgentSessionStreamState[] = [];
    client.onChange((state) => published.push(state));
    await client.connect();
    published.length = 0;

    for (let seq = 1; seq <= 3; seq += 1) {
      source.publish(sessionEvent(seq, {
        type: 'assistant/chunk',
        turnId: 'turn-1',
        stepId: 'step-1',
        data: { requestId: 'request-1', textDelta: `chunk-${seq}` },
      }));
    }

    await client.settled();
    expect(published).toHaveLength(1);
    expect(published[0]?.lastCommittedSeq).toBe(3);
  });

  it('publishes pending state when background animation frames are paused', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const source = transport([created]);
    const client = createClient('session-fixture', source);
    const published: AgentSessionStreamState[] = [];
    client.onChange((state) => published.push(state));
    try {
      await client.connect();
      published.length = 0;
      source.publish(sessionEvent(1, {
        type: 'agent/status',
        data: { status: 'running' },
      }));

      await vi.advanceTimersByTimeAsync(50);
      expect(published).toHaveLength(1);
      expect(published[0]?.lastCommittedSeq).toBe(1);
    } finally {
      client.disconnect();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('falls back to snapshot plus full replay when incremental backfill stays gapped', async () => {
    const running = sessionEvent(1, {
      type: 'agent/status',
      data: { status: 'running' },
    });
    const turn = sessionEvent(2, { type: 'turn/start', turnId: 'turn-1' });
    let listener: ((event: AgentSessionEvent) => void) | undefined;
    let snapshots = 0;
    const source: AgentSessionStreamTransport = {
      snapshot: async () => {
        snapshots += 1;
        return snapshot();
      },
      committedEvents: async ({ afterSeq }) => ({
        events: afterSeq === undefined
          ? (snapshots === 1 ? [created] : [created, running, turn])
          : [turn],
      }),
      subscribe: async (callback) => {
        listener = callback;
        return () => { listener = undefined; };
      },
    };
    const client = createClient('session-fixture', source);
    await client.connect();
    listener?.(turn);
    const state = await client.settled();
    expect(snapshots).toBe(2);
    expect(state.events.map((event) => event.seq)).toEqual([0, 1, 2]);
  });

  it('reconnects from the last committed sequence without replaying terminal semantics', async () => {
    const ended = sessionEvent(1, {
      type: 'session/ended',
      data: { status: 'completed' },
    });
    const source = transport([created]);
    const client = createClient('session-fixture', source);
    await client.connect();
    source.replace([created, ended]);
    await client.reconnect();
    const state = await client.settled();
    expect(state.events.map((event) => event.seq)).toEqual([0, 1]);
    expect(state.hasTerminalEvent).toBe(true);
  });

  it('starts a fresh connection when reconnect is called while connect is still in flight', async () => {
    const ended = sessionEvent(1, {
      type: 'session/ended',
      data: { status: 'completed' },
    });
    const source = transport([created]);
    let resolveFirstSnapshot!: () => void;
    const firstSnapshotGate = new Promise<void>((resolve) => { resolveFirstSnapshot = resolve; });
    const originalSnapshot = source.snapshot.bind(source);
    let snapshotCalls = 0;
    vi.spyOn(source, 'snapshot').mockImplementation(async (sessionId) => {
      snapshotCalls += 1;
      const callNumber = snapshotCalls;
      if (callNumber === 1) await firstSnapshotGate;
      return originalSnapshot(sessionId);
    });
    const client = createClient('session-fixture', source);
    const initialConnect = client.connect().catch(() => undefined);
    await expect.poll(() => snapshotCalls).toBe(1);
    source.replace([created, ended]);
    const reconnected = await client.reconnect();
    resolveFirstSnapshot();
    await initialConnect;
    expect(snapshotCalls).toBe(2);
    expect(reconnected.events.map((event) => event.seq)).toEqual([0, 1]);
    expect(reconnected.hasTerminalEvent).toBe(true);
  });

  it('does not invent a terminal event from an ended snapshot', async () => {
    const source = transport([created], true);
    const client = createClient('session-fixture', source);
    const state = await client.connect();
    expect(state.snapshot?.ended).toBe(true);
    expect(state.hasTerminalEvent).toBe(false);
  });

  it('recovers a missing final event and a later resume without another live event', async () => {
    vi.useFakeTimers();
    const source = transport([created]);
    const client = createClient('session-fixture', source);
    await client.connect();
    const ended = sessionEvent(1, { type: 'session/ended', data: { status: 'completed' } });
    source.replace([created, ended]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await client.settled()).toMatchObject({ lastCommittedSeq: 1, hasTerminalEvent: true });
    expect(client.state().syncError).toBeUndefined();
    expect(client.state().syncRecovery).toBeUndefined();

    const resumed = sessionEvent(2, { type: 'session/resumed' });
    source.replace([created, ended, resumed]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await client.settled()).toMatchObject({ lastCommittedSeq: 2, hasTerminalEvent: false });
  });

  it('recovers a missing approval and leaves unchanged publications alone', async () => {
    vi.useFakeTimers();
    const source = transport([created]);
    const reads = vi.spyOn(source, 'committedEvents');
    const client = createClient('session-fixture', source);
    const publish = vi.fn();
    client.onChange(publish);
    await client.connect();
    publish.mockClear();
    const before = client.state().events;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(client.state().events).toBe(before);
    expect(publish).not.toHaveBeenCalled();

    const approval = sessionEvent(1, { type: 'tool/approval', turnId: 'turn', stepId: 'step',
      data: { requestId: 'request', callId: 'call', approvalId: 'approval', status: 'requested' } });
    source.replace([created, approval]);
    await vi.advanceTimersByTimeAsync(5_050);
    expect(publish).toHaveBeenCalledOnce();
    expect(client.state().events).toEqual([created, approval]);
  });

  it('keeps the short reconciliation cadence while a session is active', async () => {
    vi.useFakeTimers();
    const source = transport([created]);
    const reads = vi.spyOn(source, 'committedEvents');
    const client = createClient('session-fixture', source);
    await client.connect();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(reads).toHaveBeenCalledTimes(4);
  });

  it('backs off reconciliation for an ended session and restores it on live activity', async () => {
    vi.useFakeTimers();
    const ended = sessionEvent(1, { type: 'session/ended', data: { status: 'completed' } });
    const source = transport([created, ended], true);
    const reads = vi.spyOn(source, 'committedEvents');
    const client = createClient('session-fixture', source);
    expect(await client.connect()).toMatchObject({ hasTerminalEvent: true });
    expect(reads).toHaveBeenCalledTimes(1);

    // Quiet checks on an ended session double: 5s, 10s, 20s, 40s, then cap at 60s.
    for (const [delay, total] of [[5_000, 2], [10_000, 3], [20_000, 4], [40_000, 5], [60_000, 6], [60_000, 7]]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(reads).toHaveBeenCalledTimes(total - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(reads).toHaveBeenCalledTimes(total);
    }

    const resumed = sessionEvent(2, { type: 'session/resumed' });
    source.replace([created, ended, resumed]);
    source.publish(resumed);
    expect(await client.settled()).toMatchObject({ lastCommittedSeq: 2, hasTerminalEvent: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads).toHaveBeenCalledTimes(8);
  });

  it.each(['idle', 'ended'] as const)('publishes a storage fault and clears it at durable %s', async (settlement) => {
    vi.useFakeTimers();
    const status = sessionEvent(1, { type: 'agent/status', data: { status: 'running' } });
    const chunk = sessionEvent(2, { turnId: 'turn', stepId: 'step', type: 'assistant/chunk',
      data: { requestId: 'request', textDelta: 'Saved response' } });
    const source = transport([created, status, chunk]);
    let storageFaultAtSeq: number | undefined;
    const client = createClient('session-fixture', {
      ...source,
      committedEvents: async request => ({ ...await source.committedEvents(request), storageFaultAtSeq }),
    });
    const published: AgentSessionStreamState[] = [];
    client.onChange(state => published.push(state));
    await client.connect();
    storageFaultAtSeq = chunk.seq;
    await vi.advanceTimersByTimeAsync(5_050);
    expect(published).toHaveLength(2);
    const fault = published[published.length - 1]!;
    expect(fault).toMatchObject({ storageFaultAtSeq: 2, lastCommittedSeq: 2, hasTerminalEvent: false });
    expect(fault.events).toBe(published[0]?.events);
    const view = agentSessionView(fault);
    expect(view).toMatchObject({ status: 'failed', storageFaultAtSeq: 2, snapshot: { value: { ended: false } } });
    expect(view.nodes.find(node => node.kind === 'assistantMessage')).toMatchObject({ state: 'interrupted' });

    const ended = settlement === 'ended';
    const settled = ended
      ? sessionEvent(3, { type: 'session/ended', data: { status: 'failed', reason: 'journalWriteFailed' } })
      : sessionEvent(3, { type: 'agent/status', data: { status: 'idle', reason: 'stoppedByUser' } });
    storageFaultAtSeq = undefined;
    source.replace([created, status, chunk, settled]);
    source.publish(settled);
    expect(await client.settled()).toMatchObject({ lastCommittedSeq: 3, hasTerminalEvent: ended });
    expect(client.state().storageFaultAtSeq).toBeUndefined();
  });

  it('reconciles on foreground return and unregisters timers and listeners on disconnect', async () => {
    vi.useFakeTimers();
    const source = transport([created]);
    const reads = vi.spyOn(source, 'committedEvents');
    const client = createClient('session-fixture', source);
    await client.connect();
    const ended = sessionEvent(1, { type: 'session/ended', data: { status: 'completed' } });
    source.replace([created, ended]);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await client.settled();
    expect(reads).toHaveBeenCalledTimes(1);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    expect((await client.settled()).hasTerminalEvent).toBe(true);
    expect(reads).toHaveBeenCalledTimes(2);

    client.disconnect();
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('coalesces automatic reconciliation and lets a manual retry replace it', async () => {
    vi.useFakeTimers();
    const source = transport([created]);
    const client = createClient('session-fixture', source);
    await client.connect();
    let resolvePage!: (page: Awaited<ReturnType<AgentSessionStreamTransport['committedEvents']>>) => void;
    const reads = vi.spyOn(source, 'committedEvents').mockImplementationOnce(() => new Promise(resolve => { resolvePage = resolve; }));
    await vi.advanceTimersByTimeAsync(5_000);
    window.dispatchEvent(new Event('focus'));
    expect(reads).toHaveBeenCalledOnce();
    await client.retrySync();
    expect(reads).toHaveBeenCalledTimes(2);
    const before = client.state().events;
    resolvePage({ events: [sessionEvent(1, { type: 'session/ended', data: { status: 'completed' } })] });
    await client.settled();
    expect(client.state().events).toBe(before);
    expect(client.state().hasTerminalEvent).toBe(false);
  });

  it('releases live events queued behind an unresponsive backfill', async () => {
    vi.useFakeTimers();
    const source = transport([created]);
    const client = createClient('session-fixture', source);
    await client.connect();
    vi.spyOn(source, 'committedEvents').mockImplementationOnce(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(5_000);
    const ended = sessionEvent(1, { type: 'session/ended', data: { status: 'completed' } });
    source.replace([created, ended]);
    source.publish(ended);
    expect(client.state().hasTerminalEvent).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await client.settled()).toMatchObject({ lastCommittedSeq: 1, hasTerminalEvent: true });
  });

  it('uses recovery backoff after reconciliation fails and preserves visible events', async () => {
    vi.useFakeTimers();
    const source = transport([created]);
    const client = createClient('session-fixture', source);
    await client.connect();
    const before = client.state().events;
    const reads = vi.spyOn(source, 'committedEvents').mockRejectedValue(new Error('storage unavailable'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.state().syncError?.message).toBe('storage unavailable');
    expect(client.state().events).toBe(before);
    expect(reads).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(reads).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(reads).toHaveBeenCalledTimes(6);
    const ended = sessionEvent(1, { type: 'session/ended', data: { status: 'completed' } });
    reads.mockResolvedValue({ events: [ended] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await client.settled()).toMatchObject({ lastCommittedSeq: 1, hasTerminalEvent: true });
    expect(client.state().syncError).toBeUndefined();
  });

  it('rejects a live pre-v4 envelope without appending it', async () => {
    const source = transport([created]);
    const client = createClient('session-fixture', source);
    await client.connect();
    source.publish({ ...created, seq: 1, version: 3 } as unknown as AgentSessionEvent);
    await expect(client.settled()).rejects.toThrow(
      'Committed Agent event has an incompatible identity or version',
    );
    expect(client.state().events).toEqual([created]);
  });
});


it('parses a live steer mutation after filling a sequence gap, and reproduces it on cold replay', async () => {
  const source = transport([...agentSessionSteerFixture.slice(0, 5)]);
  const client = createClient('session-fixture', source);
  await client.connect();
  source.replace([...agentSessionSteerFixture]);
  source.publish(agentSessionSteerFixture[10]);
  expect((await client.settled()).events).toEqual(agentSessionSteerFixture);
  client.disconnect();
  const cold = createClient('session-fixture', source);
  expect((await cold.connect()).events).toEqual(agentSessionSteerFixture);
  cold.disconnect();
});

it.each([
  { itemId: '', previousRevision: 1, clientOperationId: 'operation' },
  { itemId: 'item', previousRevision: 0, clientOperationId: 'operation' },
  { itemId: 'item', previousRevision: 1, clientOperationId: '' },
])('rejects malformed steer event data without appending it: %j', async (data) => {
  const source = transport([created]);
  const client = createClient('session-fixture', source);
  await client.connect();
  source.publish(sessionEvent(1, { type: 'agent/inbox/item_steered', data }));
  await expect(client.settled()).rejects.toThrow('invalid mutation identity');
  expect(client.state().events).toEqual([created]);
  client.disconnect();
});

it('serializes concurrent reconnect calls instead of aborting earlier callers', async () => {
  const source = transport([created]);
  let resolveFirstSnapshot!: () => void;
  const firstSnapshotGate = new Promise<void>((resolve) => {
    resolveFirstSnapshot = resolve;
  });
  let calls = 0;
  const client = createClient('session-fixture', {
    ...source,
    snapshot: async (sessionId) => {
      calls += 1;
      if (calls === 2) {
        await firstSnapshotGate;
      }
      return source.snapshot(sessionId);
    },
  });
  await client.connect();

  const first = client.reconnect();
  const second = client.reconnect();
  resolveFirstSnapshot();

  const [firstState, secondState] = await Promise.all([first, second]);
  expect(firstState.lastCommittedSeq).toBe(0);
  expect(secondState.lastCommittedSeq).toBe(0);
  expect(calls).toBe(3);
  client.disconnect();
});

it('loads a large session from its tail page, ingests live events, and prepends older pages on demand', async () => {
  const total = 1_500;
  const allEvents: AgentSessionEvent[] = [created];
  for (let seq = 1; seq < total; seq += 1) {
    allEvents.push(sessionEvent(seq, {
      turnId: `turn-${Math.floor(seq / 10)}`,
      type: 'turn/start',
    }));
  }
  const calls: Array<{ afterSeq?: number; beforeSeq?: number; tail?: boolean; limit: number }> = [];
  let listener: ((event: AgentSessionEvent) => void) | undefined;
  const client = createClient('session-fixture', {
    snapshot: async () => ({ ...snapshot(false), eventCount: allEvents.length }),
    committedEvents: async (request) => {
      calls.push({ afterSeq: request.afterSeq, beforeSeq: request.beforeSeq, tail: request.tail, limit: request.limit });
      if (request.tail) {
        const start = Math.max(0, allEvents.length - request.limit);
        return {
          events: allEvents.slice(start),
          prevCursor: start > 0 ? start : undefined,
        };
      }
      if (request.beforeSeq !== undefined) {
        const end = request.beforeSeq;
        const start = Math.max(0, end - request.limit);
        return {
          events: allEvents.slice(start, end),
          prevCursor: start > 0 ? start : undefined,
        };
      }
      const start = request.afterSeq === undefined ? 0 : request.afterSeq + 1;
      const page = allEvents.slice(start, start + request.limit);
      return {
        events: page,
        nextCursor: start + page.length < allEvents.length ? start + page.length : undefined,
      };
    },
    subscribe: async (callback) => {
      listener = callback;
      return () => { listener = undefined; };
    },
  });

  const initial = await client.connect();
  expect(calls[0]?.tail).toBe(true);
  expect(initial.hasOlderEvents).toBe(true);
  expect(initial.events[0]?.seq).toBe(total - 1_024);
  expect(initial.lastCommittedSeq).toBe(total - 1);

  const liveEvent = sessionEvent(total, { turnId: 'turn-live', type: 'turn/start' });
  allEvents.push(liveEvent);
  listener?.(liveEvent);
  const afterLive = await client.settled();
  expect(afterLive.lastCommittedSeq).toBe(total);
  expect(afterLive.hasOlderEvents).toBe(true);

  const loaded = await client.loadOlder();
  expect(calls.some((call) => call.beforeSeq === total - 1_024)).toBe(true);
  expect(loaded.hasOlderEvents).toBe(false);
  expect(loaded.events[0]?.seq).toBe(0);
  expect(loaded.events.length).toBe(total + 1);
  expect(loaded.lastCommittedSeq).toBe(total);
  client.disconnect();
});

it('keeps the live stream healthy when loadOlder fails transiently', async () => {
  const total = 1_200;
  const allEvents: AgentSessionEvent[] = [created];
  for (let seq = 1; seq < total; seq += 1) {
    allEvents.push(sessionEvent(seq, { turnId: `turn-${seq}`, type: 'turn/start' }));
  }
  let listener: ((event: AgentSessionEvent) => void) | undefined;
  const client = createClient('session-fixture', {
    snapshot: async () => ({ ...snapshot(false), eventCount: allEvents.length }),
    committedEvents: async (request) => {
      if (request.tail) {
        const start = allEvents.length - request.limit;
        return { events: allEvents.slice(start), prevCursor: start };
      }
      if (request.beforeSeq !== undefined) {
        throw new Error('temporary older-page read failure');
      }
      return { events: [] };
    },
    subscribe: async (callback) => {
      listener = callback;
      return () => { listener = undefined; };
    },
  });

  await client.connect();
  await expect(client.loadOlder()).rejects.toThrow('temporary older-page read failure');
  expect(client.state().syncError).toBeUndefined();

  const liveEvent = sessionEvent(total, { turnId: 'turn-live', type: 'turn/start' });
  allEvents.push(liveEvent);
  listener?.(liveEvent);
  const afterLive = await client.settled();
  expect(afterLive.lastCommittedSeq).toBe(total);
  expect(afterLive.syncError).toBeUndefined();
  client.disconnect();
});
