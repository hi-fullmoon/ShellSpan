import type { TerminalSession, TerminalWorkspaceSession } from '@/stores/terminalStore';
import type { TerminalLayoutNode } from '@/components/terminal/terminal-split';
import { MAX_TAB_TITLE_LENGTH } from './tab-title';

export interface TerminalWorkspaceSnapshot {
  sessions: TerminalWorkspaceSession[];
  layout: TerminalLayoutNode | null;
}

export const TERMINAL_WORKSPACE_VERSION = 1;
const MAX_WORKSPACE_BYTES = 1024 * 1024;
const MAX_SESSIONS = 100;
const MAX_STRING_LENGTH = 4096;
const MAX_LAYOUT_DEPTH = 16;

function stripExcludedLayoutSessions(
  node: TerminalLayoutNode | null,
  excludedIds: ReadonlySet<string>,
): TerminalLayoutNode | null {
  if (!node || excludedIds.size === 0) return node;
  if (node.kind === 'group') {
    const filteredIds = node.sessionIds.filter((id) => !excludedIds.has(id));
    const activeSessionId = excludedIds.has(node.activeSessionId)
      ? (filteredIds[0] ?? '')
      : node.activeSessionId;
    if (
      filteredIds.length === node.sessionIds.length
      && activeSessionId === node.activeSessionId
    ) {
      return node;
    }
    return {
      ...node,
      sessionIds: filteredIds,
      activeSessionId,
    };
  }
  const first = stripExcludedLayoutSessions(node.first, excludedIds);
  const second = stripExcludedLayoutSessions(node.second, excludedIds);
  if (!first || !second) return first ?? second;
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

export function serializeTerminalWorkspace(
  sessions: TerminalSession[],
  layout: TerminalLayoutNode | null,
): string {
  const snapshots: TerminalWorkspaceSession[] = sessions
    .filter((session) => Boolean(session.profileId))
    .slice(0, MAX_SESSIONS)
    .map(({
      sessionId,
      title,
      baseTitle,
      manualTitle,
      currentDirectory,
      oscTitle,
      titleIndex,
      host,
      port,
      username,
      profileId,
      pinned,
      color,
      readOnly,
    }) => ({
      sessionId,
      title: manualTitle ?? ((currentDirectory || oscTitle) ? baseTitle ?? title : title),
      baseTitle,
      manualTitle,
      titleIndex,
      host,
      port,
      username,
      profileId,
      pinned,
      color,
      readOnly,
    }));
  const persistedIds = new Set(snapshots.map((session) => session.sessionId));
  const excludedIds = new Set<string>();
  for (const session of sessions) {
    if (!persistedIds.has(session.sessionId)) {
      excludedIds.add(session.sessionId);
    }
  }
  return JSON.stringify({
    version: TERMINAL_WORKSPACE_VERSION,
    sessions: snapshots,
    layout: stripExcludedLayoutSessions(layout, excludedIds),
  });
}

export function parseTerminalWorkspace(raw: string | null): TerminalWorkspaceSnapshot {
  if (!raw) return { sessions: [], layout: null };
  if (new TextEncoder().encode(raw).byteLength > MAX_WORKSPACE_BYTES) {
    return { sessions: [], layout: null };
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return { sessions: [], layout: null };
    const workspace = value as Record<string, unknown>;
    if (workspace.version !== TERMINAL_WORKSPACE_VERSION) {
      return { sessions: [], layout: null };
    }
    const sessions = Array.isArray(workspace.sessions)
      ? workspace.sessions.slice(0, MAX_SESSIONS).filter(isTerminalWorkspaceSession)
      : [];
    const layout = isTerminalLayoutNode(workspace.layout, 0) ? workspace.layout : null;
    return { sessions, layout };
  } catch {
    return { sessions: [], layout: null };
  }
}

function isTerminalWorkspaceSession(value: unknown): value is TerminalWorkspaceSession {
  if (!value || typeof value !== 'object') return false;
  const session = value as Record<string, unknown>;
  return typeof session.sessionId === 'string'
    && session.sessionId.length > 0
    && session.sessionId.length <= MAX_STRING_LENGTH
    && typeof session.title === 'string'
    && session.title.length <= MAX_TAB_TITLE_LENGTH
    && (session.baseTitle === undefined || (typeof session.baseTitle === 'string' && session.baseTitle.length <= MAX_STRING_LENGTH))
    && (session.manualTitle === undefined || (typeof session.manualTitle === 'string' && session.manualTitle.length <= MAX_STRING_LENGTH))
    && (session.titleIndex === undefined || (typeof session.titleIndex === 'number' && Number.isSafeInteger(session.titleIndex) && session.titleIndex > 0))
    && typeof session.host === 'string'
    && session.host.length <= MAX_STRING_LENGTH
    && typeof session.port === 'number'
    && Number.isInteger(session.port)
    && session.port >= 1
    && session.port <= 65535
    && typeof session.username === 'string'
    && session.username.length <= MAX_STRING_LENGTH
    && typeof session.profileId === 'string'
    && session.profileId.length > 0
    && session.profileId.length <= MAX_STRING_LENGTH
    && (session.pinned === undefined || typeof session.pinned === 'boolean')
    && (session.color === undefined || (typeof session.color === 'string' && session.color.length <= MAX_STRING_LENGTH))
    && (session.readOnly === undefined || typeof session.readOnly === 'boolean');
}

function isTerminalLayoutNode(value: unknown, depth: number): value is TerminalLayoutNode {
  if (!value || typeof value !== 'object' || depth > MAX_LAYOUT_DEPTH) return false;
  const node = value as Record<string, unknown>;
  if (node.kind === 'group') {
    return typeof node.id === 'string'
      && node.id.length <= MAX_STRING_LENGTH
      && Array.isArray(node.sessionIds)
      && node.sessionIds.length <= MAX_SESSIONS
      && node.sessionIds.every((id) => typeof id === 'string' && id.length <= MAX_STRING_LENGTH)
      && typeof node.activeSessionId === 'string'
      && node.activeSessionId.length <= MAX_STRING_LENGTH;
  }
  if (node.kind === 'split') {
    return (
      node.orientation === 'horizontal' || node.orientation === 'vertical'
    ) && (node.split === undefined
      || (typeof node.split === 'number'
        && Number.isFinite(node.split)
        && node.split > 0
        && node.split < 1))
      && isTerminalLayoutNode(node.first, depth + 1)
      && isTerminalLayoutNode(node.second, depth + 1);
  }
  return false;
}
