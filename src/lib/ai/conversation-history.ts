import type { AiConversationNode } from './conversation-node';
import type { AiScrollAnchor } from './panel-route';

const MAX_TURN_ALIGN_LOOKBACK = 40;

/**
 * Align a pagination start index back to the beginning of its enclosing user
 * turn so revealed history never opens mid-turn with an orphan reply.
 */
export function alignHistoryStartToTurnBoundary(
  nodes: readonly AiConversationNode[],
  index: number,
  maxLookback = MAX_TURN_ALIGN_LOOKBACK,
): number {
  if (index <= 0 || index >= nodes.length) return Math.max(0, Math.min(index, nodes.length));
  const current = nodes[index];
  if (current.kind === 'userMessage' && current.inputKind !== 'steer') return index;
  const minIndex = Math.max(0, index - maxLookback);
  for (let cursor = index - 1; cursor >= minIndex; cursor -= 1) {
    const candidate = nodes[cursor];
    if (candidate.kind === 'userMessage' && candidate.inputKind !== 'steer') {
      return cursor;
    }
  }
  return index;
}

/**
 * Align a trimmed tail boundary to the start of a user turn so the bottom edge
 * of a bidirectional reading window ends cleanly after a complete turn.
 */
export function alignHistoryEndToTurnBoundary(
  nodes: readonly AiConversationNode[],
  endIndex: number,
  minEndIndex: number,
  maxLookback = MAX_TURN_ALIGN_LOOKBACK,
): number {
  if (endIndex >= nodes.length) return nodes.length;
  const boundedMin = Math.max(1, Math.min(minEndIndex, nodes.length));
  if (endIndex <= boundedMin) return boundedMin;
  const current = nodes[endIndex];
  if (current?.kind === 'userMessage' && current.inputKind !== 'steer') return endIndex;
  const lower = Math.max(boundedMin, endIndex - maxLookback);
  for (let cursor = endIndex - 1; cursor >= lower; cursor -= 1) {
    const candidate = nodes[cursor];
    if (candidate.kind === 'userMessage' && candidate.inputKind !== 'steer') {
      return cursor;
    }
  }
  return endIndex;
}

/** Move only a live window; explicitly expanded or detached history stays put. */
export function advancingConversationHistoryIndex(
  nodes: readonly AiConversationNode[],
  firstKey: string | null,
  pageSize: number,
  following: boolean,
  alignToTurn = false,
): number {
  const current = firstKey === null ? 0 : Math.max(0, nodes.findIndex((node) => node.key === firstKey));
  if (!following) return current;
  const rawNext = Math.max(current, nodes.length - pageSize);
  if (!alignToTurn || rawNext <= current) return rawNext;
  return Math.max(current, alignHistoryStartToTurnBoundary(nodes, rawNext));
}

/** Include a saved reading position before the scroller restores its geometry. */
export function initialConversationHistoryIndex(
  nodes: readonly AiConversationNode[],
  pageSize: number,
  anchor?: AiScrollAnchor,
  alignToTurn = false,
): number {
  const rawStart = Math.max(0, nodes.length - pageSize);
  const start = alignToTurn ? alignHistoryStartToTurnBoundary(nodes, rawStart) : rawStart;
  if (!anchor || anchor.atBottom) return start;
  const anchorIndex = nodes.findIndex((node) => node.key === anchor.nodeKey);
  // Unknown keys use the original absolute scrollTop, which needs all rows.
  if (anchorIndex < 0) return 0;
  const target = Math.min(start, Math.max(0, anchorIndex - 10));
  return alignToTurn ? alignHistoryStartToTurnBoundary(nodes, target) : target;
}
