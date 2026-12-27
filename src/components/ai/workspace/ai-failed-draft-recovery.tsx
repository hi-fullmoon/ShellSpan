import { createContext, useEffect, useId, useRef, useState } from 'react';
import { CircleAlertIcon } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { aiErrorMessage } from '@/lib/ai/error-message';
import { cn } from '@/lib/utils';
import type { AiComposerState, AiFailedDraft, AiPendingSubmission } from '@/lib/ai/composer-machine';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import type { AiSessionSyncRecovery } from '@/lib/ai/session-adapter';
import { AiNoticeAction } from './ai-notice-action';

const BUSY_INDICATOR_DELAY_MS = 150;

export interface AiFailedDraftRecoveryProps {
  readonly composerState?: AiComposerState;
  readonly syncRecovery?: AiSessionSyncRecovery;
  readonly onRetrySync?: () => Promise<void>;
  readonly onRetryFailedDraft?: (id: string) => void;
  readonly onDiscardFailedDraft?: (id: string) => void;
  readonly failedDraftRetryBlockedReason?: string | null;
}

export const AiFailedDraftRecoveryContext = createContext<AiFailedDraftRecoveryProps>({});

/** Use the submission identity, never draft text or a translated error, to locate recovery. */
export function failedDraftForMessage(
  node: AiConversationNodeOf<'userMessage'>,
  drafts: readonly AiFailedDraft[],
): AiFailedDraft | undefined {
  if (node.delivery === 'committed') return undefined;
  return drafts.find(draft => draft.id === (node.clientSubmissionId ?? node.messageId));
}

export function retryingSubmissionForMessage(
  node: AiConversationNodeOf<'userMessage'>,
  pendingSubmissions: readonly AiPendingSubmission[],
): AiPendingSubmission | undefined {
  if (node.delivery !== 'pending' && node.delivery !== 'confirming') return undefined;
  const submissionId = node.clientSubmissionId ?? node.messageId;
  return pendingSubmissions.find(
    (item) => item.clientOperationId === submissionId && item.retryOf !== undefined,
  );
}

/** Keep failed-send recovery beside the original message. */
export function AiFailedDraftRecovery({
  failed,
  retrying = false,
  composerState,
  syncRecovery,
  onRetrySync,
  onRetryFailedDraft,
  onDiscardFailedDraft,
  failedDraftRetryBlockedReason = null,
}: AiFailedDraftRecoveryProps & {
  readonly failed: AiFailedDraft;
  readonly retrying?: boolean;
}): React.ReactNode {
  const { t } = useI18n();
  const reasonId = useId();
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const checkingRef = useRef(false);
  const [checking, setChecking] = useState(false);
  const [retryingVisible, setRetryingVisible] = useState(false);
  const prevRetryRef = useRef(retrying);
  const [repeatPulse, setRepeatPulse] = useState<'a' | 'b' | null>(null);
  useEffect(() => {
    if (!retrying) {
      setRetryingVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setRetryingVisible(true), BUSY_INDICATOR_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [retrying]);
  useEffect(() => {
    const wasRetrying = prevRetryRef.current;
    prevRetryRef.current = retrying;
    if (wasRetrying && !retrying) {
      setRepeatPulse((current) => (current === 'a' ? 'b' : 'a'));
    }
  }, [retrying]);
  const confirmationOnly = Boolean(failedDraftRetryBlockedReason && failed.error.deliveryUnknown);
  const showRetry = failed.error.retryable && Boolean(confirmationOnly ? onRetrySync : onRetryFailedDraft);
  const showDiscard = !failed.error.deliveryUnknown && Boolean(onDiscardFailedDraft);
  const showActions = showRetry || showDiscard;
  const showInlineRetrying = !confirmationOnly && retryingVisible;
  const actionLabel = t(confirmationOnly
    ? checking ? 'ai.workspace.messageConfirming' : 'ai.workspace.checkReceipt'
    : failed.error.deliveryUnknown ? 'ai.workspace.retryOriginal' : 'common.retry');
  const confirmReceipt = async (): Promise<void> => {
    if (!onRetrySync || checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    try { await onRetrySync(); }
    finally { checkingRef.current = false; setChecking(false); }
  };
  return (
    <div role="alert" data-ai-failed-draft={failed.id}
      data-repeat-pulse={repeatPulse ?? undefined}
      className={cn('ai-turn-error grid max-w-full min-w-0 items-center gap-x-1 rounded-lg bg-card px-2 py-0.5',
        showActions ? 'grid-cols-[14px_minmax(0,1fr)_auto]' : 'grid-cols-[14px_minmax(0,1fr)]')}>
      <CircleAlertIcon aria-hidden="true" />
      <div className="flex min-h-6 min-w-0 items-center [overflow-wrap:anywhere]">
        {failed.error.deliveryUnknown ? <span>{t('ai.workspace.messageUnconfirmed')}</span> : <Tooltip open={detailsOpen} onOpenChange={setDetailsOpen}>
          <TooltipTrigger data-ai-failed-details=""
            aria-describedby={detailsOpen ? detailsId : undefined}
            render={<span tabIndex={0} className="cursor-help focus-visible:underline" />}>
            {t('ai.workspace.messageNotSent')}
          </TooltipTrigger>
          <TooltipContent id={detailsId} role="tooltip" className="max-h-40 max-w-[min(20rem,calc(100vw-2rem))] overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
            {aiErrorMessage(failed.error.message, t)}
          </TooltipContent>
        </Tooltip>}
      </div>
      {showActions && <div className="flex shrink-0 items-center gap-1">
        {showRetry && <AiNoticeAction
          data-ai-failed-retry=""
          className="shrink-0"
          disabled={composerState?.phase === 'stopping' || (confirmationOnly
            ? checking || syncRecovery?.retrying : Boolean(failedDraftRetryBlockedReason) || showInlineRetrying)}
          aria-busy={(confirmationOnly ? checking : retrying) || undefined}
          aria-label={showInlineRetrying ? t('ai.error.recovery.retrying') : undefined}
          aria-describedby={failedDraftRetryBlockedReason ? reasonId : undefined}
          onClick={() => {
            if (confirmationOnly) void confirmReceipt();
            else if (!retrying) onRetryFailedDraft?.(failed.id);
          }}>
          {showInlineRetrying ? (
            <span className="inline-grid place-items-center">
              <span className="col-start-1 row-start-1 invisible" aria-hidden="true">{actionLabel}</span>
              <Spinner aria-hidden="true" className="col-start-1 row-start-1 size-3" />
            </span>
          ) : actionLabel}
        </AiNoticeAction>}
        {showDiscard && <AiNoticeAction
          data-ai-failed-discard=""
          className="shrink-0"
          disabled={composerState?.phase === 'stopping' || showInlineRetrying}
          onClick={() => { if (!retrying) onDiscardFailedDraft?.(failed.id); }}>
          {t('common.delete')}
        </AiNoticeAction>}
      </div>}
      {failed.error.retryable && failedDraftRetryBlockedReason && <span id={reasonId} className="col-start-2 -col-end-1 text-muted-foreground [overflow-wrap:anywhere]">
        {failedDraftRetryBlockedReason}
      </span>}
    </div>
  );
}
