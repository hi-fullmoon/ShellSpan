import { CircleAlertIcon, TriangleAlertIcon } from 'lucide-react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { useI18n } from '@/hooks/useI18n';
import { cn } from '@/lib/utils';
import { AiToolCopyButton } from './ai-tool-presentation';
import { AiNoticeAction } from './ai-notice-action';
import { AI_CONTENT_CODE_CLASS, AI_NOTICE_ACTION_ROW_CLASS, AI_NOTICE_COPY_CLASS, AI_NOTICE_COPY_WITH_ACTION_CLASS } from './ai-style-classes';

export function AiQueueNotice({ conflict, error, retrying = false, onRetry, onDismiss }: {
  readonly conflict: boolean;
  readonly error: string | null;
  readonly retrying?: boolean;
  readonly onRetry?: () => void;
  readonly onDismiss?: () => void;
}): React.ReactNode {
  const { t } = useI18n();
  const Icon = conflict ? TriangleAlertIcon : CircleAlertIcon;
  return (
    <Alert variant={conflict ? 'warning' : 'default'} size="sm" className={cn('min-w-0', !conflict && 'ai-queue-failure-notice')}>
      <Icon aria-hidden="true" />
      <AlertTitle className="min-w-0 break-words">
        {t(conflict ? 'ai.workspace.queue.conflict' : 'ai.workspace.queue.failure')}
      </AlertTitle>
      <AlertDescription className="min-w-0">
        <div className={AI_NOTICE_ACTION_ROW_CLASS}>
          <span className={cn(AI_NOTICE_COPY_CLASS, (onRetry || onDismiss) && AI_NOTICE_COPY_WITH_ACTION_CLASS)}>
            {t(conflict ? 'ai.workspace.queue.conflictHint' : 'ai.workspace.queue.failureHint')}
          </span>
          {onRetry && <AiNoticeAction onClick={onRetry} disabled={retrying} aria-busy={retrying || undefined}>
            {t('common.retry')}
          </AiNoticeAction>}
          {onDismiss && <AiNoticeAction className={onRetry ? 'ml-1.5' : undefined} onClick={onDismiss} disabled={retrying}>
            {t('common.dismiss')}
          </AiNoticeAction>}
        </div>
        {error && <Collapsible className="min-w-0">
          <CollapsibleTrigger render={<AiNoticeAction />}>
            {t('ai.workspace.queue.errorDetails')}
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="ai-queue-notice-preview ai-tool-content-region relative mt-1 min-w-0 overflow-hidden" data-ai-copy-region>
              <div className={cn(AI_CONTENT_CODE_CLASS, 'max-h-65 overflow-y-auto whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]')} tabIndex={0}>{error}</div>
              <AiToolCopyButton text={error} label={t('ai.workspace.tool.copyOutput')} />
            </div>
          </CollapsibleContent>
        </Collapsible>}
      </AlertDescription>
    </Alert>
  );
}
