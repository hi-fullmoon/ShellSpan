import type { AgentSessionEvent } from '@/types/agent-session';

/**
 * Session-level configuration events survive conversation rewinds so the user's
 * selected model, permission mode, workspace root, rename, and terminal binding
 * remain intact across rewinds. Keep in sync with `rewind.rs`.
 */
export function isRewindPreservedConfigEvent(event: AgentSessionEvent): boolean {
  switch (event.type) {
    case 'session/created':
    case 'agent/created':
    case 'session/model_selected':
    case 'session/permission_changed':
    case 'session/execution_surface_changed':
    case 'session/project_root_bound':
    case 'session/terminal_reconnected':
    case 'session/renamed':
    case 'session/rewound':
      return true;
    default:
      return false;
  }
}

export function hasSessionRewind(events: readonly AgentSessionEvent[]): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].type === 'session/rewound') return true;
  }
  return false;
}

/**
 * Materialize the active timeline from an append-only event window without
 * mutating or discarding raw audit records.
 */
export function selectEffectiveEvents(events: readonly AgentSessionEvent[]): readonly AgentSessionEvent[] {
  if (!hasSessionRewind(events)) return events;
  const active = new Array<boolean>(events.length).fill(true);
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event.type !== 'session/rewound') continue;
    const keepThroughSeq = event.data.keepThroughSeq;
    for (let prior = 0; prior < index; prior += 1) {
      if (events[prior].seq > keepThroughSeq && !isRewindPreservedConfigEvent(events[prior])) {
        active[prior] = false;
      }
    }
  }
  const result: AgentSessionEvent[] = [];
  for (let index = 0; index < events.length; index += 1) {
    if (active[index]) result.push(events[index]);
  }
  return result;
}
