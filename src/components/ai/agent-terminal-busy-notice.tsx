import { useEffect, useState } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useI18n } from '@/hooks/useI18n';
import {
  terminalIntegrationUnavailableKind,
  type RemoteGlibcMismatch,
  type TerminalIntegrationUnavailableKind,
  type WindowsPowerShell7Unavailable,
} from '@/lib/terminal/terminal-surface-semantics';
import type { LocaleKey } from '@/locales';
import { cn } from '@/lib/utils';
import { AI_NOTICE_ACTION_ROW_CLASS, AI_NOTICE_COPY_CLASS, AI_NOTICE_COPY_WITH_ACTION_CLASS } from './workspace/ai-style-classes';
import { AiNoticeAction } from './workspace/ai-notice-action';

interface AgentTerminalBusyNoticeProps {
  readonly disabled: boolean;
  readonly state?: 'busy' | 'initializing' | 'unavailable' | 'recoveryRequired';
  readonly agentWorkspaceMode?: boolean;
  readonly nativeStartupTimedOut?: boolean;
  readonly integrationReason?: string;
  readonly glibcMismatch?: RemoteGlibcMismatch | null;
  readonly windowsPowerShell7Fallback?: WindowsPowerShell7Unavailable | null;
  /** A new runtime rejection during this busy period, rather than a historical failure. */
  readonly blockedAttempt?: string | null;
  /** Changes on navigation, but stays stable when submitting creates a session. */
  readonly context?: object;
  readonly switchDirectLockedByUncertain?: boolean;
  readonly reconnectDisabled?: boolean;
  readonly stopAndReconnectDisabled?: boolean;
  readonly stoppingForReconnect?: boolean;
  readonly stopAndSwitchDirectDisabled?: boolean;
  readonly stoppingForSwitchDirect?: boolean;
  readonly onSwitchDirect?: () => void | Promise<void>;
  readonly onStopAndSwitchDirect?: () => void | Promise<void>;
  readonly onReconnectTerminal?: () => void | Promise<void>;
  readonly onStopAndReconnect?: () => void | Promise<void>;
}

const descriptions = {
  busy: {
    terminal: 'agent.executionSurface.v1.busyComposerHint',
    agentWorkspace: 'agentWorkspace.terminalBusy',
  },
  initializing: {
    terminal: 'agent.executionSurface.v1.initializationTimeoutDescription',
    agentWorkspace: 'agentWorkspace.terminalInitializationTimeout',
  },
  unavailable: {
    terminal: 'agent.executionSurface.v1.unavailableDescription',
    agentWorkspace: 'agentWorkspace.terminalCommandsUnavailable',
  },
  recoveryRequired: {
    terminal: 'agent.executionSurface.v1.recoveryRequiredDescription',
    agentWorkspace: 'agent.executionSurface.v1.recoveryRequiredDescription',
  },
} as const;

const UNAVAILABLE_REASON_COPY: Record<
  TerminalIntegrationUnavailableKind,
  { readonly idle: LocaleKey; readonly running: LocaleKey }
> = {
  uploadFailed: {
    idle: 'agent.executionSurface.v1.nativeUploadFailedDescription',
    running: 'agent.executionSurface.v1.nativeUploadFailedRunningDescription',
  },
  startupTimedOut: {
    idle: 'agent.executionSurface.v1.nativeSshStartupTimedOut',
    running: 'agent.executionSurface.v1.nativeSshStartupTimedOutRunning',
  },
  controlClosed: {
    idle: 'agent.executionSurface.v1.controlChannelClosedDescription',
    running: 'agent.executionSurface.v1.controlChannelClosedRunningDescription',
  },
  unsupportedShell: {
    idle: 'agent.executionSurface.v1.unsupportedShellDescription',
    running: 'agent.executionSurface.v1.unsupportedShellRunningDescription',
  },
  resourcesUnavailable: {
    idle: 'agent.executionSurface.v1.nativeResourcesUnavailableDescription',
    running: 'agent.executionSurface.v1.nativeResourcesUnavailableRunningDescription',
  },
  capabilityUnavailable: {
    idle: 'agent.executionSurface.v1.nativeCapabilityUnavailableDescription',
    running: 'agent.executionSurface.v1.nativeCapabilityUnavailableRunningDescription',
  },
};

export function AgentTerminalBusyNotice(props: AgentTerminalBusyNoticeProps): React.ReactNode {
  const [owner, setOwner] = useState({ context: props.context, revision: 0 });
  if (owner.context !== props.context) {
    setOwner({ context: props.context, revision: owner.revision + 1 });
  }
  return <TerminalBusyFeedback key={`${props.state ?? 'busy'}:${owner.revision}`} {...props} />;
}

