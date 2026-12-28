import { recordMemoryBreadcrumb } from './memory-breadcrumbs';

export type MemoryPressureHandlerKey = 'sftp' | 'editor' | 'agent';

export interface MemoryPressureReliefResult {
  readonly clearedSftpDirectories: number;
  readonly evictedEditorStates: number;
  readonly evictedAgentSessions: number;
}

const handlers = new Map<MemoryPressureHandlerKey, () => number>();

/** Registers a safe cold-cache eviction callback for a domain module. */
export function registerMemoryPressureHandler(
  key: MemoryPressureHandlerKey,
  handler: () => number,
): void {
  handlers.set(key, handler);
}

/**
 * Releases only safe, reconstructible cold caches under high memory pressure.
 * Never drops dirty editor drafts, active terminals, or active Agent sessions.
 */
export function runMemoryPressureRelief(): MemoryPressureReliefResult {
  const clearedSftpDirectories = handlers.get('sftp')?.() ?? 0;
  const evictedEditorStates = handlers.get('editor')?.() ?? 0;
  const evictedAgentSessions = handlers.get('agent')?.() ?? 0;

  const result: MemoryPressureReliefResult = {
    clearedSftpDirectories,
    evictedEditorStates,
    evictedAgentSessions,
  };

  if (
    result.clearedSftpDirectories > 0
    || result.evictedEditorStates > 0
    || result.evictedAgentSessions > 0
  ) {
    recordMemoryBreadcrumb('memory.pressure_relief', {
      clearedSftpDirectories: result.clearedSftpDirectories,
      evictedEditorStates: result.evictedEditorStates,
      evictedAgentSessions: result.evictedAgentSessions,
    });
  }

  return result;
}
