import { useEffect, useRef, useState } from 'react';
import { useI18n } from '@/hooks/useI18n';
import { aiErrorMessage } from '@/lib/ai/error-message';
import type { AiComposerState } from '@/lib/ai/composer-machine';
import type { AiSessionError, AiSessionSyncRecovery } from '@/lib/ai/session-adapter';
import { AiErrorNotice } from './ai-error-notice';
import { AiNoticeAction } from './ai-notice-action';
import { AiNoticeTransition } from './ai-notice-transition';

export interface AiWorkspaceErrorNoticesProps {
  readonly composerState?: AiComposerState;
  readonly syncError?: AiSessionError;
  readonly syncRecovery?: AiSessionSyncRecovery;
  readonly storageFaultAtSeq?: number;
  readonly animateOnMount?: boolean;
  readonly settling?: boolean;
  readonly onRetrySync?: () => Promise<void>;
  readonly onDismissError?: () => void;
}

/** Input and synchronization errors displayed above the composer. */
export function AiWorkspaceErrorNotices({
  composerState,
  syncError,
  syncRecovery,
  storageFaultAtSeq,
  animateOnMount = true,
  settling = false,
  onRetrySync,
  onDismissError,
}: AiWorkspaceErrorNoticesProps): React.ReactNode {
  const { t, locale } = useI18n();
  const drafts = composerState?.failedDrafts ?? [];
  // The reducer retains the same failure in lastError and failedDrafts. Render it once.
  const operationError = composerState?.lastError;
  const showOperationError = Boolean(
    operationError && operationError !== syncError
    && !drafts.some(failed => failed.error === operationError),
  );
  const prevOperationErrorRef = useRef<AiSessionError | null | undefined>(undefined);
  const [repeatPulse, setRepeatPulse] = useState<'a' | 'b' | null>(null);
  useEffect(() => {
    const prev = prevOperationErrorRef.current;
    prevOperationErrorRef.current = showOperationError ? operationError : null;
    if (!showOperationError || !operationError) {
      setRepeatPulse(null);
      return;
    }
    if (prev && prev !== operationError && prev.message === operationError.message) {
      setRepeatPulse((current) => (current === 'a' ? 'b' : 'a'));
    } else if (prev && prev.message !== operationError.message) {
      setRepeatPulse(null);
    }
  }, [operationError, showOperationError]);
  const retrying = syncRecovery?.retrying ?? false;

  return (
    <div
      data-slot="ai-workspace-error-notices"
      className="ai-workspace-error-notices flex w-full min-w-0 shrink-0 flex-col gap-1.5"
    >
      <AiNoticeTransition animateOnMount={animateOnMount} settling={settling}>
        {storageFaultAtSeq !== undefined ? (
          <AiErrorNotice title={t('ai.workspace.recovery.title')}>
            {t('ai.error.journalSettlementUnsaved')}
          </AiErrorNotice>
        ) : null}
      </AiNoticeTransition>
      <AiNoticeTransition animateOnMount={animateOnMount} settling={settling}>
        {syncError && storageFaultAtSeq === undefined ? (
          <AiErrorNotice
            title={t('ai.workspace.recovery.title')}
            action={onRetrySync && <AiNoticeAction
              className="inline-grid justify-items-end"
              disabled={retrying} aria-busy={retrying || undefined}
              onClick={() => { void onRetrySync(); }}>
              {/* Both labels size the same grid cell, keeping the notice from rewrapping. */}
              <span className="col-start-1 row-start-1 aria-hidden:invisible" aria-hidden={retrying}>
                {t('ai.error.streamSyncRetry')}
              </span>
              <span className="col-start-1 row-start-1 aria-hidden:invisible" aria-hidden={!retrying}>
                {t('ai.error.streamSyncRetrying')}
              </span>
            </AiNoticeAction>}
          >
            <span className="flex min-w-0 flex-col gap-1">
              <span>{t((syncRecovery?.attempts ?? 0) >= 3 ? 'ai.error.streamSyncPersistent' : 'ai.error.streamSyncFailed')}</span>
              {syncRecovery && <span className="text-muted-foreground">
                {t('ai.error.streamSyncAttempts', { count: syncRecovery.attempts })}
                {syncRecovery.lastSyncedAt !== undefined && <> · {t('ai.error.streamLastSynced', {
                  time: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
                    .format(syncRecovery.lastSyncedAt),
                })}</>}
              </span>}
            </span>
          </AiErrorNotice>
        ) : null}
      </AiNoticeTransition>
      <AiNoticeTransition animateOnMount={animateOnMount} settling={settling}>
        {showOperationError && operationError ? (
          <AiErrorNotice
            data-repeat-pulse={repeatPulse ?? undefined}
            title={t('ai.workspace.recovery.title')}
            action={onDismissError && (
              <AiNoticeAction
                aria-label={t('ai.workspace.recovery.dismiss')}
                onClick={onDismissError}
              >
                {t('ai.workspace.recovery.dismiss')}
              </AiNoticeAction>
            )}
          >
            {aiErrorMessage(operationError.message, t)}
          </AiErrorNotice>
        ) : null}
      </AiNoticeTransition>
    </div>
  );
}
