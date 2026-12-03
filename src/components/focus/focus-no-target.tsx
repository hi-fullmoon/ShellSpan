import { InfoIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { AiNoticeAction } from '@/components/ai/workspace/ai-notice-action';
import { useI18n } from '@/hooks/useI18n';
import { useReconnectSession } from '@/hooks/useReconnectSession';
import { useFocusStore } from '@/stores/focusStore';
import { useTerminalStore } from '@/stores/terminalStore';

export function FocusNoTarget(): React.ReactNode {
  const { t } = useI18n();
  const reconnectSession = useReconnectSession();
  const candidate = useTerminalStore(state => state.sessions.find(s => s.sessionId === state.activeSessionId && s.status === 'connected')
    ?? state.sessions.find(s => s.status === 'connected'));
  const busy = useFocusStore(state => state.busy);
  const targetSessionId = useFocusStore(state => state.targetSessionId);
  const target = useTerminalStore(state => state.sessions.find(s => s.sessionId === targetSessionId));
  const targetConnecting = Boolean(targetSessionId && target?.status === 'connecting');
  const targetDisconnected = Boolean(targetSessionId && (target?.status === 'disconnected' || target?.status === 'error'));
  const targetClosed = Boolean(targetSessionId && !target);
  const reconnectTarget = targetDisconnected && !candidate && target ? target : null;
  const waitingForTarget = targetConnecting && !candidate;
  const hasAction = !waitingForTarget;
  const message = waitingForTarget
    ? t('focus.targetConnectingWait')
    : reconnectTarget
      ? t('focus.targetDisconnectedReconnect')
      : `${targetConnecting ? t('focus.targetConnecting') : targetDisconnected ? t('focus.targetDisconnected') : targetClosed ? t('focus.targetClosed') : ''}${candidate ? t('focus.useTerminalHint', { terminal: candidate.title }) : t('focus.connectFirst')}`;
  return <Alert variant="info" size="sm" role="status" data-slot="focus-start-notice"
    className={hasAction ? '[--alert-icon-inset:--spacing(1)]' : undefined}>
    <InfoIcon aria-hidden="true" />
    <AlertDescription className="flex min-w-0 flex-wrap items-start gap-1 break-words">
    <span className={hasAction ? 'min-w-0 flex-1 basis-48 py-1' : 'min-w-0 flex-1 basis-48'}>{message}</span>
    {hasAction && <AiNoticeAction className="shrink-0" disabled={busy || Boolean(reconnectTarget?.reconnecting)} onClick={() => {
      if (reconnectTarget) {
        void reconnectSession(reconnectTarget.sessionId);
        return;
      }
      const focus = useFocusStore.getState();
      if (candidate) focus.setTarget(candidate.sessionId);
      else {
        focus.setTerminalOpen(true);
        document.dispatchEvent(new Event('shellspan:new-terminal-tab'));
      }
    }}>
      {t(reconnectTarget ? 'ai.workspace.status.reconnect' : candidate ? 'focus.useTerminal' : 'focus.connect')}
    </AiNoticeAction>}
  </AlertDescription></Alert>;
}
