import { useCallback } from 'react';
import { invokeCloseSession } from '@/lib/ipc/tauri';
import { useTerminalStore } from '@/stores/terminalStore';
import { useI18n } from './useI18n';
import { useToast } from './useToast';
import { cancelSshConnection } from '@/lib/terminal/ssh-connection-attempt';

const pendingCloses = new Map<string, Promise<void>>();
const closingSessionIds = new Set<string>();

export function isSessionClosing(sessionId: string): boolean {
  return closingSessionIds.has(sessionId);
}

export function useCloseTerminal(): (sessionId: string) => Promise<void> {
  const { t } = useI18n();
  const { error } = useToast();
  return useCallback((sessionId: string): Promise<void> => {
    const sessions = useTerminalStore.getState().sessions;
    const session = sessions.find(item => item.sessionId === sessionId)
      ?? sessions.find(item =>
        item.replacesSessionId === sessionId
        || item.replacedSessionIds?.includes(sessionId),
      );
    const targetId = session?.sessionId ?? sessionId;
    const pending = pendingCloses.get(sessionId) ?? pendingCloses.get(targetId);
    if (pending) return pending;
    cancelSshConnection(sessionId);
    if (targetId !== sessionId) {
      cancelSshConnection(targetId);
    }
    if (session?.pendingConnection) {
      useTerminalStore.getState().endConnectionAttempt(targetId);
      return Promise.resolve();
    }
    closingSessionIds.add(sessionId);
    closingSessionIds.add(targetId);
    const run = async (): Promise<void> => {
      try {
        await invokeCloseSession(targetId);
        useTerminalStore.getState().removeSession(targetId);
      } catch {
        error(t('terminal.tab.closeFailed', { title: session?.title ?? targetId }));
      }
    };
    const close = run().finally(() => {
      pendingCloses.delete(sessionId);
      pendingCloses.delete(targetId);
      closingSessionIds.delete(sessionId);
      closingSessionIds.delete(targetId);
    });
    pendingCloses.set(sessionId, close);
    pendingCloses.set(targetId, close);
    return close;
  }, [error, t]);
}
