import type { AgentSessionEvent } from '@/types/agent-session';

/** Session-owned append-only storage with stable, immutable publication windows. */
export class CommittedEventBuffer {
  private readonly events: AgentSessionEvent[] = [];
  private published: readonly AgentSessionEvent[] = [];

  get length(): number { return this.events.length; }

  get first(): AgentSessionEvent | undefined { return this.events[0]; }

  get last(): AgentSessionEvent | undefined { return this.events[this.events.length - 1]; }

  get baseSeq(): number { return this.events[0]?.seq ?? 0; }

  get(index: number): AgentSessionEvent | undefined { return this.events[index]; }

  getBySeq(seq: number): AgentSessionEvent | undefined {
    if (this.events.length === 0) return undefined;
    const index = seq - this.baseSeq;
    if (index < 0 || index >= this.events.length) return undefined;
    return this.events[index];
  }

  append(event: AgentSessionEvent): void { this.events.push(event); }

  prepend(older: readonly AgentSessionEvent[]): void {
    if (older.length === 0) return;
    if (this.events.length > 0) {
      const lastOlder = older[older.length - 1];
      const firstExisting = this.events[0];
      if (lastOlder.seq + 1 !== firstExisting.seq) {
        throw new Error(
          `Committed Agent older page must end at seq ${firstExisting.seq - 1}, received ${lastOlder.seq}`,
        );
      }
    }
    this.events.unshift(...older);
    this.published = [];
  }

  clear(): void {
    this.events.length = 0;
    this.published = [];
  }

  snapshot(): readonly AgentSessionEvent[] {
    if (this.published.length !== this.events.length) this.published = [...this.events];
    return this.published;
  }
}
