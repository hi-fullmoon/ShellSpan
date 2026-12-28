import type { TerminalSession } from '@/stores/terminalStore';
import type { AgentSessionSnapshot } from '@/types/agent-session';
import { remoteGlibcMismatch, windowsPowerShell7Unavailable } from '@/lib/terminal/terminal-surface-semantics';
import { canContinueHistoricalConversation } from './historical-continuation';
import { terminalLoginScopeKey } from './terminal-login-scope';

export type BoundTerminalReconnectIntegrationState = 'ready' | 'initializing' | 'unavailable';

export type BoundTerminalReconnectUnavailableCopy =
  | { readonly key: 'ai.workspace.reconnectUploadFailed' }
  | { readonly key: 'ai.workspace.reconnectStartupTimedOut' }
  | { readonly key: 'ai.workspace.reconnectControlClosed' }
  | { readonly key: 'ai.workspace.reconnectNativeResourcesUnavailable' }
  | { readonly key: 'ai.workspace.reconnectUnsupportedShell' }
  | { readonly key: 'ai.workspace.reconnectEnvironmentUnsupported' }
  | { readonly key: 'ai.workspace.reconnectRemoteGlibcTooOld'; readonly params: { readonly actual: string; readonly minimum: string } }
  | { readonly key: 'ai.workspace.reconnectWindowsPowerShell7Missing'; readonly params: { readonly minimum: string } }
  | { readonly key: 'ai.workspace.reconnectWindowsPowerShell7TooOld'; readonly params: { readonly actual: string; readonly minimum: string } }
  | { readonly key: 'ai.workspace.reconnectWindowsPowerShell7Untrusted' }
  | { readonly key: 'ai.workspace.reconnectIntegrationUnavailable' };

function hasBlockingReconnectRecovery(snapshot: AgentSessionSnapshot): boolean {
  return snapshot.recovery.kind !== 'executionInFlight' && (
    snapshot.recovery.status === 'available'
    || snapshot.recovery.status === 'required'
    || snapshot.recovery.status === 'reconciling'
    || snapshot.recovery.kind === 'authorizedBeforeExecute'
  );
}

/** Visible-command rebinding requires terminal integration; Direct sessions do not. */
export function boundTerminalReconnectIntegrationState(
  snapshot: AgentSessionSnapshot | null | undefined,
  terminal: TerminalSession | null | undefined,
): BoundTerminalReconnectIntegrationState {
  if (!snapshot || !terminal || snapshot.header.executionSurface !== 'boundTerminal') {
    return 'ready';
  }
  if (terminal.integrationState === 'initializing') {
    return 'initializing';
  }
  if (
    terminal.integrationState === 'unavailable'
    || terminal.integrationState === 'degraded'
    || terminal.integrationState === 'invalidated'
  ) {
    return 'unavailable';
  }
  return 'ready';
}

/** Transient upload, timeout, or channel drops can recover via reconnect; host/build limits cannot. */
export function isRetryableTerminalIntegrationUnavailable(
  reason: string | undefined,
): boolean {
  if (!reason) return true;
  if (remoteGlibcMismatch(reason) !== null || windowsPowerShell7Unavailable(reason) !== null) {
    return false;
  }
  switch (reason) {
    case 'nativeResourcesUnavailable':
    case 'unsupportedRemoteShell':
    case 'unsupportedShell':
    case 'remoteBoundTerminalDisabled':
    case 'nativeProfileMismatch':
    case 'nativeCapabilityMissing':
      return false;
    default:
      return true;
  }
}

export function boundTerminalReconnectUnavailableCopy(
  reason: string | undefined,
): BoundTerminalReconnectUnavailableCopy {
  const glibc = remoteGlibcMismatch(reason);
  if (glibc) {
    return { key: 'ai.workspace.reconnectRemoteGlibcTooOld', params: glibc };
  }
  const pwsh7 = windowsPowerShell7Unavailable(reason);
  if (pwsh7) {
    if (pwsh7.kind === 'missing') {
      return { key: 'ai.workspace.reconnectWindowsPowerShell7Missing', params: { minimum: pwsh7.minimum } };
    }
    if (pwsh7.kind === 'tooOld') {
      return {
        key: 'ai.workspace.reconnectWindowsPowerShell7TooOld',
        params: { actual: pwsh7.actual, minimum: pwsh7.minimum },
      };
    }
    return { key: 'ai.workspace.reconnectWindowsPowerShell7Untrusted' };
  }
  switch (reason) {
    case 'nativeUploadFailed':
      return { key: 'ai.workspace.reconnectUploadFailed' };
    case 'nativeStartupTimedOut':
      return { key: 'ai.workspace.reconnectStartupTimedOut' };
    case 'nativeControlClosed':
    case 'controlChannelClosed':
      return { key: 'ai.workspace.reconnectControlClosed' };
    case 'nativeResourcesUnavailable':
      return { key: 'ai.workspace.reconnectNativeResourcesUnavailable' };
    case 'unsupportedRemoteShell':
    case 'unsupportedShell':
      return { key: 'ai.workspace.reconnectUnsupportedShell' };
    case 'remoteBoundTerminalDisabled':
    case 'nativeProfileMismatch':
    case 'nativeCapabilityMissing':
      return { key: 'ai.workspace.reconnectEnvironmentUnsupported' };
    default:
      return { key: 'ai.workspace.reconnectIntegrationUnavailable' };
  }
}

