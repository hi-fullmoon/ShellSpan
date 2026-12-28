import { useCallback } from 'react';
import { isSessionClosing } from './useCloseTerminal';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import {
  buildSessionCreateRequest,
  invokeCloseSession,
  invokeCreateLocalSession,
} from '@/lib/ipc/tauri';
import { createLogger } from '@/lib/logger';
import { terminalRegistry, type RebindSessionOptions } from '@/components/terminal/registry/terminal-registry';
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
import { openHostKeyPrompt, releaseSessionError } from '@/lib/host/host-key-prompt';
import { useHostKeyDialogStore } from '@/stores/hostKeyDialogStore';
import { usePortForwardStore } from '@/stores/portForwardStore';
import { useAppStore } from '@/stores/appStore';
import { useToastStore } from '@/stores/toastStore';
import { useKeychainStore } from '@/stores/keychainStore';
import { useI18n } from '@/hooks/useI18n';
import { beginSshConnection } from '@/lib/terminal/ssh-connection-attempt';
import type { ConnectionProfile, SessionSummary } from '@/types';

const logger = createLogger('reconnect');

// Sessions with a reconnect in flight (password prompt + session creation);
// a concurrent reconnect for the same session is ignored.
const reconnectInFlight = new Set<string>();
const AUTO_RECONNECT_DELAYS_MS = [0, 3_000, 6_000, 12_000, 24_000] as const;
const BROKER_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function brokerReconnectPredecessor(session: TerminalSession): string | undefined {
  return typeof session.terminalSessionId === 'string'
    && BROKER_IDENTIFIER_PATTERN.test(session.terminalSessionId)
    && Number.isSafeInteger(session.terminalGeneration)
    && (session.terminalGeneration ?? 0) >= 1
    ? session.sessionId
    : undefined;
}

function reconnectInitialDirectory(
  session: TerminalSession,
  options?: RebindSessionOptions,
): string | undefined {
  if (options?.resetBuffer) return undefined;
  const dir = session.currentDirectory?.trim();
  if (!dir || /[\u0000-\u001f\u007f]/.test(dir)) return undefined;
  return dir;
}

function isInvalidWorkingDirectoryError(error: unknown): boolean {
  return /working directory must be an existing absolute directory/i.test(getErrorMessage(error));
}

function hasSilentReconnectCredentials(profile: ConnectionProfile): boolean {
  if (profile.transportMode === 'systemOpenSsh') return true;
  if (profile.authMethod === 'password' && !profile.password) return false;
  if (profile.authMethod === 'keyboardInteractive') return false;
  if (profile.jumpHost?.authMethod === 'password' && !profile.jumpHost.password) return false;
  if (profile.jumpHost?.authMethod === 'keyboardInteractive') return false;
  return true;
}

async function canSilentlyUseKeychainKeys(profile: ConnectionProfile): Promise<boolean> {
  const mainKeyId = profile.authMethod === 'key' ? profile.keychainKeyId : undefined;
  const jumpKeyId = profile.jumpHost?.authMethod === 'key' ? profile.jumpHost.keychainKeyId : undefined;
  if (!mainKeyId && !jumpKeyId) return true;

  const keychain = useKeychainStore.getState();
  if (!keychain.initialized) {
    try {
      await keychain.hydrate();
    } catch {
      return false;
    }
  }
  const latest = useKeychainStore.getState();
  if (latest.loadError) return false;
  const keyExists = (id: string): boolean => latest.keys.some((key) => key.id === id);
  if (mainKeyId && !keyExists(mainKeyId)) return false;
  if (jumpKeyId && !keyExists(jumpKeyId)) return false;
  return true;
}

function retryableConnectionError(error: unknown): boolean {
  const type = typeof error === 'object' && error !== null && 'type' in error
    ? String(error.type) : '';
  if (type === 'HostKeyUnknown' || type === 'HostKeyMismatch') return false;
  const message = getErrorMessage(error);
  if (/auth|host.?key|credential|password|permission|denied/i.test(message)) return false;
  return /connect|network|offline|unreachable|timeout|timed out|reset|refused|broken pipe/i.test(message);
}

function parseHostKeyError(
  error: unknown,
  fallbackHost: string,
  fallbackPort: number,
): { host: string; port: number; fingerprint?: string; mismatch: boolean } | null {
  if (typeof error !== 'object' || error === null || !('type' in error)) return null;
  const typed = error as { type?: unknown; payload?: Record<string, unknown> };
  if (typed.type !== 'HostKeyUnknown' && typed.type !== 'HostKeyMismatch') return null;
  const payload = typed.payload ?? {};
  const host = typeof payload.host === 'string' && payload.host ? payload.host : fallbackHost;
  const port = typeof payload.port === 'number' && Number.isFinite(payload.port)
    ? payload.port
    : fallbackPort;
  return {
    host,
    port,
    fingerprint: typeof payload.fingerprint === 'string' && payload.fingerprint
      ? payload.fingerprint
      : undefined,
    mismatch: typed.type === 'HostKeyMismatch',
  };
}

function waitForConnectionRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      window.clearTimeout(timer);
      window.removeEventListener('online', finish);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = window.setTimeout(finish, delayMs);
    window.addEventListener('online', finish, { once: true });
    signal.addEventListener('abort', finish, { once: true });
  });
}

export type ReconnectSessionOptions = RebindSessionOptions;

export function useReconnectSession(): (
  sessionId: string,
  automatic?: boolean,
  options?: ReconnectSessionOptions,
) => Promise<void> {
  const { t } = useI18n();
  return useCallback(async function reconnect(
    sessionId: string,
    automatic = false,
    options?: ReconnectSessionOptions,
  ): Promise<void> {
    if (reconnectInFlight.has(sessionId)) {
      logger.info(`Reconnect already in flight for session ${sessionId}, ignoring`);
      return;
    }

    const session = useTerminalStore
      .getState()
      .sessions.find((s) => s.sessionId === sessionId);
    if (!session || session.pendingConnection) {
      return;
    }
    if (automatic && (session.readOnly || session.nativeRecoveryRequired)) {
      logger.info(`Skipping automatic reconnect for guarded session ${sessionId}`);
      useTerminalStore.getState().setReconnecting(sessionId, false);
      return;
    }

    reconnectInFlight.add(sessionId);
    let connection: ReturnType<typeof beginSshConnection> | undefined;
    try {
      const { setReconnecting, setStatus, reconnectSession } = useTerminalStore.getState();
      // Create the replacement session at the terminal's current size so the
      // follow-up resize is a no-op; otherwise the SIGWINCH makes the remote
      // shell redraw its prompt, showing duplicated prompt lines.
      const controller = terminalRegistry.get(sessionId);
      const cols = controller?.terminal.cols ?? 120;
      const rows = controller?.terminal.rows ?? 30;
      // Restored workspace rows intentionally have no broker identity. The
      // backend must attach those transports as fresh logical sessions after
      // restart instead of resolving an ephemeral predecessor.
      const replacesSessionId = brokerReconnectPredecessor(session);
      const initialDirectory = reconnectInitialDirectory(session, options);
      const wasDisconnected = session.status === 'disconnected' || session.status === 'error';

      // Sessions without a profile are local shells; recreate them directly.
      if (!session.profileId) {
        const predecessorConnected = (): boolean => useTerminalStore.getState().sessions
          .some((item) => item.sessionId === sessionId && item.status === 'connected');
        const restoringLocal = Boolean(session.pendingLocalRestore);
        setReconnecting(sessionId, true);
        logger.info(`Reconnecting local session ${sessionId}`);
        try {
          const localProfile = session.ptyInfo?.localProfile ?? session.localProfile;
          const createLocal = (directory?: string): Promise<SessionSummary> => (
            localProfile || directory
              ? invokeCreateLocalSession(cols, rows, replacesSessionId, undefined, localProfile, directory)
              : invokeCreateLocalSession(cols, rows, replacesSessionId)
          );
          let summary: SessionSummary;
          try {
            summary = await createLocal(initialDirectory);
          } catch (error) {
            if (!initialDirectory || !isInvalidWorkingDirectoryError(error)) {
              throw error;
            }
            logger.warn(
              `Saved working directory for local session ${sessionId} is unavailable; falling back to default directory`,
              error,
            );
            summary = await createLocal(undefined);
          }

          if (isSessionClosing(sessionId) || !useTerminalStore.getState().sessions.some((item) => item.sessionId === sessionId)) {
            logger.info(`Discarding replacement local session ${summary.sessionId}; source ${sessionId} was closed`);
            await invokeCloseSession(summary.sessionId).catch((error) => {
              logger.warn(`Failed to close orphaned replacement session ${summary.sessionId}`, error);
            });
            return;
          }
          terminalRegistry.rebindSession(sessionId, summary.sessionId, summary.ptyInfo, options);
          reconnectSession(sessionId, summary);
          logger.info(`Reconnected local session ${sessionId} as session ${summary.sessionId}`);
          if (!restoringLocal) {
            invokeCloseSession(sessionId).catch((error) => {
              logger.warn(`Failed to close replaced session ${sessionId}`, error);
            });
          }
        } catch (error) {
          logger.error(`Failed to reconnect local session ${sessionId}`, error);
          const message = getToastErrorMessage(error);
          if (predecessorConnected()) useToastStore.getState().addToast(message, 'error');
          else setStatus(sessionId, { sessionId, status: 'error', message });
        }
        return;
      }

      const profile = useProfileStore.getState().getProfile(session.profileId);
      if (!profile) {
        return;
      }

      const profileWithSavedSecrets = await useProfileStore
        .getState()
        .ensurePassword(profile);
      let preparedProfile: ConnectionProfile;
      if (automatic) {
        if (!hasSilentReconnectCredentials(profileWithSavedSecrets)
          || !(await canSilentlyUseKeychainKeys(profileWithSavedSecrets))) {
          logger.info(`Skipping automatic reconnect for ${sessionId}; interactive credentials required`);
          controller?.writeDisconnectedHint();
          return;
        }
        preparedProfile = profileWithSavedSecrets;
      } else {
        const profileWithPassword = await promptForMissingPassword(profileWithSavedSecrets);
        if (!profileWithPassword) {
          logger.info(`Reconnect cancelled by user for session ${sessionId}`);
          return;
        }

        const profileWithKey = await ensureKeychainKeyForProfile(profileWithPassword);
        if (!profileWithKey) {
          logger.info(`Reconnect cancelled by user for session ${sessionId}`);
          return;
        }
        preparedProfile = profileWithKey;
      }
      let activeProfile = preparedProfile;
      if (isSessionClosing(sessionId) || !useTerminalStore.getState().sessions.some((item) => item.sessionId === sessionId)) return;
      connection = beginSshConnection(sessionId, 'replacement');

      setReconnecting(sessionId, true);
      logger.info(`Reconnecting session ${sessionId} (${profile.host}:${profile.port})`);
      const predecessorConnected = (): boolean => useTerminalStore.getState().sessions
        .some((item) => item.sessionId === sessionId && item.status === 'connected');
      const updateReconnectStatus = (status: 'connecting' | 'disconnected', message: string): void => {
        if (!predecessorConnected()) setStatus(sessionId, { sessionId, status, message });
      };
      const persistentSessionName = session.persistentSessionName;
      const createRequest = (targetProfile: ConnectionProfile) => {
        if (persistentSessionName) {
          return buildSessionCreateRequest(
            targetProfile,
            cols,
            rows,
            replacesSessionId,
            initialDirectory,
            persistentSessionName,
          );
        }
        return initialDirectory
          ? buildSessionCreateRequest(targetProfile, cols, rows, replacesSessionId, initialDirectory)
          : buildSessionCreateRequest(targetProfile, cols, rows, replacesSessionId);
      };
      const replaceSession = async (
        summary: SessionSummary,
      ): Promise<void> => {
        if (isSessionClosing(sessionId) || !useTerminalStore.getState().sessions.some((item) => item.sessionId === sessionId)) {
          logger.info(`Discarding replacement session ${summary.sessionId}; source ${sessionId} was closed`);
          await invokeCloseSession(summary.sessionId).catch((error) => {
            logger.warn(`Failed to close orphaned replacement session ${summary.sessionId}`, error);
          });
          return;
        }
        if (wasDisconnected && !options?.resetBuffer) {
          controller?.writeReconnectedNotice(initialDirectory);
        }
        terminalRegistry.rebindSession(sessionId, summary.sessionId, summary.ptyInfo, options);
        reconnectSession(sessionId, summary, profile.id);
        invokeCloseSession(sessionId).catch((error) => {
          logger.warn(`Failed to close replaced session ${sessionId}`, error);
        });
        await persistPromptedPassword(profileWithSavedSecrets, activeProfile);
        const replacement = useTerminalStore.getState().sessions.find(
          (item) => item.sessionId === summary.sessionId,
        );
        if (!replacement || replacement.status === 'error' || replacement.status === 'disconnected') {
          return;
        }
        void usePortForwardStore
          .getState()
          .startAutoForOwner(activeProfile, `terminal:${summary.sessionId}`);
        logger.info(`Reconnected session ${sessionId} as session ${summary.sessionId}`);
      };

      const limit = automatic ? AUTO_RECONNECT_DELAYS_MS.length : 1;
      let keyRecoveryUsed = false;
      let passwordFallbackUsed = false;
      for (let attempt = 0; attempt < limit; attempt += 1) {
        if (attempt > 0) {
          const delayMs = AUTO_RECONNECT_DELAYS_MS[attempt];
          updateReconnectStatus('connecting', t('terminal.notice.reconnectRetryIn', { seconds: delayMs / 1_000 }));
          await waitForConnectionRetry(delayMs, connection.signal);
          if (connection.signal.aborted) return;
          if (isSessionClosing(sessionId) || !useTerminalStore.getState().sessions.some((item) => item.sessionId === sessionId)) return;
          if (!useAppStore.getState().terminalAutoReconnect) {
            updateReconnectStatus('disconnected', t('terminal.notice.pressEnterReconnect'));
            return;
          }
        }
        updateReconnectStatus('connecting', t('terminal.notice.reconnectingLabel'));
        try {
          const summary = await connection.connect(createRequest(activeProfile));
          if (!summary) return;
          await replaceSession(summary);
          return;
        } catch (failure) {
          if (connection.signal.aborted) return;
          let error: unknown = failure;
          if (
            !automatic &&
            !passwordFallbackUsed &&
            activeProfile.authMethod === 'auto' &&
            isPasswordRequiredError(error)
          ) {
            passwordFallbackUsed = true;
            const recoveredProfile = await promptForPasswordFallback(activeProfile);
            if (!recoveredProfile) {
              logger.info(`Reconnect cancelled by user for session ${sessionId}`);
              updateReconnectStatus('disconnected', t('terminal.notice.pressEnterReconnect'));
              return;
            }
            activeProfile = recoveredProfile;
            try {
              const summary = await connection.connect(createRequest(activeProfile));
              if (!summary) return;
              await replaceSession(summary);
              return;
            } catch (retryError) {
              error = retryError;
            }
          }
          const missingKeyTarget = !automatic && !keyRecoveryUsed
            ? getMissingKeychainKeyTarget(activeProfile, getErrorMessage(error)) : null;
          if (missingKeyTarget) {
            keyRecoveryUsed = true;
            const recoveredProfile = await promptForMissingKeychainKey(activeProfile, missingKeyTarget);
            if (!recoveredProfile) {
              logger.info(`Reconnect cancelled by user for session ${sessionId}`);
              updateReconnectStatus('disconnected', t('terminal.notice.pressEnterReconnect'));
              return;
            }
            activeProfile = recoveredProfile;
            try {
              const summary = await connection.connect(createRequest(activeProfile));
              if (!summary) return;
              await replaceSession(summary);
              return;
            } catch (retryError) {
              error = retryError;
            }
          }
          if (automatic && attempt + 1 < limit && retryableConnectionError(error)) {
            logger.warn(`Reconnect attempt ${attempt + 1} failed for ${sessionId}`, error);
            continue;
          }
          const hostKeyError = parseHostKeyError(error, activeProfile.host, activeProfile.port);
          if (hostKeyError) {
            if (isSessionClosing(sessionId) || !useTerminalStore.getState().sessions.some((item) => item.sessionId === sessionId)) {
              const hostKeyState = useHostKeyDialogStore.getState();
              if (
                hostKeyState.dialog.open
                && hostKeyState.errorSessionId
                && hostKeyState.dialog.host === hostKeyError.host
                && hostKeyState.dialog.port === hostKeyError.port
                && !useTerminalStore.getState().sessions.some((item) => item.sessionId === hostKeyState.errorSessionId)
              ) {
                releaseSessionError(hostKeyState.errorSessionId);
                hostKeyState.closeDialog();
              }
              return;
            }
            logger.warn(
              `Host key verification prompt (${hostKeyError.mismatch ? 'HostKeyMismatch' : 'HostKeyUnknown'}) for reconnect session ${sessionId} ${hostKeyError.host}:${hostKeyError.port}`,
            );
            updateReconnectStatus('disconnected', t('terminal.notice.pressEnterReconnect'));
            openHostKeyPrompt({
              ...hostKeyError,
              onTrusted: () => {
                void reconnect(sessionId, false, options);
              },
            });
            return;
          }
          logger.error(`Failed to reconnect session ${sessionId}`, error);
          const message = getToastErrorMessage(error);
          if (predecessorConnected()) useToastStore.getState().addToast(message, 'error');
          else setStatus(sessionId, { sessionId, status: 'error', message });
          return;
        }
      }
    } finally {
      const terminal = useTerminalStore.getState();
      if (connection?.signal.aborted && terminal.sessions.some(
        (item) => item.sessionId === sessionId && item.status === 'connecting',
      )) {
        terminal.setStatus(sessionId, {
          sessionId, status: 'disconnected', message: t('terminal.notice.pressEnterReconnect'),
        });
      }
      connection?.finish();
      terminal.setReconnecting(sessionId, false);
      reconnectInFlight.delete(sessionId);
    }
  }, [t]);
}
