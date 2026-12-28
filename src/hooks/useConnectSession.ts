import { useCallback } from 'react';
import { useTerminalStore } from '@/stores/terminalStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useRecentProfilesStore } from '@/stores/recentProfilesStore';
import type { ConnectionProfile, LocalTerminalProfile } from '@/types';
import {
  buildSessionCreateRequest,
  invokeCloseSession,
  invokeCreateLocalSession,
} from '@/lib/ipc/tauri';
import { useToastStore } from '@/stores/toastStore';
import { createLogger } from '@/lib/logger';
import {
  isPasswordRequiredError,
  persistPromptedPassword,
  promptForMissingPassword,
  promptForPasswordFallback,
} from '@/lib/connections/password-prompt';
import { getErrorMessage, getToastErrorMessage } from '@/lib/error';
import {
  ensureKeychainKeyForProfile,
  getMissingKeychainKeyTarget,
  promptForMissingKeychainKey,
} from '@/lib/connections/keychain-key-prompt';
import { openHostKeyPrompt } from '@/lib/host/host-key-prompt';
import { useProfileStore } from '@/stores/profileStore';
import { usePortForwardStore } from '@/stores/portForwardStore';
import { t } from '@/locales';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { beginSshConnection } from '@/lib/terminal/ssh-connection-attempt';

export interface ConnectSessionOptions {
  insertAfterId?: string;
  pinned?: boolean;
  color?: string;
  initialDirectory?: string;
  connectionAttemptId?: string;
  onAttemptStarted?: (attemptId: string) => void;
}

type LocalSessionOptions = Pick<ConnectSessionOptions, 'insertAfterId' | 'onAttemptStarted' | 'initialDirectory'>;

const logger = createLogger('connect');

const inFlightTerminalConnects = new Set<string>();

