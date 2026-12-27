export type AgentTerminalCommandResultStatus =
  | 'completed'
  | 'failed'
  | 'timedOut'
  | 'cancelled'
  | 'uncertain'
  | 'rejected';

export interface AgentTerminalCommandMeta {
  readonly operationId: string;
  readonly agentSessionId?: string;
  readonly sessionTitle?: string;
  readonly explanation?: string;
  readonly startedAtUnixMs?: number;
  readonly status?: AgentTerminalCommandResultStatus;
  readonly exitCode?: number;
  readonly durationMs?: number;
  readonly cwd?: string;
  readonly handedOffToUser?: boolean;
}

const MAX_COMMAND_META = 512;
const MAX_SESSION_TITLES = 256;
const TERMINAL_TOOL_NAMES = new Set(['run_terminal_command', 'exec_command']);

const commands = new Map<string, AgentTerminalCommandMeta>();
const sessionTitles = new Map<string, string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function cleanSingleLine(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const firstLine = value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstLine || undefined;
}

function cleanTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const agentTerminalCommandMeta = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  setSessionTitle(agentSessionId: string, title: string | undefined): void {
    const cleaned = cleanTrimmed(title);
    if (!cleaned) return;
    if (sessionTitles.get(agentSessionId) === cleaned) return;
    setBounded(sessionTitles, agentSessionId, cleaned, MAX_SESSION_TITLES);
    notify();
  },

  getSessionTitle(agentSessionId: string | undefined): string | undefined {
    return agentSessionId ? sessionTitles.get(agentSessionId) : undefined;
  },

  recordToolCall(
    agentSessionId: string,
    callId: string,
    toolName: string,
    args: unknown,
    fallbackTitle?: string,
  ): void {
    if (!callId || !TERMINAL_TOOL_NAMES.has(toolName)) return;
    const record = asRecord(args);
    const explanation = cleanSingleLine(record?.explanation)
      ?? cleanSingleLine(record?.description)
      ?? cleanSingleLine(fallbackTitle);
    const cwd = cleanTrimmed(record?.cwd);
    const existing = commands.get(callId);
    const next: AgentTerminalCommandMeta = {
      ...existing,
      operationId: callId,
      agentSessionId: existing?.agentSessionId ?? agentSessionId,
      explanation: explanation ?? existing?.explanation,
      cwd: cwd ?? existing?.cwd,
    };
    setBounded(commands, callId, next, MAX_COMMAND_META);
    notify();
  },

  recordLeaseStart(
    operationId: string,
    agentSessionId: string,
    startedAtUnixMs: number,
    fallbackCwd?: string,
  ): void {
    if (!operationId) return;
    const existing = commands.get(operationId);
    const cwd = existing?.cwd ?? cleanTrimmed(fallbackCwd);
    const nextStartedAt = existing?.startedAtUnixMs ?? (Number.isFinite(startedAtUnixMs) ? startedAtUnixMs : undefined);
    if (
      existing
      && existing.agentSessionId === agentSessionId
      && existing.startedAtUnixMs === nextStartedAt
      && existing.cwd === cwd
    ) {
      return;
    }
    const next: AgentTerminalCommandMeta = {
      ...existing,
      operationId,
      agentSessionId: existing?.agentSessionId ?? agentSessionId,
      startedAtUnixMs: nextStartedAt,
      cwd,
    };
    setBounded(commands, operationId, next, MAX_COMMAND_META);
    notify();
  },

  recordToolResult(
    callId: string,
    toolName: string,
    result: {
      readonly status: AgentTerminalCommandResultStatus;
      readonly durationMs?: number;
      readonly data?: unknown;
    },
  ): void {
    if (!callId) return;
    if (!commands.has(callId) && !TERMINAL_TOOL_NAMES.has(toolName)) return;
    const existing = commands.get(callId);
    const record = asRecord(result.data);
    const exitCode = typeof record?.exitCode === 'number' && Number.isFinite(record.exitCode)
      ? record.exitCode
      : existing?.exitCode;
    const cwd = cleanTrimmed(record?.cwd) ?? existing?.cwd;
    const durationMs = typeof result.durationMs === 'number' && Number.isFinite(result.durationMs) && result.durationMs >= 0
      ? result.durationMs
      : existing?.durationMs;
    const handedOffToUser = typeof record?.handedOffToUser === 'boolean'
      ? record.handedOffToUser
      : existing?.handedOffToUser;
    const next: AgentTerminalCommandMeta = {
      ...existing,
      operationId: callId,
      status: result.status,
      exitCode,
      durationMs,
      cwd,
      handedOffToUser,
    };
    setBounded(commands, callId, next, MAX_COMMAND_META);
    notify();
  },

  get(operationId: string): AgentTerminalCommandMeta | undefined {
    const entry = commands.get(operationId);
    if (!entry) return undefined;
    const resolvedTitle = entry.agentSessionId ? sessionTitles.get(entry.agentSessionId) : undefined;
    if (resolvedTitle && resolvedTitle !== entry.sessionTitle) {
      return { ...entry, sessionTitle: resolvedTitle };
    }
    return entry;
  },

  clearAll(): void {
    if (commands.size === 0 && sessionTitles.size === 0) return;
    commands.clear();
    sessionTitles.clear();
    notify();
  },
};
