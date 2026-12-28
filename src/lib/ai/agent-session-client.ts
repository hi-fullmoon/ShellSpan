import {
  invokeGetAgentRuntimeSession,
  invokeGetCommittedAgentRuntimeEvents,
  subscribeAgentRuntimeSessionEvents,
} from '@/lib/ipc/tauri';
import { CommittedEventBuffer } from './committed-event-buffer';
import { withOperationDeadline } from './mutation-acknowledgement';
import type { AiSessionSyncRecovery } from './session-adapter';
import {
  isSupportedAgentSessionEventVersion,
  type AgentCommittedEventsRequest,
  type AgentSessionEvent,
  type AgentSessionEventPage,
  type AgentSessionSnapshot,
} from '@/types/agent-session';

const PAGE_SIZE = 1_024;
const RECOVERY_DELAY_MS = 1_000;
const MAX_RECOVERY_DELAY_MS = 30_000;
const RECONCILIATION_DELAY_MS = 5_000;
const MAX_RECONCILIATION_DELAY_MS = 60_000;
const TRANSPORT_TIMEOUT_MS = 5_000;

function readTransport<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
  disposeLate?: (result: T) => void,
): Promise<T> {
  return withOperationDeadline(TRANSPORT_TIMEOUT_MS, () => new Error('Agent session IPC timed out'), async deadline => {
    signal.throwIfAborted();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const pending = read();
    try {
      const result = await Promise.race([pending, aborted]);
      if (signal.aborted || deadline.aborted) disposeLate?.(result);
      signal.throwIfAborted();
      deadline.throwIfAborted();
      return result;
    } catch (error) {
      if (disposeLate && (signal.aborted || deadline.aborted)) {
        void pending.then(disposeLate).catch(() => undefined);
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  });
}

export interface AgentSessionStreamTransport {
  readonly snapshot: (sessionId: string) => Promise<AgentSessionSnapshot>;
  readonly committedEvents: (
    request: AgentCommittedEventsRequest,
    options?: { readonly logLifecycle?: boolean },
  ) => Promise<AgentSessionEventPage>;
  readonly subscribe: (
    listener: (event: AgentSessionEvent) => void,
    sessionId?: string,
  ) => Promise<() => void>;
}

export interface AgentSessionStreamState {
  readonly snapshot?: AgentSessionSnapshot;
  readonly events: readonly AgentSessionEvent[];
  readonly lastCommittedSeq?: number;
  readonly hasOlderEvents?: boolean;
  readonly hasTerminalEvent: boolean;
  readonly storageFaultAtSeq?: number;
  readonly syncError?: Error;
  readonly syncRecovery?: AiSessionSyncRecovery;
}

const defaultTransport: AgentSessionStreamTransport = {
  snapshot: (sessionId) => invokeGetAgentRuntimeSession({ sessionId }),
  committedEvents: invokeGetCommittedAgentRuntimeEvents,
  subscribe: (listener, sessionId) => subscribeAgentRuntimeSessionEvents(sessionId ?? '', listener),
};

/**
 * Subscribe-first client for the committed Agent Runtime stream. It treats sequence
 * numbers as the only ordering authority, backfills every gap with afterSeq,
 * and never derives a terminal event from a snapshot alone.
 */
export class AgentSessionCommittedClient {
  private events = new CommittedEventBuffer();
  private readonly listeners = new Set<(state: AgentSessionStreamState) => void>();
  private snapshotValue?: AgentSessionSnapshot;
  private hasTerminalEventValue = false;
  private unlisten?: () => void;
  private work = Promise.resolve();
  private buffering = false;
  private buffered: AgentSessionEvent[] = [];
  private emitPending = false;
  private cancelScheduledEmit?: () => void;
  private connection?: AbortController;
  private connecting?: Promise<AgentSessionStreamState>;
  private syncError?: Error;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private recoveryDelay = RECOVERY_DELAY_MS;
  private requiredSeq = -1;
  private lastSyncedAt?: number;
  private syncRecovery?: AiSessionSyncRecovery;
  private recoveryWork?: Promise<void>;
  private reconciliationTimer?: ReturnType<typeof setTimeout>;
  private reconciliationDelay = RECONCILIATION_DELAY_MS;
  private stopForegroundSync?: () => void;
  private childSnapshotSeq = -1;
  private storageFaultAtSeq?: number;

  constructor(
    private readonly sessionId: string,
    private readonly transport: AgentSessionStreamTransport = defaultTransport,
  ) {}

  get eventCount(): number {
    return this.events.length;
  }

  get estimatedBytes(): number {
    return this.events.estimatedBytes;
  }

  state(): AgentSessionStreamState {
    const last = this.events.last;
    const first = this.events.first;
    return {
      snapshot: this.snapshotValue,
      events: this.events.snapshot(),
      lastCommittedSeq: last?.seq,
      hasOlderEvents: first !== undefined && first.seq > 0,
      hasTerminalEvent: this.hasTerminalEventValue,
      storageFaultAtSeq: this.storageFaultAtSeq,
      syncError: this.syncError,
      syncRecovery: this.syncRecovery,
    };
  }

  onChange(listener: (state: AgentSessionStreamState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  connect(): Promise<AgentSessionStreamState> {
    if (this.connecting) return this.connecting;
    if (this.unlisten) return Promise.resolve(this.state());
    const connection = new AbortController();
    this.connection = connection;
    const connecting = this.establish(connection.signal).finally(() => {
      if (this.connecting === connecting) this.connecting = undefined;
    });
    this.connecting = connecting;
    return connecting;
  }

  private async establish(signal: AbortSignal): Promise<AgentSessionStreamState> {
    this.buffering = true;
    try {
      const unlisten = await readTransport(signal, () => this.transport.subscribe((event) => {
        if (signal.aborted || event.sessionId !== this.sessionId) return;
        if (this.buffering) {
          this.buffered.push(event);
          return;
        }
        this.enqueue(signal, () => this.ingestLive(event, signal));
      }, this.sessionId), unlistenLate => unlistenLate());
      if (signal.aborted) unlisten();
      signal.throwIfAborted();
      this.unlisten = unlisten;
      const snapshot = await readTransport(signal, () => this.transport.snapshot(this.sessionId));
      signal.throwIfAborted();
      this.snapshotValue = snapshot;
      this.childSnapshotSeq = snapshot.eventCount - 1;
      if (this.events.length === 0 && snapshot.eventCount > PAGE_SIZE) {
        await this.fetchTail(signal);
      }
      await this.refreshCommitted(signal);
      // Keep buffering until replay is fully drained. Live work must not race
      // a buffered event's asynchronous gap repair.
      while (this.buffered.length > 0) {
        signal.throwIfAborted();
        const buffered = this.buffered.sort((left, right) => left.seq - right.seq);
        this.buffered = [];
        for (const event of buffered) await this.ingestLive(event, signal);
      }
      signal.throwIfAborted();
      this.buffering = false;
      this.assertCaughtUp();
      this.lastSyncedAt = Date.now();
      this.clearSyncError();
      this.startReconciliation(signal);
      this.publishNow(true);
      return this.state();
    } catch (error) {
      // A rootless image draft may probe its durable ID before creating the Session.
      // A failed probe must not leave connect() believing it is already connected
      // and must not increment disconnectEpoch for callers waiting to reconnect.
      if (!signal.aborted) this.resetConnection();
      throw error;
    }
  }

  private reconnectQueue: Promise<unknown> = Promise.resolve();
  private disconnectEpoch = 0;

  async reconnect(): Promise<AgentSessionStreamState> {
    const epoch = this.disconnectEpoch;
    const next = this.reconnectQueue.then(() => {
      if (epoch !== this.disconnectEpoch) {
        const controller = new AbortController();
        controller.abort();
        controller.signal.throwIfAborted();
      }
      this.resetConnection();
      return this.connect();
    });
    this.reconnectQueue = next.catch(() => undefined);
    return next;
  }

  disconnect(): void {
    this.disconnectEpoch += 1;
    this.resetConnection();
  }

  private resetConnection(): void {
    this.connection?.abort();
    this.connection = undefined;
    this.connecting = undefined;
    // Old queued operations retain their aborted signal. A new connection
    // must not wait behind an IPC request belonging to the previous one.
    this.work = Promise.resolve();
    this.recoveryWork = undefined;
    if (this.syncRecovery) this.syncRecovery = { ...this.syncRecovery, retrying: false };
    this.unlisten?.();
    this.unlisten = undefined;
    this.buffering = false;
    this.buffered = [];
    this.cancelScheduledEmit?.();
    this.cancelScheduledEmit = undefined;
    this.emitPending = false;
    if (this.recoveryTimer !== undefined) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    if (this.reconciliationTimer !== undefined) clearTimeout(this.reconciliationTimer);
    this.reconciliationTimer = undefined;
    this.reconciliationDelay = RECONCILIATION_DELAY_MS;
    this.stopForegroundSync?.();
    this.stopForegroundSync = undefined;
  }

  async settled(): Promise<AgentSessionStreamState> {
    await this.work;
    this.publishNow();
    if (this.syncError) throw this.syncError;
    return this.state();
  }

  async retrySync(): Promise<AgentSessionStreamState> {
    if (!this.connection || !this.unlisten) return this.reconnect();
    if (this.recoveryWork) return this.reconnect();
    await this.recover(this.connection.signal);
    return this.settled();
  }

  /** Lightweight committed-stream catch-up that avoids tearing down the live subscription. */
  async refresh(): Promise<AgentSessionStreamState> {
    if (!this.connection || !this.unlisten) return this.connect();
    const signal = this.connection.signal;
    await this.enqueue(signal, async () => {
      try {
        await this.refreshCommitted(signal);
      } catch {
        signal.throwIfAborted();
        await this.fullResync(signal);
      }
      await this.refreshChildSnapshot(signal);
      signal.throwIfAborted();
      this.scheduleEmit();
    });
    return this.settled();
  }

  /** Load one older page before the current earliest committed event. */
  async loadOlder(): Promise<AgentSessionStreamState> {
    if (!this.connection || !this.unlisten) await this.connect();
    const signal = this.connection?.signal;
    if (!signal) return this.state();
    // Run serially with the work queue without tripping full-stream syncError
    // recovery if an older-page read fails transiently.
    const previous = this.work;
    let release!: () => void;
    this.work = new Promise<void>((resolve) => { release = resolve; });
    try {
      await previous;
      signal.throwIfAborted();
      const earliest = this.events.first?.seq;
      if (earliest === undefined || earliest <= 0) return this.state();
      const page = await readTransport(signal, () => this.transport.committedEvents({
        sessionId: this.sessionId,
        beforeSeq: earliest,
        limit: PAGE_SIZE,
      }));
      signal.throwIfAborted();
      if (page.events.length === 0) return this.state();
      for (let index = 0; index < page.events.length; index += 1) {
        const event = page.events[index];
        this.validateEnvelope(event);
        if (index > 0 && event.seq !== page.events[index - 1].seq + 1) {
          throw new Error(`Committed Agent older page has a gap before seq ${event.seq}`);
        }
      }
      this.events.prepend(page.events);
      this.storageFaultAtSeq = page.storageFaultAtSeq ?? this.storageFaultAtSeq;
      this.publishNow(true);
      return this.state();
    } finally {
      release();
    }
  }

  private enqueue(signal: AbortSignal, operation: () => Promise<void>): Promise<void> {
    this.work = this.work.then(async () => {
      if (signal.aborted) return;
      try {
        await operation();
        signal.throwIfAborted();
        this.assertCaughtUp();
        this.lastSyncedAt = Date.now();
        if (this.syncError || this.syncRecovery) {
          this.clearSyncError();
          this.scheduleEmit();
        }
      } catch (error) {
        if (signal.aborted) return;
        this.syncError = error instanceof Error ? error : new Error(String(error));
        this.syncRecovery = { attempts: this.syncRecovery?.attempts ?? 0, retrying: false,
          lastSyncedAt: this.lastSyncedAt };
        this.scheduleEmit();
        this.scheduleRecovery(signal);
      }
    });
    return this.work;
  }

  private async ingestLive(event: AgentSessionEvent, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.validateEnvelope(event);
    this.requiredSeq = Math.max(this.requiredSeq, event.seq);
    const last = this.events.last;
    if (last && event.seq <= last.seq) {
      const existing = this.events.getBySeq(event.seq);
      if (existing && JSON.stringify(existing) !== JSON.stringify(event)) {
        throw new Error(`Committed Agent event ${event.seq} changed after publication`);
      }
      return;
    }
    const expected = last ? last.seq + 1 : 0;
    if (event.seq !== expected) {
      try {
        await this.refreshCommitted(signal);
      } catch {
        signal.throwIfAborted();
        await this.fullResync(signal);
      }
    }
    if ((this.events.last?.seq ?? -1) + 1 < event.seq) {
      await this.fullResync(signal);
    }
    signal.throwIfAborted();
    this.merge(event);
    this.restoreReconciliationCadence(signal);
    await this.refreshChildSnapshot(signal);
    this.scheduleEmit();
  }

  private async refreshChildSnapshot(signal: AbortSignal): Promise<void> {
    if (!this.snapshotValue?.header.subagent) return;
    const budget = this.snapshotValue.header.subagent.budget;
    const startIndex = Math.max(0, this.childSnapshotSeq + 1 - this.events.baseSeq);
    for (let index = startIndex; index < this.events.length; index++) {
      const event = this.events.get(index)!;
      const budgetChanged = event.type === 'turn/start'
        || (budget.maxTokens !== undefined && event.type === 'request/usage')
        || (budget.maxToolCalls !== undefined && (event.type === 'tool/call'
          || (event.type === 'tool/result' && typeof event.data.data === 'object' && event.data.data !== null
            && 'schedulerAdmission' in event.data.data && event.data.data.schedulerAdmission === 'notStarted')));
      if (event.type !== 'session/ended' && event.type !== 'subagent/recovery_started'
        && event.type !== 'turn/end' && !budgetChanged) {
        this.childSnapshotSeq = event.seq;
        continue;
      }
      // The event cursor can advance before this read succeeds. Keep a separate
      // cursor so a failed snapshot is retried even when no more events arrive.
      const snapshot = await readTransport(signal, () => this.transport.snapshot(this.sessionId));
      signal.throwIfAborted();
      this.snapshotValue = snapshot;
      this.childSnapshotSeq = Math.max(event.seq, snapshot.eventCount - 1);
      this.requiredSeq = Math.max(this.requiredSeq, snapshot.eventCount - 1);
      if ((this.events.last?.seq ?? -1) < this.requiredSeq) {
        await this.refreshCommitted(signal);
      }
      break;
    }
  }

  private async fetchTail(signal: AbortSignal): Promise<void> {
    const page = await readTransport(signal, () => this.transport.committedEvents({
      sessionId: this.sessionId,
      tail: true,
      limit: PAGE_SIZE,
    }));
    signal.throwIfAborted();
    for (const event of page.events) {
      this.merge(event, this.events, true);
    }
    this.storageFaultAtSeq = page.storageFaultAtSeq;
  }

  private async refreshCommitted(signal: AbortSignal, quiet = false): Promise<void> {
    const storageFaultAtSeq = await this.fetchAfter(this.events.last?.seq, signal, this.events, quiet);
    signal.throwIfAborted();
    this.storageFaultAtSeq = storageFaultAtSeq;
    if (storageFaultAtSeq !== undefined) {
      for (const event of this.events.snapshot()) {
        if (event.seq > storageFaultAtSeq) this.updateTerminalState(event);
      }
    }
  }

  private async fetchAfter(
    afterSeq: number | undefined,
    signal: AbortSignal,
    events = this.events,
    quiet = false,
  ): Promise<number | undefined> {
    let cursor = afterSeq;
    for (;;) {
      signal.throwIfAborted();
      const page = await readTransport(signal, () => this.transport.committedEvents({
        sessionId: this.sessionId,
        afterSeq: cursor,
        limit: PAGE_SIZE,
      }, quiet ? { logLifecycle: false } : undefined));
      signal.throwIfAborted();
      for (const event of page.events) this.merge(event, events);
      const last = page.events[page.events.length - 1];
      if (!last || page.nextCursor === undefined) {
        if (page.storageFaultAtSeq !== undefined && (events.last?.seq ?? -1) < page.storageFaultAtSeq) {
          throw new Error('Agent storage fault refers to a missing committed event');
        }
        return page.storageFaultAtSeq;
      }
      cursor = last.seq;
    }
  }

  private async fullResync(signal: AbortSignal): Promise<void> {
    const snapshot = await readTransport(signal, () => this.transport.snapshot(this.sessionId));
    signal.throwIfAborted();
    // Publish a complete replacement only after replay succeeds. Failed repair
    // must not erase the committed text already visible to the reader.
    const events = new CommittedEventBuffer();
    const storageFaultAtSeq = await this.fetchAfter(undefined, signal, events);
    signal.throwIfAborted();
    if (events.length < this.events.length) {
      throw new Error('Committed Agent replay is shorter than the published event window');
    }
    this.snapshotValue = snapshot;
    this.childSnapshotSeq = snapshot.eventCount - 1;
    this.events = events;
    this.hasTerminalEventValue = false;
    this.storageFaultAtSeq = storageFaultAtSeq;
    for (const event of events.snapshot()) this.updateTerminalState(event);
  }

  private clearSyncError(): void {
    this.syncError = undefined;
    this.syncRecovery = undefined;
    this.recoveryDelay = RECOVERY_DELAY_MS;
    if (this.recoveryTimer !== undefined) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
  }

  private assertCaughtUp(): void {
    if ((this.events.last?.seq ?? -1) < this.requiredSeq) {
      throw new Error(`Committed Agent stream has not recovered through seq ${this.requiredSeq}`);
    }
  }

  private scheduleRecovery(signal: AbortSignal): void {
    if (signal.aborted || this.recoveryTimer !== undefined) return;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      void this.recover(signal);
    }, this.recoveryDelay);
    this.recoveryDelay = Math.min(this.recoveryDelay * 2, MAX_RECOVERY_DELAY_MS);
  }

  private startReconciliation(signal: AbortSignal): void {
    this.scheduleReconciliation(signal);
    if (typeof document === 'undefined') return;
    const foreground = () => {
      if (document.visibilityState === 'visible') void this.recover(signal, !this.syncError);
    };
    document.addEventListener('visibilitychange', foreground);
    window.addEventListener('focus', foreground);
    this.stopForegroundSync = () => {
      document.removeEventListener('visibilitychange', foreground);
      window.removeEventListener('focus', foreground);
    };
  }

  private scheduleReconciliation(signal: AbortSignal): void {
    if (signal.aborted || this.reconciliationTimer !== undefined) return;
    this.reconciliationTimer = setTimeout(() => {
      this.reconciliationTimer = undefined;
      // A missing final event has no later sequence to expose its gap.
      if (!this.syncError) void this.recover(signal, true);
      else this.scheduleReconciliation(signal);
    }, this.reconciliationDelay);
  }

  /** Live activity can precede a missed final event, so return to the active cadence. */
  private restoreReconciliationCadence(signal: AbortSignal): void {
    if (this.reconciliationDelay === RECONCILIATION_DELAY_MS) return;
    this.reconciliationDelay = RECONCILIATION_DELAY_MS;
    if (this.reconciliationTimer === undefined) return;
    clearTimeout(this.reconciliationTimer);
    this.reconciliationTimer = undefined;
    this.scheduleReconciliation(signal);
  }

  private recover(signal: AbortSignal, quiet = false): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    if (this.recoveryWork) return this.recoveryWork;
    if (this.recoveryTimer !== undefined) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    if (this.reconciliationTimer !== undefined) clearTimeout(this.reconciliationTimer);
    this.reconciliationTimer = undefined;
    if (!quiet) this.syncRecovery = { attempts: (this.syncRecovery?.attempts ?? 0) + 1,
      retrying: true, lastSyncedAt: this.lastSyncedAt };
    const work = this.enqueue(signal, async () => {
      const previousSeq = this.events.last?.seq ?? -1;
      const previousSnapshot = this.snapshotValue;
      const previousStorageFault = this.storageFaultAtSeq;
      try {
        await this.refreshCommitted(signal, quiet);
      } catch {
        signal.throwIfAborted();
        await this.fullResync(signal);
      }
      await this.refreshChildSnapshot(signal);
      signal.throwIfAborted();
      const changed = previousSeq !== (this.events.last?.seq ?? -1)
        || previousSnapshot !== this.snapshotValue || previousStorageFault !== this.storageFaultAtSeq;
      // Ended sessions only need a slow safety net; active ones keep the short cadence
      // so a missed approval or question still surfaces promptly.
      this.reconciliationDelay = quiet && !changed && this.hasTerminalEventValue
        && this.storageFaultAtSeq === undefined
        ? Math.min(this.reconciliationDelay * 2, MAX_RECONCILIATION_DELAY_MS)
        : RECONCILIATION_DELAY_MS;
      if (!quiet || changed) this.scheduleEmit();
    }).finally(() => {
      if (this.recoveryWork === work) this.recoveryWork = undefined;
      this.scheduleReconciliation(signal);
    });
    this.recoveryWork = work;
    if (!quiet) this.publishNow(true);
    return work;
  }

  private merge(event: AgentSessionEvent, events = this.events, allowNonZeroStart = false): void {
    this.validateEnvelope(event);
    const last = events.last;
    if (!last) {
      if (!allowNonZeroStart && event.seq !== 0) {
        throw new Error(`Committed Agent stream has a gap before seq ${event.seq}`);
      }
      events.append(event);
      if (events === this.events) this.updateTerminalState(event);
      return;
    }
    const expected = last.seq + 1;
    if (event.seq < expected) {
      const existing = events.getBySeq(event.seq);
      if (existing && JSON.stringify(existing) !== JSON.stringify(event)) {
        throw new Error(`Committed Agent event ${event.seq} changed during backfill`);
      }
      return;
    }
    if (event.seq !== expected) {
      throw new Error(`Committed Agent stream has a gap before seq ${event.seq}`);
    }
    events.append(event);
    if (events === this.events) this.updateTerminalState(event);
  }

  private updateTerminalState(event: AgentSessionEvent): void {
    if (event.type === 'session/ended') {
      this.hasTerminalEventValue = true;
      this.storageFaultAtSeq = undefined;
    }
    if (event.type === 'agent/status' && event.data.status === 'idle'
      && this.storageFaultAtSeq !== undefined && event.seq > this.storageFaultAtSeq) {
      this.storageFaultAtSeq = undefined;
    }
    if (event.type === 'session/resumed' || event.type === 'subagent/recovery_started') this.hasTerminalEventValue = false;
  }

  private validateEnvelope(event: AgentSessionEvent): void {
    if (!isSupportedAgentSessionEventVersion(event.version) || event.sessionId !== this.sessionId) {
      throw new Error('Committed Agent event has an incompatible identity or version');
    }
    if (event.type === 'agent/inbox/item_steered') {
      const data = event.data;
      if (!data || typeof data.itemId !== 'string' || !data.itemId.trim()
        || typeof data.clientOperationId !== 'string' || !data.clientOperationId.trim()
        || !Number.isSafeInteger(data.previousRevision) || data.previousRevision < 0
        || data.previousRevision !== event.seq || event.turnId || event.stepId) {
        throw new Error('Committed Agent inbox steer event has an invalid mutation identity');
      }
    }
  }

  private scheduleEmit(): void {
    if (this.emitPending || this.buffering) return;
    this.emitPending = true;
    if (typeof globalThis.requestAnimationFrame === 'function') {
      const frame = globalThis.requestAnimationFrame(() => this.publishNow());
      // Background WebViews can pause animation frames. Keep a bounded fallback
      // so committed approvals, questions, and terminal state still propagate.
      const fallback = globalThis.setTimeout(() => this.publishNow(), 50);
      this.cancelScheduledEmit = () => {
        globalThis.cancelAnimationFrame(frame);
        globalThis.clearTimeout(fallback);
      };
      return;
    }
    const timer = globalThis.setTimeout(() => this.publishNow(), 16);
    this.cancelScheduledEmit = () => globalThis.clearTimeout(timer);
  }

  private publishNow(force = false): void {
    if (!this.emitPending && !force) return;
    if (this.emitPending) {
      this.cancelScheduledEmit?.();
      this.cancelScheduledEmit = undefined;
      this.emitPending = false;
    }
    const state = this.state();
    for (const listener of this.listeners) listener(state);
  }
}
