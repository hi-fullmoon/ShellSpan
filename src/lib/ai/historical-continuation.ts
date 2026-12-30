import { terminalLoginScopeKey } from './terminal-login-scope';
import type { TerminalSession } from '@/stores/terminalStore';
import type { AgentSessionSnapshot } from '@/types/agent-session';
import type { AiConversationNode } from './conversation-node';
import { cloneSessionView, type AiSessionAdapter, type AiSessionView } from './session-adapter';

/** An old terminal target cannot be rebound; only a connected matching login may receive a fresh session. */
export function canContinueHistoricalConversation(
  snapshot: AgentSessionSnapshot | null | undefined,
  terminal: TerminalSession | null | undefined,
): boolean {
  if (!snapshot || !terminal || terminal.status !== 'connected' || snapshot.header.subagent) return false;
  const target = snapshot.header.target;
  if (!target || target.sessionId === terminal.sessionId
    || target.targetId === 'workbench-ai'
    || target.sessionId === 'workbench-ai'
    || target.sessionId.startsWith('direct-')) return false;
  const previousLogin = terminalLoginScopeKey(target);
  return previousLogin !== null && previousLogin === terminalLoginScopeKey(terminal);
}

const historicalNodeCache = new WeakMap<AiConversationNode, AiConversationNode>();
const historicalNodesListCache = new WeakMap<readonly AiConversationNode[], readonly AiConversationNode[]>();

function historicalNode(node: AiConversationNode): AiConversationNode {
  const cached = historicalNodeCache.get(node);
  if (cached) return cached;
  const key = `history:${node.sessionId}:${node.key}`;
  if (node.kind !== 'turnProcess') {
    const mapped = { ...node, key };
    historicalNodeCache.set(node, mapped);
    return mapped;
  }
  const children = node.children.map((child) => historicalNode(child));
  const mapped: AiConversationNode = {
    ...node,
    key,
    childKeys: children.map((child) => child.key),
    children: children as typeof node.children,
  };
  historicalNodeCache.set(node, mapped);
  return mapped;
}

function historicalNodesForSource(nodes: readonly AiConversationNode[]): readonly AiConversationNode[] {
  const cached = historicalNodesListCache.get(nodes);
  if (cached) return cached;
  const mapped = nodes.map(historicalNode);
  historicalNodesListCache.set(nodes, mapped);
  return mapped;
}

/** Keep every durable source node (including tools and artifacts) before new output. */
export function withHistoricalConversation(
  current: AiSessionView,
  sources: readonly AiSessionView[],
): AiSessionView {
  if (sources.length === 0) return current;
  return cloneSessionView(current, {
    nodes: [...sources.flatMap((source) => historicalNodesForSource(source.nodes)), ...current.nodes],
  });
}

/** Follow durable continuation links back to the original transcript, oldest first. */
export async function loadHistoricalSources(
  adapter: Pick<AiSessionAdapter<'agent'>, 'open'>,
  current: AiSessionView,
  signal?: AbortSignal,
): Promise<readonly AiSessionView[]> {
  const visited = new Set([current.summary.id]);
  const sources: AiSessionView[] = [];
  let sourceId = current.snapshot?.value.header.continuedFromSessionId;
  while (sourceId) {
    signal?.throwIfAborted();
    if (visited.has(sourceId)) throw new Error('Continuation history contains a cycle');
    visited.add(sourceId);
    const source = await adapter.open(sourceId);
    signal?.throwIfAborted();
    sources.unshift(source);
    sourceId = source.snapshot.value.header.continuedFromSessionId;
  }
  return sources;
}
