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
  const targetSessionId = useFocusStore((state) => state.targetSessionId);
  const target = useTerminalStore((state) => state.sessions.find((s) => s.sessionId === targetSessionId));
  const hasOtherConnected = useTerminalStore((state) => state.sessions.some(
    (s) => s.sessionId !== targetSessionId && s.status === 'connected' && !s.ptyInfo?.sandboxBinding,
  ));
  const targetConnecting = Boolean(targetSessionId && target?.status === 'connecting');
  const targetDisconnected = Boolean(targetSessionId && (target?.status === 'disconnected' || target?.status === 'error'));
  const targetClosed = Boolean(targetSessionId && !target);
  const reconnectTarget = targetDisconnected && target ? target : null;
  const hasAction = !targetConnecting;
  const message = targetConnecting
    ? t('focus.targetConnectingWait')
    : reconnectTarget
      ? t('focus.targetDisconnectedReconnect')
      : `${targetClosed ? t('focus.targetClosed') : ''}${t(hasOtherConnected ? 'focus.selectOrConnectTerminal' : 'focus.connectFirst')}`;
  return (
    <Alert variant="info" size="sm" role="status" data-slot="focus-start-notice">
      <InfoIcon aria-hidden="true" />
      <AlertDescription className="flex min-w-0 flex-wrap items-start gap-1 break-words">
        <span className="min-w-0 flex-1 basis-48">{message}</span>
        {hasAction && (
          <AiNoticeAction
            className="shrink-0"
            disabled={Boolean(reconnectTarget?.reconnecting)}
            onClick={() => {
              if (reconnectTarget) {
                void reconnectSession(reconnectTarget.sessionId);
                return;
              }
              useFocusStore.getState().setTerminalOpen(true);
              document.dispatchEvent(new CustomEvent('shellspan:new-terminal-tab', {
                detail: { mode: 'open' },
              }));
            }}
          >
            {t(reconnectTarget ? 'ai.workspace.status.reconnect' : 'focus.connect')}
          </AiNoticeAction>
        )}
      </AlertDescription>
    </Alert>
  );
}
