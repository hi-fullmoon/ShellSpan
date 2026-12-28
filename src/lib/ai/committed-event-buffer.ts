import type { AgentSessionEvent } from '@/types/agent-session';

const MAX_ESTIMATE_DEPTH = 8;
const MAX_ESTIMATE_KEYS = 64;

/** Fast, bounded structural byte estimate for an AgentSessionEvent payload. */
export function estimateAgentEventBytes(value: unknown, depth = 0): number {
  if (value == null) return 8;
  const kind = typeof value;
  if (kind === 'string') return 32 + (value as string).length * 2;
  if (kind === 'number' || kind === 'boolean' || kind === 'bigint') return 8;
  if (kind !== 'object') return 8;
  if (depth >= MAX_ESTIMATE_DEPTH) return 64;
  if (Array.isArray(value)) {
    let total = 32 + value.length * 8;
    const limit = Math.min(value.length, MAX_ESTIMATE_KEYS);
    for (let index = 0; index < limit; index += 1) {
      total += estimateAgentEventBytes(value[index], depth + 1);
    }
    if (value.length > limit && limit > 0) {
      const avg = (total - 32 - value.length * 8) / limit;
      total += Math.round(avg * (value.length - limit));
    }
    return total;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  let total = 48 + keys.length * 16;
  const limit = Math.min(keys.length, MAX_ESTIMATE_KEYS);
  for (let index = 0; index < limit; index += 1) {
    const key = keys[index];
    total += key.length * 2 + estimateAgentEventBytes(record[key], depth + 1);
  }
  if (keys.length > limit && limit > 0) {
    const avg = (total - 48 - keys.length * 16) / limit;
    total += Math.round(avg * (keys.length - limit));
  }
  return total;
}

/** Session-owned append-only storage with stable, immutable publication windows. */
export class CommittedEventBuffer {
  private readonly events: AgentSessionEvent[] = [];
  private published: readonly AgentSessionEvent[] = [];
  private estimatedBytesValue = 0;

  get length(): number { return this.events.length; }

  get estimatedBytes(): number { return this.estimatedBytesValue; }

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

  append(event: AgentSessionEvent): void {
    this.events.push(event);
    this.estimatedBytesValue += estimateAgentEventBytes(event);
  }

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
    for (const event of older) {
      this.estimatedBytesValue += estimateAgentEventBytes(event);
    }
    this.published = [];
  }

  clear(): void {
    this.events.length = 0;
    this.published = [];
    this.estimatedBytesValue = 0;
  }

  snapshot(): readonly AgentSessionEvent[] {
    if (this.published.length !== this.events.length) this.published = [...this.events];
    return this.published;
  }
}