/** Explicit opt-in to continue a degraded visible-command conversation in Direct mode. */
export function canContinueBoundTerminalReconnectInDirect(
  snapshot: AgentSessionSnapshot | null | undefined,
  terminal: TerminalSession | null | undefined,
): boolean {
  if (!snapshot || !terminal || snapshot.archived || snapshot.header.subagent || snapshot.header.capabilityScope) {
    return false;
  }
  if (['running', 'waiting'].includes(snapshot.status) || snapshot.uncertainNativeEffects) {
    return false;
  }
  if (hasBlockingReconnectRecovery(snapshot)) {
    return false;
  }
  return canContinueHistoricalConversation(snapshot, terminal);
}

/** An explicit restore may verify a fresh connection even after ancestry was lost. */
export function canVerifyTerminalContinuation(
  snapshot: AgentSessionSnapshot | null | undefined,
  terminal: TerminalSession | null | undefined,
): boolean {
  if (!snapshot || !terminal || terminal.status !== 'connected' || snapshot.archived
    || snapshot.header.subagent || snapshot.header.capabilityScope) return false;
  const target = snapshot.header.target;
  if (!target || !['local', 'remote'].includes(target.kind) || target.sessionId === terminal.sessionId
    || target.targetId === 'workbench-ai'
    || target.sessionId === 'workbench-ai'
    || target.sessionId.startsWith('direct-')) return false;
  const login = terminalLoginScopeKey(target);
  return login !== null && login === terminalLoginScopeKey(terminal);
}

/** Preserve the old transcript through a direct reconnect, including its connecting phase. */
export function isDirectReconnectedTerminal(
  snapshot: AgentSessionSnapshot | null | undefined,
  terminal: TerminalSession | null | undefined,
): boolean {
  if (!snapshot || !terminal || snapshot.archived || snapshot.header.subagent) return false;
  const target = snapshot.header.target;
  if (!target || !['local', 'remote'].includes(target.kind)) return false;
  const replacesTarget = terminal.replacesSessionId === target.sessionId
    || Boolean(terminal.replacedSessionIds?.includes(target.sessionId));
  if (target.kind === 'local') return terminal.host === 'local' && terminal.port === 0
    && replacesTarget && terminal.sessionId !== target.sessionId;
  return replacesTarget
    && terminal.sessionId !== target.sessionId
    && terminal.profileId === target.profileId
    && terminal.host === target.host
    && terminal.port === target.port
    && terminal.username === target.username;
}

/** Rebind only settled conversations; reconnect never authorizes replay or pending work. */
export function canContinueOnReconnectedTerminal(
  snapshot: AgentSessionSnapshot | null | undefined,
  terminal: TerminalSession | null | undefined,
): boolean {
  if (!isDirectReconnectedTerminal(snapshot, terminal) || !snapshot || !terminal
    || !terminal.brokerReplacedSessionIds?.includes(snapshot.header.target!.sessionId)
    || ['running', 'waiting'].includes(snapshot.status)
    || snapshot.header.capabilityScope
    || snapshot.inbox.nextTurn.length || snapshot.inbox.nextStep.length) return false;
  if (hasBlockingReconnectRecovery(snapshot)) return false;
  return terminal.status === 'connected'
    && (snapshot.header.executionSurface !== 'boundTerminal'
      || (terminal.integrationState === 'ready' && terminal.promptReady === true));
}

export function terminalReconnectErrorKey(message: string):
  'ai.workspace.reconnectFailed' | 'ai.workspace.reconnectUnverified' | 'ai.workspace.reconnectUnsettled'
  | 'ai.workspace.reconnectRecoveryRequired'
  | 'ai.workspace.reconnectSourceActive' | 'ai.workspace.reconnectIntegrationUnavailable'
  | 'ai.workspace.reconnectNativeResourcesUnavailable' {
  if (message.includes('TERMINAL_RECONNECT_NATIVE_RESOURCES_UNAVAILABLE')) return 'ai.workspace.reconnectNativeResourcesUnavailable';
  if (message.includes('TERMINAL_RECONNECT_INTEGRATION_UNAVAILABLE')) return 'ai.workspace.reconnectIntegrationUnavailable';
  if (message.includes('TERMINAL_RECONNECT_SOURCE_ACTIVE')) return 'ai.workspace.reconnectSourceActive';
  if (message.includes('TERMINAL_RECONNECT_RECOVERY_REQUIRED')) return 'ai.workspace.reconnectRecoveryRequired';
  if (/TERMINAL_RECONNECT_UNVERIFIED|verified replacement transport|TERMINAL_BROKER_(?:TRANSPORT_NOT_FOUND|STALE_TRANSPORT)/.test(message)) {
    return 'ai.workspace.reconnectUnverified';
  }
  if (/TERMINAL_RECONNECT_BUSY|settled|reconciled|execution lease/.test(message)) {
    return 'ai.workspace.reconnectUnsettled';
  }
  return 'ai.workspace.reconnectFailed';
}
