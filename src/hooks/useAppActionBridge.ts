import { useEffect } from 'react';
import { useConnectSession } from '@/hooks/useConnectSession';
import { dispatchAppAction } from '@/lib/app-actions/registry';
import {
  invokeDrainPendingDeepLinks,
  isTauriRuntime,
  listenToDeepLink,
} from '@/lib/ipc/tauri';
import { createLogger } from '@/lib/logger';
import { useProfileStore } from '@/stores/profileStore';
import type { DeepLinkDispatch } from '@/types/agent-app-action';
import type { AgentSessionEvent } from '@/types/agent-session';

const logger = createLogger('app-action-bridge');

interface ConnectProfileEventDetail {
  profileId?: string;
  target?: 'terminal' | 'sftp';
  initialDirectory?: string;
  onConnectStart?: () => void;
  onConnectEnd?: () => void;
  onAttemptStarted?: (attemptId: string) => void;
}

/**
 * Live agent `app_action/dispatched` events intentionally remain card-only so
 * active or background turns never jump pages, exit Focus Mode, or open dialogs
 * unexpectedly. Users trigger agent app actions explicitly via their inline card.
 */
export function handleLiveAgentAppActionEvent(event: AgentSessionEvent): void {
  if (event.type !== 'app_action/dispatched') return;
}

export function handleDeepLinkDispatch(dispatch: DeepLinkDispatch): void {
  const result = dispatchAppAction(dispatch.action, {
    source: 'deepLink',
    actionId: dispatch.actionId,
    requiresFocus: true,
  });
  if (result.status === 'invalidPayload' || result.status === 'targetNotFound') {
    logger.warn(`Deep-link action ${dispatch.actionId} was not applied (${result.status}): ${result.detail ?? ''}`);
  }
}

/**
 * Listens to validated `shellspan://` deep links and root-level terminal
 * connect requests so SSH profile actions work even before lazy sections mount.
 * Live and replayed agent app actions remain card-only and execute only when
 * clicked by the user.
 */
export function useAppActionBridge(): void {
  const { connect } = useConnectSession();

  useEffect(() => {
    const handleConnectTerminalProfile = (event: Event): void => {
      const detail = (event as CustomEvent<ConnectProfileEventDetail>).detail;
      if (!detail?.profileId || detail.target === 'sftp') return;
      const profile = useProfileStore.getState().getProfile(detail.profileId);
      if (!profile) return;
      event.preventDefault();
      detail.onConnectStart?.();
      void connect(profile, {
        initialDirectory: detail.initialDirectory,
        onAttemptStarted: detail.onAttemptStarted,
      }).finally(() => {
        detail.onConnectEnd?.();
      });
    };
    document.addEventListener('shellspan:connect-profile', handleConnectTerminalProfile);
    return () => document.removeEventListener('shellspan:connect-profile', handleConnectTerminalProfile);
  }, [connect]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlistenDeepLink: (() => void) | undefined;

    void listenToDeepLink((event) => {
      if (disposed) return;
      handleDeepLinkDispatch(event.payload);
    }).then((dispose) => {
      if (disposed) {
        dispose();
      } else {
        unlistenDeepLink = dispose;
      }
    }).catch((error) => {
      logger.warn('Failed to attach deep-link bridge', error);
    });

    void invokeDrainPendingDeepLinks().then((pending) => {
      if (disposed) return;
      for (const item of pending) {
        handleDeepLinkDispatch(item);
      }
    }).catch((error) => {
      logger.warn('Failed to drain startup deep links', error);
    });

    return () => {
      disposed = true;
      unlistenDeepLink?.();
    };
  }, []);
}
