import type { LocaleKey } from '@/locales';

/** Classify runtime diagnostics without exposing provider payloads in the summary. */
export function requestErrorMessageKey(message: string): LocaleKey {
  const text = message.toLowerCase();
  if (text.startsWith('journalwritefailed')) return 'ai.error.journalWriteFailed';
  if (text.includes('terminaltargetunavailable')) return 'ai.error.terminalTargetUnavailable';
  if (text.includes('invalid_model_token_budget:')) return 'ai.error.modelInputBudgetInvalid';
  if (text.includes('contextbudgetexceeded:') || text.includes('compaction remained above') || text.includes('contexttoolarge')) return 'ai.error.contextBudgetExceeded';
  if (text.includes('model_not_found') || /model .+ does not exist/.test(text)) return 'ai.error.modelUnavailable';
  if (text.includes('semantic summary unavailable')) return 'ai.error.summaryUnavailable';
  if (/\b(401|403)\b|unauthorized|authentication|invalid_api_key/.test(text)) return 'ai.error.authentication';
  if (/\b429\b|rate.?limit/.test(text)) return 'ai.error.rateLimited';
  if (/timeout|timed out/.test(text)) return 'ai.error.timeout';
  if (/network|connection|unreachable/.test(text)) return 'ai.error.connection';
  if (/\b404\b|http_404/.test(text)) return 'ai.error.notFound';
  if (text.includes('malformed_tool_markup')) return 'ai.error.malformedToolMarkup';
  if (text.startsWith('steplimitexceeded:')) return 'ai.error.stepLimitExceededGeneric';
  return 'ai.error.generic';
}

/** Retry reasons are runtime diagnostics, never user-authored conversation text. */
export function requestRetryMessageKey(reason: string): LocaleKey {
  const key = requestErrorMessageKey(reason);
  return key === 'ai.error.generic' ? 'ai.workspace.retryReason.generic' : key;
}
