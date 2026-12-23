import type { AiSessionSummary } from './session-adapter';

export type AiWorkspaceOwner = 'workbench' | 'terminal' | 'agentWorkspace';
export type AgentWorkspaceSessionLane = 'project' | 'terminal';

export type SessionOwnershipCandidate = Pick<AiSessionSummary, 'id' | 'parentSessionId'> & {
  readonly workspaceRoot?: string;
  readonly targetId?: string;
};

export const AGENT_WORKSPACE_PROJECT_SESSION_PREFIX = 'agent-workspace-project-';
export const LEGACY_FOCUS_PROJECT_SESSION_PREFIX = 'focus-project-';
export const LEGACY_WORKBENCH_AGENT_SESSION_PREFIX = 'workbench-agent-';
export const WORKBENCH_ASK_SESSION_PREFIX = 'ask-workbench-';
export const AGENT_WORKSPACE_TERMINAL_SESSION_PREFIX = 'agent-workspace-agent-';
export const LEGACY_FOCUS_TERMINAL_SESSION_PREFIX = 'focus-agent-';
export const TERMINAL_AGENT_SESSION_PREFIX = 'agent-';

export function isAgentWorkspaceProjectSessionId(sessionId: string): boolean {
  return sessionId.startsWith(AGENT_WORKSPACE_PROJECT_SESSION_PREFIX)
    || sessionId.startsWith(LEGACY_FOCUS_PROJECT_SESSION_PREFIX)
    || sessionId.startsWith(LEGACY_WORKBENCH_AGENT_SESSION_PREFIX);
}

export function isAgentWorkspaceTerminalSessionId(sessionId: string): boolean {
  return sessionId.startsWith(AGENT_WORKSPACE_TERMINAL_SESSION_PREFIX)
    || sessionId.startsWith(LEGACY_FOCUS_TERMINAL_SESSION_PREFIX);
}

export function isWorkbenchAskSessionId(sessionId: string): boolean {
  return sessionId.startsWith(WORKBENCH_ASK_SESSION_PREFIX);
}

export function isTerminalAgentSessionId(sessionId: string): boolean {
  return sessionId.startsWith(TERMINAL_AGENT_SESSION_PREFIX)
    && !isAgentWorkspaceProjectSessionId(sessionId)
    && !isAgentWorkspaceTerminalSessionId(sessionId);
}

function resolveRootSession(
  candidate: SessionOwnershipCandidate,
  sessions: readonly SessionOwnershipCandidate[] = [],
): { readonly root: SessionOwnershipCandidate | null; readonly missingParentId?: string } {
  let current = candidate;
  const visited = new Set<string>();
  while (current.parentSessionId) {
    if (visited.has(current.id)) return { root: null };
    visited.add(current.id);
    const parentId = current.parentSessionId;
    const parent = sessions.find((session) => session.id === parentId);
    if (!parent) {
      return { root: null, missingParentId: parentId };
    }
    current = parent;
  }
  return { root: current };
}

function resolveKnownIdOwner(sessionId: string): AiWorkspaceOwner | null {
  if (isAgentWorkspaceTerminalSessionId(sessionId) || isAgentWorkspaceProjectSessionId(sessionId)) {
    return 'agentWorkspace';
  }
  if (isWorkbenchAskSessionId(sessionId)) {
    return 'workbench';
  }
  if (isTerminalAgentSessionId(sessionId)) {
    return 'terminal';
  }
  return null;
}

function resolveKnownIdAgentWorkspaceLane(sessionId: string): AgentWorkspaceSessionLane | null {
  if (isAgentWorkspaceTerminalSessionId(sessionId)) return 'terminal';
  if (isAgentWorkspaceProjectSessionId(sessionId)) return 'project';
  return null;
}

