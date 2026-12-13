import type { AiSessionError } from './session-adapter';
import type { LocaleKey } from '@/locales';

export class AiAdmissionUnconfirmedError extends Error {
  constructor() {
    super('AGENT_ADMISSION_UNCONFIRMED');
  }
}

export class AiPreparationTimeoutError extends Error {
  constructor() {
    super('AGENT_PREPARATION_TIMEOUT');
  }
}

export function sessionArchiveErrorMessage(error: unknown, t: (key: LocaleKey) => string): string {
  const { message } = normalizeAiSessionError(error);
  return t(/AGENT_SESSION_ARCHIVE_BUSY|a running Agent Session cannot be archived|only an ended Agent Session can be archived/.test(message)
    ? 'ai.workspace.sessions.archiveBusy'
    : 'ai.workspace.sessions.archiveFailed');
}

/** Convert Agent Runtime, Tauri, and transport failures into one recoverable UI error. */
export function normalizeAiSessionError(error: unknown): AiSessionError {
  if (error instanceof AiAdmissionUnconfirmedError) {
    return { kind: 'unknown', message: error.message, retryable: true, deliveryUnknown: true };
  }
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : JSON.stringify(error);
  const text = message.toLowerCase();
  const revision = /current revision\s+(\d+)/i.exec(message);
  if (text.startsWith('subagentbudgetexhausted:')) {
    return { kind: 'terminal', message, retryable: false };
  }
  if (/unauthori[sz]ed|forbidden|api key|authentication|401|403/.test(text)) {
    return { kind: 'auth', message, retryable: true };
  }
  if (/rate.?limit|too many requests|429/.test(text)) {
    return { kind: 'rateLimit', message, retryable: true };
  }
  if (/offline|network|connection|disconnected|unreachable/.test(text)) {
    return { kind: 'offline', message, retryable: true };
  }
  if (/conflict|already|in progress|busy|409/.test(text)) {
    return {
      kind: 'conflict',
      message,
      retryable: true,
      ...(revision ? { currentRevision: Number(revision[1]) } : {}),
    };
  }
  if (/cancelled|canceled|abort/.test(text)) {
    return { kind: 'cancelled', message, retryable: false };
  }
  if (/(?:^|\s)terminal (?:agent|parent|child|fleet|state|status)|\bended\b|completed session|closed session/.test(text)) {
    return { kind: 'terminal', message, retryable: false };
  }
  return { kind: 'unknown', message, retryable: true };
}
