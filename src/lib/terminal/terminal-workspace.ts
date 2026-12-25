import type { TerminalSession, TerminalWorkspaceSession } from '@/stores/terminalStore';
import type { TerminalLayoutNode } from '@/components/terminal/terminal-split';
import type { LocalTerminalProfile } from '@/types';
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

function isValidLocalTerminalProfile(value: unknown): value is LocalTerminalProfile {
  return value === 'shellSpanBash';
}

function isRestorableLocalSession(session: TerminalSession): boolean {
  return session.host === 'local'
    && session.port === 0
    && !session.profileId
    && !session.ptyInfo?.sandboxBinding;
}

function sanitizeWorkingDirectory(value?: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > MAX_STRING_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function stripExcludedLayoutSessions(
  node: TerminalLayoutNode | null,
  excludedIds: ReadonlySet<string>,
): TerminalLayoutNode | null {
  if (!node || excludedIds.size === 0) return node;
  if (node.kind === 'group') {
    const filteredIds = node.sessionIds.filter((id) => !excludedIds.has(id));
    if (filteredIds.length === 0) return null;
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
    .filter((session) => Boolean(session.profileId) || isRestorableLocalSession(session))
    .slice(0, MAX_SESSIONS)
    .map((session) => {
      const {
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
        localProfile,
        ptyInfo,
        pinned,
        color,
        readOnly,
      } = session;
      const isLocal = isRestorableLocalSession(session);
      const savedDirectory = isLocal ? sanitizeWorkingDirectory(currentDirectory) : undefined;
      const rawLocalProfile = isLocal ? (ptyInfo?.localProfile ?? localProfile) : undefined;
      const savedLocalProfile = isValidLocalTerminalProfile(rawLocalProfile) ? rawLocalProfile : undefined;
      return {
        sessionId,
        title: manualTitle ?? ((currentDirectory || oscTitle) ? baseTitle ?? title : title),
        baseTitle,
        manualTitle,
        titleIndex,
        host,
        port,
        username,
        ...(profileId ? { profileId } : {}),
        ...(savedLocalProfile ? { localProfile: savedLocalProfile } : {}),
        ...(savedDirectory ? { currentDirectory: savedDirectory } : {}),
        pinned,
        color,
        readOnly,
      };
    });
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

function deduplicateLayoutSessions(
  node: TerminalLayoutNode,
  seen: Set<string>,
): TerminalLayoutNode | null {
  if (node.kind === 'group') {
    const uniqueIds: string[] = [];
    for (const id of node.sessionIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      uniqueIds.push(id);
    }
    if (uniqueIds.length === 0 && node.sessionIds.length > 0) return null;
    const activeSessionId = uniqueIds.includes(node.activeSessionId)
      ? node.activeSessionId
      : (uniqueIds[0] ?? '');
    if (
      uniqueIds.length === node.sessionIds.length
      && activeSessionId === node.activeSessionId
    ) {
      return node;
    }
    return {
      ...node,
      sessionIds: uniqueIds,
      activeSessionId,
    };
  }
  const first = deduplicateLayoutSessions(node.first, seen);
  const second = deduplicateLayoutSessions(node.second, seen);
  if (!first || !second) return first ?? second;
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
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
    const seenSessionIds = new Set<string>();
    const sessions = Array.isArray(workspace.sessions)
      ? workspace.sessions
          .slice(0, MAX_SESSIONS)
          .filter(isTerminalWorkspaceSession)
          .filter((session) => {
            if (seenSessionIds.has(session.sessionId)) return false;
            seenSessionIds.add(session.sessionId);
            return true;
          })
      : [];
    const rawLayout = isTerminalLayoutNode(workspace.layout, 0) ? workspace.layout : null;
    const layout = rawLayout ? deduplicateLayoutSessions(rawLayout, new Set()) : null;
    return { sessions, layout };
  } catch {
    return { sessions: [], layout: null };
  }
}

function isTerminalWorkspaceSession(value: unknown): value is TerminalWorkspaceSession {
  if (!value || typeof value !== 'object') return false;
  const session = value as Record<string, unknown>;
  const hasValidCommonFields = typeof session.sessionId === 'string'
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
    && typeof session.username === 'string'
    && session.username.length <= MAX_STRING_LENGTH
    && (session.pinned === undefined || typeof session.pinned === 'boolean')
    && (session.color === undefined || (typeof session.color === 'string' && session.color.length <= MAX_STRING_LENGTH))
    && (session.readOnly === undefined || typeof session.readOnly === 'boolean');
  if (!hasValidCommonFields) return false;

  if (session.host === 'local' && session.port === 0 && session.profileId === undefined) {
    return (session.localProfile === undefined || isValidLocalTerminalProfile(session.localProfile))
      && (session.currentDirectory === undefined
        || (typeof session.currentDirectory === 'string'
          && session.currentDirectory.length > 0
          && session.currentDirectory.length <= MAX_STRING_LENGTH
          && !/[\u0000-\u001f\u007f]/.test(session.currentDirectory)));
  }

  return (session.port as number) >= 1
    && (session.port as number) <= 65535
    && typeof session.profileId === 'string'
    && session.profileId.length > 0
    && session.profileId.length <= MAX_STRING_LENGTH
    && session.localProfile === undefined
    && session.currentDirectory === undefined;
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