function TerminalBusyFeedback({
  disabled,
  onSwitchDirect,
  onStopAndSwitchDirect,
  onReconnectTerminal,
  onStopAndReconnect,
  reconnectDisabled,
  stopAndReconnectDisabled,
  stoppingForReconnect = false,
  stopAndSwitchDirectDisabled,
  stoppingForSwitchDirect = false,
  switchDirectLockedByUncertain = false,
  state = 'busy',
  agentWorkspaceMode = false,
  nativeStartupTimedOut = false,
  integrationReason,
  blockedAttempt = null,
  glibcMismatch,
  windowsPowerShell7Fallback,
}: AgentTerminalBusyNoticeProps): React.ReactNode {
  const { t } = useI18n();
  const [initialBlockedAttempt] = useState(blockedAttempt);
  const [initializationTimedOut, setInitializationTimedOut] = useState(false);
  useEffect(() => {
    if (state !== 'initializing') return;
    const timer = window.setTimeout(() => setInitializationTimedOut(true), 15_000);
    return () => window.clearTimeout(timer);
  }, [state]);
  const blocked = blockedAttempt !== null && blockedAttempt !== initialBlockedAttempt;
  if (state === 'initializing' && !initializationTimedOut) return null;
  if (state === 'busy' && !blocked) return null;

  const unavailableLocked = state === 'unavailable' && !glibcMismatch && !windowsPowerShell7Fallback && !agentWorkspaceMode && switchDirectLockedByUncertain;
  const recoveryStopAndReconnect = state === 'recoveryRequired' && Boolean(onStopAndReconnect);
  const stopAndSwitchDirect = !recoveryStopAndReconnect
    && state !== 'recoveryRequired'
    && !unavailableLocked
    && !agentWorkspaceMode
    && Boolean(onStopAndSwitchDirect);
  const action = recoveryStopAndReconnect && onStopAndReconnect
    ? {
      label: t(stoppingForReconnect ? 'ai.workspace.terminalRecovery.stopping' : 'ai.workspace.status.stopAndReconnect'),
      disabled: Boolean(stoppingForReconnect || stopAndReconnectDisabled),
      onClick: onStopAndReconnect,
    }
    : state === 'recoveryRequired' || unavailableLocked
      ? (onReconnectTerminal
        ? { label: t('ai.workspace.status.reconnect'), disabled: reconnectDisabled ?? disabled, onClick: onReconnectTerminal }
        : null)
      : stopAndSwitchDirect && onStopAndSwitchDirect
        ? {
          label: t(stoppingForSwitchDirect ? 'ai.workspace.terminalRecovery.stopping' : 'agent.executionSurface.v1.stopAndSwitchDirect'),
          disabled: Boolean(stoppingForSwitchDirect || stopAndSwitchDirectDisabled),
          onClick: onStopAndSwitchDirect,
        }
        : (onSwitchDirect
          ? { label: t('agent.executionSurface.v1.switchDirect'), disabled, onClick: onSwitchDirect }
          : null);
  const windowsPowerShell7Message = windowsPowerShell7Fallback
    ? windowsPowerShell7Fallback.kind === 'missing'
      ? t('agent.executionSurface.v1.windowsPowerShell7Missing', { minimum: windowsPowerShell7Fallback.minimum })
      : windowsPowerShell7Fallback.kind === 'tooOld'
        ? t('agent.executionSurface.v1.windowsPowerShell7TooOld', {
          actual: windowsPowerShell7Fallback.actual,
          minimum: windowsPowerShell7Fallback.minimum,
        })
        : t('agent.executionSurface.v1.windowsPowerShell7Untrusted')
    : null;
  const unavailableKind = nativeStartupTimedOut
    ? 'startupTimedOut'
    : terminalIntegrationUnavailableKind(integrationReason);
  const message = glibcMismatch
    ? t('agent.executionSurface.v1.remoteGlibcTooOld', { ...glibcMismatch })
    : windowsPowerShell7Message
      ? windowsPowerShell7Message
      : unavailableLocked
        ? t('agent.executionSurface.v1.unavailableLockedDescription')
        : recoveryStopAndReconnect
          ? t('agent.executionSurface.v1.recoveryRequiredRunningDescription')
          : state === 'unavailable' && !agentWorkspaceMode
            ? t(unavailableKind
              ? UNAVAILABLE_REASON_COPY[unavailableKind][stopAndSwitchDirect ? 'running' : 'idle']
              : stopAndSwitchDirect
                ? 'agent.executionSurface.v1.unavailableRunningDescription'
                : 'agent.executionSurface.v1.unavailableDescription')
            : state === 'busy' && !agentWorkspaceMode && stopAndSwitchDirect
              ? t('agent.executionSurface.v1.busyRunningComposerHint')
              : state === 'initializing' && !agentWorkspaceMode && stopAndSwitchDirect
                ? t('agent.executionSurface.v1.initializationTimeoutRunningDescription')
                : t(descriptions[state][agentWorkspaceMode ? 'agentWorkspace' : 'terminal']);

  return (
    <Alert variant="warning" size="sm" role="status" data-slot="terminal-busy-notice">
      <TriangleAlertIcon aria-hidden="true" />
      <AlertDescription className={AI_NOTICE_ACTION_ROW_CLASS}>
        <span className={cn(AI_NOTICE_COPY_CLASS, action && AI_NOTICE_COPY_WITH_ACTION_CLASS)}>{message}</span>
        {action && <AiNoticeAction disabled={action.disabled} onClick={action.onClick}>
          {action.label}
        </AiNoticeAction>}
      </AlertDescription>
    </Alert>
  );
}