function createPersistentSessionName(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto?.getRandomValues?.(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `ss-${hex === '0000000000000000' ? Math.random().toString(16).slice(2, 18).padEnd(16, '0') : hex}`;
}

export function useConnectSession(): {
  connect: (
    profile: ConnectionProfile,
    options?: ConnectSessionOptions,
  ) => Promise<void>;
  openLocal: (localProfile?: LocalTerminalProfile, options?: LocalSessionOptions) => Promise<void>;
} {
  const beginConnectionAttempt = useTerminalStore((state) => state.beginConnectionAttempt);
  const resolveConnectionAttempt = useTerminalStore((state) => state.resolveConnectionAttempt);
  const endConnectionAttempt = useTerminalStore((state) => state.endConnectionAttempt);
  const setActiveSection = useAppStore((state) => state.setActiveSection);

  const revealTerminalSection = useCallback((): void => {
    const agentWorkspace = useAgentWorkspaceStore.getState();
    if (agentWorkspace.enabled && (!agentWorkspace.terminalOpen || agentWorkspace.rightPaneTab !== 'terminal')) {
      agentWorkspace.setTerminalOpen(true);
    }
    setActiveSection('terminal');
  }, [setActiveSection]);

  const handleConnectionError = useCallback((
    error: unknown,
    retry: () => void,
  ): void => {
    if (
      typeof error === 'object' &&
      error !== null &&
      'type' in error
    ) {
      const typed = error as { type: string; payload?: Record<string, unknown> };
      if (typed.type === 'HostKeyUnknown' || typed.type === 'HostKeyMismatch') {
        const payload = typed.payload ?? {};
        const host = String(payload.host ?? '');
        const port = Number(payload.port ?? 22);
        logger.warn(`Host key verification prompt (${typed.type}) for ${host}:${port}`);
        openHostKeyPrompt({
          host,
          port,
          fingerprint: payload.fingerprint ? String(payload.fingerprint) : undefined,
          mismatch: typed.type === 'HostKeyMismatch',
          onTrusted: retry,
        });
        return;
      }
    }
    useToastStore.getState().addToast(getToastErrorMessage(error), 'error');
    logger.error('Connection failed', error);
  }, []);

  const connect: (
    profile: ConnectionProfile,
    options?: ConnectSessionOptions,
  ) => Promise<void> = useCallback(async (
    profile: ConnectionProfile,
    options?: ConnectSessionOptions,
  ): Promise<void> => {
    const trackInFlight = !options?.connectionAttemptId && Boolean(profile.id);
    if (trackInFlight) {
      if (inFlightTerminalConnects.has(profile.id)) {
        revealTerminalSection();
        return;
      }
      inFlightTerminalConnects.add(profile.id);
    }
    const originalSection = useAppStore.getState().activeSection;
    const originalAgentWorkspaceEnabled = useAgentWorkspaceStore.getState().enabled;
    const originalSessionId = useTerminalStore.getState().activeSessionId;
    let connectionAttemptId = options?.connectionAttemptId;
    let cancelled = false;
    let attempt: ReturnType<typeof beginSshConnection> | undefined;
    logger.info(`Connecting to ${profile.host}:${profile.port} as ${profile.username}`);

    try {
      let currentProfile = profile;
      let initialProfileWithSavedSecrets: ConnectionProfile | undefined;
      let keyPromptShown = false;
      let passwordFallbackShown = false;

      while (true) {
        if (attempt?.signal.aborted) return;
        const usesSystemOpenSsh = currentProfile.transportMode === 'systemOpenSsh';
        const profileWithSavedSecrets = usesSystemOpenSsh
          ? currentProfile
          : await useProfileStore.getState().ensurePassword(currentProfile);
        initialProfileWithSavedSecrets ??= profileWithSavedSecrets;
        const profileWithPassword = usesSystemOpenSsh
          ? profileWithSavedSecrets
          : await promptForMissingPassword(profileWithSavedSecrets);
        if (!profileWithPassword) {
          cancelled = true;
          logger.info('Connection cancelled by user (password dialog dismissed)');
          return;
        }

        const ensuredProfile = usesSystemOpenSsh
          ? profileWithPassword
          : await ensureKeychainKeyForProfile(profileWithPassword);
        if (!ensuredProfile) {
          cancelled = true;
          logger.info('Connection cancelled by user (key prompt dismissed)');
          return;
        }

        const preparedProfile = ensuredProfile;
        if (attempt?.signal.aborted) return;
        const persistentSessionName = preparedProfile.persistentSession
          ? createPersistentSessionName()
          : undefined;
        connectionAttemptId = beginConnectionAttempt({
          title: profile.name || profile.host,
          host: profile.host,
          port: profile.port,
          username: profile.username,
          profileId: profile.id,
          persistentSessionName,
          insertAfterId: options?.insertAfterId,
          pinned: options?.pinned,
          color: options?.color,
        }, connectionAttemptId);
        attempt ??= beginSshConnection(connectionAttemptId);
        options?.onAttemptStarted?.(connectionAttemptId);
        revealTerminalSection();

        try {
          const summary = await attempt.connect(
            {
              ...buildSessionCreateRequest(
                preparedProfile,
                120,
                30,
                undefined,
                options?.initialDirectory,
                persistentSessionName,
              ),
              initialDirectory: options?.initialDirectory,
            },
          );
          if (!summary) return;
          resolveConnectionAttempt(connectionAttemptId, summary, profile.id);
          await persistPromptedPassword(initialProfileWithSavedSecrets, preparedProfile);
          void usePortForwardStore
            .getState()
            .startAutoForOwner(preparedProfile, `terminal:${summary.sessionId}`);
          logger.info(`Connected to ${profile.host}:${profile.port} (session ${summary.sessionId})`);
          useRecentProfilesStore.getState().touchProfile(profile.id);
          return;
        } catch (error) {
          const message = getErrorMessage(error);
          if (message === 'SSH interactive authentication cancelled') {
            cancelled = true;
            return;
          }
          if (
            !passwordFallbackShown &&
            preparedProfile.authMethod === 'auto' &&
            isPasswordRequiredError(error)
          ) {
            const recovered = await promptForPasswordFallback(preparedProfile);
            if (!recovered) {
              cancelled = true;
              logger.info('Connection cancelled by user (fallback password prompt dismissed)');
              return;
            }
            passwordFallbackShown = true;
            currentProfile = recovered;
            continue;
          }
          const missingKeyTarget = getMissingKeychainKeyTarget(preparedProfile, message);
          if (
            !keyPromptShown &&
            missingKeyTarget
          ) {
            const recovered = await promptForMissingKeychainKey(
              preparedProfile,
              missingKeyTarget,
            );
            if (!recovered) {
              cancelled = true;
              logger.info('Connection cancelled by user (key prompt dismissed)');
              return;
            }
            keyPromptShown = true;
            currentProfile = recovered;
            continue;
          }

          handleConnectionError(error, () => {
            void connect(preparedProfile, options);
          });
          const errorType = typeof error === 'object' && error !== null && 'type' in error
            ? error.type : undefined;
          if (errorType !== 'HostKeyUnknown' && errorType !== 'HostKeyMismatch') {
            useTerminalStore.getState().setStatus(connectionAttemptId, {
              sessionId: connectionAttemptId,
              status: 'error',
              message: getToastErrorMessage(error),
            });
          }
          return;
        }
      }
    } finally {
      if (trackInFlight) {
        inFlightTerminalConnects.delete(profile.id);
      }
      attempt?.finish();
      if (connectionAttemptId) {
        const terminal = useTerminalStore.getState();
        // Only restore navigation while this attempt still owns the selection.
        // A different tab or connection selected during the prompt takes priority.
        if (cancelled && terminal.activeSessionId === connectionAttemptId) {
          if (originalSessionId === null || terminal.sessions.some(
            (session) => session.sessionId === originalSessionId,
          )) {
            terminal.setActiveSession(originalSessionId);
          }
          if (useAppStore.getState().activeSection === 'terminal') {
            const agentWorkspaceNow = useAgentWorkspaceStore.getState();
            if (!agentWorkspaceNow.enabled || originalAgentWorkspaceEnabled) {
              setActiveSection(originalSection);
            }
          }
        }
        endConnectionAttempt(connectionAttemptId);
      }
    }
  }, [beginConnectionAttempt, endConnectionAttempt, handleConnectionError, resolveConnectionAttempt, revealTerminalSection, setActiveSection]);

  const openLocal = useCallback(async (localProfile?: LocalTerminalProfile, options?: LocalSessionOptions): Promise<void> => {
    const connectionAttemptId = beginConnectionAttempt({
      title: t('terminal.newSession.localTerminal'),
      host: '',
      port: 0,
      username: '',
      insertAfterId: options?.insertAfterId,
    });
    revealTerminalSection();
    try {
      options?.onAttemptStarted?.(connectionAttemptId);
      const dimensions = await terminalRegistry.measureInitialDimensions(connectionAttemptId);
      if (!useTerminalStore.getState().sessions.some((session) => session.sessionId === connectionAttemptId)) return;
      const summary = localProfile || options?.initialDirectory
        ? await invokeCreateLocalSession(
            dimensions?.cols,
            dimensions?.rows,
            undefined,
            undefined,
            localProfile,
            options?.initialDirectory,
          )
        : await invokeCreateLocalSession(dimensions?.cols, dimensions?.rows);
      if (!useTerminalStore.getState().sessions.some((session) => session.sessionId === connectionAttemptId)) {
        void invokeCloseSession(summary.sessionId).catch(() => {});
        return;
      }
      resolveConnectionAttempt(connectionAttemptId, summary);
    } catch (error) {
      useToastStore.getState().addToast(getToastErrorMessage(error), 'error');
    } finally {
      endConnectionAttempt(connectionAttemptId);
    }
  }, [beginConnectionAttempt, endConnectionAttempt, resolveConnectionAttempt, revealTerminalSection]);

  return {
    connect,
    openLocal,
  };
}
