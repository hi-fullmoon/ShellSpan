import { useEffect, useState } from 'react';
import { CheckIcon, CircleAlertIcon, SquareIcon } from 'lucide-react';
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { cn } from '@/lib/utils';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import { AI_DISCLOSURE_LEADING_CLASS } from './ai-style-classes';

function formatCompactionTokens(value: number): string {
  const scaled = (candidate: number): string => {
    const rounded = candidate >= 100 ? Math.round(candidate) : Math.round(candidate * 10) / 10;
    return String(rounded);
  };
  if (value < 1_000) return String(Math.round(value));
  if (value < 999_500) return `${scaled(value / 1_000)}K`;
  return `${scaled(value / 1_000_000)}M`;
}

export function AiCompactionStatus({
  node,
  inTurnProcess = false,
}: {
  readonly node: AiConversationNodeOf<'compaction'>;
  readonly inTurnProcess?: boolean;
}) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  const active = node.state === 'running';
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active, node.compactionId]);
  const elapsed = active && node.startedAtUnixMs !== null
    ? Math.max(0, now - node.startedAtUnixMs) : node.durationMs;
  const seconds = elapsed === null ? null : Math.floor(elapsed / 1_000);
  const time = seconds === null ? null : seconds < 60
    ? t('ai.workspace.duration.seconds', { seconds })
    : t('ai.workspace.duration.minutes', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
  const tokenRange = node.state === 'completed'
    && node.beforeInputTokens !== undefined
    && node.afterInputTokens !== undefined
    && Number.isFinite(node.beforeInputTokens) && node.beforeInputTokens >= 0
    && Number.isFinite(node.afterInputTokens) && node.afterInputTokens >= 0
    ? {
        before: formatCompactionTokens(node.beforeInputTokens),
        after: formatCompactionTokens(node.afterInputTokens),
      }
    : null;
  const Icon = node.state === 'completed' ? CheckIcon : node.state === 'failed' ? CircleAlertIcon : SquareIcon;
  const standaloneBoundary = !inTurnProcess && node.state === 'completed';
  return (
    <Marker
      variant={standaloneBoundary ? 'separator' : 'default'}
      className={cn(
        'ai-turn-status min-h-6 min-w-0 max-w-full gap-1',
        standaloneBoundary && 'my-1',
      )}
      role="status"
      aria-live="polite"
      data-ai-compaction-status={node.state}
      data-ai-compaction-boundary={standaloneBoundary ? 'true' : undefined}
      aria-busy={active}
    >
      <span
        className={cn(
          'inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-1 gap-y-0.5',
          standaloneBoundary ? 'justify-center' : 'justify-start',
        )}
      >
        <span className={cn('inline-flex min-w-0 items-center', inTurnProcess ? 'gap-0' : 'gap-1')}>
          <MarkerIcon className={inTurnProcess ? AI_DISCLOSURE_LEADING_CLASS : undefined}>
            {active ? <Spinner aria-hidden="true" /> : <Icon aria-hidden="true" />}
          </MarkerIcon>
          <MarkerContent className={active ? 'shimmer' : undefined}>{t(`ai.workspace.compaction.${node.state}`)}</MarkerContent>
        </span>
        {tokenRange !== null && (
          <span className="inline-flex shrink-0 items-center gap-1 text-xs tabular-nums">
            <span aria-hidden="true" className="shrink-0 opacity-60">·</span>
            <Tooltip>
              <TooltipTrigger
                render={(
                  <span
                    className="shrink-0 cursor-default outline-none focus-visible:underline"
                    tabIndex={0}
                    aria-label={t('ai.workspace.compaction.tokensTooltip', tokenRange)}
                    data-ai-compaction-tokens=""
                  />
                )}
              >
                {t('ai.workspace.compaction.tokensRange', tokenRange)}
              </TooltipTrigger>
              <TooltipContent className="break-normal">
                {t('ai.workspace.compaction.tokensTooltip', tokenRange)}
              </TooltipContent>
            </Tooltip>
          </span>
        )}
        {time !== null && (
          <span className="inline-flex shrink-0 items-center gap-1 text-xs tabular-nums">
            <span aria-hidden="true" className="shrink-0 opacity-60">·</span>
            <span className="shrink-0" aria-live="off" data-ai-compaction-duration="">
              {t(active ? 'ai.workspace.compaction.elapsed' : 'ai.workspace.compaction.duration', { time })}
            </span>
          </span>
        )}
      </span>
    </Marker>
  );
}
