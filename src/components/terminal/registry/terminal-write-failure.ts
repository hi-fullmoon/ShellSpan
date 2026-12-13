import { getErrorMessage } from '@/lib/error';
import type { LocaleKey } from '@/locales';

/** Maps a rejected PTY write to user-facing copy by its backend error code. */
export function terminalWriteFailureMessageKey(error: unknown): LocaleKey {
  const message = getErrorMessage(error);
  if (message.includes('TERMINAL_INPUT_BLOCKED_BY_AGENT')) return 'terminal.notice.writeBlockedByAgent';
  if (message.includes('TERMINAL_INPUT_RECOVERY_REQUIRED')) return 'terminal.notice.writeRecoveryRequired';
  return 'terminal.notice.writeFailedMessage';
}