/**
 * Single source of truth for which top-level AI surface owns a session.
 * Disjoint partition:
 * - Workbench drawer: `ask-workbench-*`
 * - Agent Workspace: `agent-workspace-project-*`, `agent-workspace-agent-*`, legacy `focus-project-*`, `focus-agent-*`, `workbench-agent-*`
 * - Terminal drawer: `agent-*` (default fallback for terminal-scoped sessions)
 */
export function resolveSessionOwner(
  summaryOrId: string | SessionOwnershipCandidate,
  sessions: readonly SessionOwnershipCandidate[] = [],
): AiWorkspaceOwner {
  if (typeof summaryOrId === 'string') {
    const matched = sessions.find((session) => session.id === summaryOrId);
    if (matched) return resolveSessionOwner(matched, sessions);
    return resolveKnownIdOwner(summaryOrId) ?? 'terminal';
  }

  const { root, missingParentId } = resolveRootSession(summaryOrId, sessions);
  if (missingParentId) {
    return resolveKnownIdOwner(missingParentId) ?? 'terminal';
  }
  if (!root) return 'terminal';

  const known = resolveKnownIdOwner(root.id);
  if (known) return known;
  if (root.workspaceRoot) return 'agentWorkspace';
  if (root.targetId === 'workbench-ai') return 'workbench';
  return 'terminal';
}

export function resolveAgentWorkspaceSessionLane(
  summaryOrId: string | SessionOwnershipCandidate,
  sessions: readonly SessionOwnershipCandidate[] = [],
): AgentWorkspaceSessionLane | null {
  if (typeof summaryOrId === 'string') {
    const matched = sessions.find((session) => session.id === summaryOrId);
    if (matched) return resolveAgentWorkspaceSessionLane(matched, sessions);
    return resolveKnownIdAgentWorkspaceLane(summaryOrId);
  }

  const { root, missingParentId } = resolveRootSession(summaryOrId, sessions);
  if (missingParentId) {
    return resolveKnownIdAgentWorkspaceLane(missingParentId);
  }
  if (!root) return null;

  const known = resolveKnownIdAgentWorkspaceLane(root.id);
  if (known) return known;
  if (root.workspaceRoot) return 'project';
  return null;
}

export function belongsToWorkspaceSurface(
  summary: SessionOwnershipCandidate,
  scope: 'workbench' | 'terminal',
  agentWorkspaceMode: boolean,
  sessions: readonly SessionOwnershipCandidate[] = [],
): boolean {
  const { root, missingParentId } = resolveRootSession(summary, sessions);
  if (missingParentId) {
    const knownOwner = resolveKnownIdOwner(missingParentId);
    if (!knownOwner) return false;
    if (scope === 'terminal') {
      if (agentWorkspaceMode) return resolveKnownIdAgentWorkspaceLane(missingParentId) === 'terminal';
      return knownOwner === 'terminal';
    }
    if (agentWorkspaceMode) return resolveKnownIdAgentWorkspaceLane(missingParentId) === 'project';
    return knownOwner === 'workbench';
  }
  if (!root) return false;

  if (scope === 'terminal') {
    return isAgentWorkspaceTerminalSessionId(root.id) === agentWorkspaceMode
      && !isAgentWorkspaceProjectSessionId(root.id)
      && !isWorkbenchAskSessionId(root.id)
      && !root.workspaceRoot
      && root.targetId !== 'workbench-ai';
  }

  // scope === 'workbench'
  if (isAgentWorkspaceTerminalSessionId(root.id) || isTerminalAgentSessionId(root.id)) return false;
  const isAgentWorkspaceProject = isAgentWorkspaceProjectSessionId(root.id) || Boolean(root.workspaceRoot);
  if (agentWorkspaceMode) {
    return isAgentWorkspaceProject;
  }
  if (isWorkbenchAskSessionId(root.id)) return true;
  if (isAgentWorkspaceProject) return false;
  if (root.targetId !== undefined) {
    return root.targetId === 'workbench-ai';
  }
  return !root.id.startsWith('session-');
}
