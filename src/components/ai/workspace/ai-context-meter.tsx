import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import type { AiContextUsage } from '@/lib/ai/session-adapter';
import { AiControlTooltip } from '../ai-control-tooltip';

const RADIUS = 5.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

const BREAKDOWN_ROWS = [
  { key: 'systemTokens', label: 'ai.workspace.contextUsage.system', color: 'system' },
  { key: 'toolsTokens', label: 'ai.workspace.contextUsage.tools', color: 'tools' },
  { key: 'messageTokens', label: 'ai.workspace.contextUsage.messages', color: 'messages' },
] as const;

function formatTokens(value: number): string {
  const scaled = (candidate: number): string => {
    const rounded = candidate >= 100 ? Math.round(candidate) : Math.round(candidate * 10) / 10;
    return String(rounded);
  };
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${scaled(value / 1_000)}K`;
  return `${scaled(value / 1_000_000)}M`;
}

export interface AiContextMeterProps {
  readonly usage?: AiContextUsage;
  readonly onCompact?: () => void;
  readonly compacting?: boolean;
  readonly compactDisabled?: boolean;
  readonly compactDisabledReason?: string;
}

export function AiContextMeter({
  usage,
  onCompact,
  compacting = false,
  compactDisabled = false,
  compactDisabledReason,
}: AiContextMeterProps): React.ReactNode {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const available = usage !== undefined
    && (usage.source === 'pending' || (Number.isFinite(usage.usedTokens) && usage.usedTokens >= 0))
    && Number.isFinite(usage.contextWindow)
    && usage.contextWindow > 0;

  useEffect(() => {
    if (!available && open) setOpen(false);
  }, [available, open]);

  if (!available || !usage) return null;
  const percent = usage.usedTokens === null ? null
    : Math.min(100, Math.round(usage.usedTokens / usage.contextWindow * 100));
  const ariaLabel = t(
    usage.source === 'pending' ? 'ai.workspace.contextUsage.pendingAria'
      : usage.source === 'reported'
      ? 'ai.workspace.contextUsage.reportedAria'
      : usage.afterCompaction ? 'ai.workspace.contextUsage.compactedEstimatedAria'
      : 'ai.workspace.contextUsage.estimatedAria',
    { percent: percent ?? 0 },
  );
  const breakdownTotal = usage.breakdown
    ? usage.breakdown.systemTokens + usage.breakdown.toolsTokens + usage.breakdown.messageTokens
    : 0;
  const segments = usage.source === 'estimated' && usage.breakdown && breakdownTotal > 0 && percent !== null
    ? BREAKDOWN_ROWS.map((row) => ({
        key: row.key,
        color: row.color,
        width: percent * usage.breakdown![row.key] / breakdownTotal,
      })).filter((segment) => segment.width > 0)
    : percent !== null && percent > 0
      ? [{ key: 'total', color: 'total', width: percent }]
      : [];

  const thresholdPercent = usage.requestBudget && usage.requestBudget.compactionThresholdTokens > 0
    ? Math.min(100, Math.round(usage.requestBudget.compactionThresholdTokens / usage.contextWindow * 100))
    : null;
  const hasBreakdownSection = usage.estimatedTokens !== undefined || Boolean(usage.breakdown);
  const hasNote = Boolean(usage.afterCompaction || usage.source === 'pending' || usage.capacitySource === 'selectedModel');
  const compactActionDisabled = compactDisabled || compacting;
  const compactButtonElement = onCompact ? (
    <Button
      type="button"
      size="xs"
      variant="soft"
      className="shrink-0 text-[11px] font-medium"
      disabled={compactActionDisabled}
      aria-busy={compacting || undefined}
      data-slot="ai-context-compact-action"
      onClick={onCompact}
    >
      {compacting && <Spinner aria-hidden="true" />}
      <span>{t(compacting ? 'ai.workspace.contextUsage.compactingAction' : 'ai.workspace.contextUsage.compactAction')}</span>
    </Button>
  ) : null;
  const compactButton = compactButtonElement && compactActionDisabled && compactDisabledReason && !compacting ? (
    <AiControlTooltip controlDisabled label={compactDisabledReason} className="shrink-0">
      {compactButtonElement}
    </AiControlTooltip>
  ) : compactButtonElement;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <span className="ai-context-meter relative inline-flex shrink-0">
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={(
            <PopoverTrigger
              render={<button type="button" className="ai-context-meter-trigger grid size-7 shrink-0 cursor-default place-items-center p-0" />}
              aria-label={ariaLabel}
            />
          )}
        >
          <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
            <circle className="ai-context-meter-track" cx="7" cy="7" r={RADIUS} />
            <circle
              className="ai-context-meter-fill"
              cx="7"
              cy="7"
              r={RADIUS}
              strokeDasharray={`${CIRCUMFERENCE * (percent ?? 0) / 100} ${CIRCUMFERENCE}`}
              transform="rotate(-90 7 7)"
            />
          </svg>
        </TooltipTrigger>
        <TooltipContent>{ariaLabel}</TooltipContent>
      </Tooltip>
      </span>
        <PopoverContent
          side="top" align="end" sideOffset={8} collisionPadding={8}
          className="ai-context-meter-panel block w-[272px] max-w-[calc(100vw-16px)] max-h-(--available-height) overflow-y-auto overscroll-contain"
          aria-label={t('ai.workspace.contextUsage.title')}
        >
          <PopoverTitle className="sr-only">{t('ai.workspace.contextUsage.title')}</PopoverTitle>
          <div className="ai-context-meter-header flex min-w-0 items-baseline gap-1.5 whitespace-nowrap">
            <span className="ai-context-meter-label">{t(usage.source === 'reported' ? 'ai.workspace.contextUsage.confirmed'
              : usage.source === 'estimated' ? (usage.afterCompaction
                ? 'ai.workspace.contextUsage.compactedEstimate' : 'ai.workspace.contextUsage.estimated')
                : 'ai.workspace.contextUsage.used')}</span>
            <strong>{percent === null ? t('ai.workspace.contextUsage.pending') : `${percent}%`}</strong>
            <span className="ai-context-meter-figures ml-auto min-w-0 truncate">
              <span>{usage.usedTokens === null ? '—'
                : `${usage.source === 'estimated' ? '~' : ''}${formatTokens(usage.usedTokens)}`}</span>
              <span className="ai-context-meter-capacity"> / {formatTokens(usage.contextWindow)}</span>
            </span>
          </div>
          <div className="relative mt-2 mb-2.5">
            <div className="ai-context-meter-bar flex h-1.5 gap-0.5 overflow-hidden" aria-hidden="true">
              {segments.map((segment) => (
                <span
                  key={segment.key}
                  data-color={segment.color}
                  className="h-full min-w-0.5 shrink-0"
                  style={{ width: `${segment.width}%` }}
                />
              ))}
            </div>
            {thresholdPercent !== null && thresholdPercent > 0 && thresholdPercent < 100 && (
              <div
                aria-hidden="true"
                className="ai-context-meter-threshold"
                style={{ left: `${thresholdPercent}%` }}
              />
            )}
          </div>
          {hasBreakdownSection && (
            <div className="flex flex-col gap-1">
              {usage.estimatedTokens !== undefined && (
                <div className="ai-context-meter-estimate flex items-center justify-between gap-3 py-0.5" data-slot="ai-context-estimate">
                  <span>{t('ai.workspace.contextUsage.currentEstimate')}</span>
                  <span className="ai-context-meter-value">~{formatTokens(usage.estimatedTokens)}</span>
                </div>
              )}
              {usage.breakdown && (
                <dl className="ai-context-meter-rows m-0 flex flex-col gap-0.5">
                  {BREAKDOWN_ROWS.map((row) => (
                    <div className="flex items-center justify-between gap-3 py-0.5" key={row.key}>
                      <dt className="flex min-w-0 items-center gap-1">
                        <span className="size-1.5 shrink-0 rounded-full" data-color={row.color} aria-hidden="true" />
                        {t(row.label)}
                      </dt>
                      <dd className="m-0">~{formatTokens(usage.breakdown![row.key])}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          )}
          {usage.requestBudget && compactButton ? (
            <div className="ai-context-meter-footer mt-2.5 flex items-center justify-between gap-2 pt-2.5">
              <dl className="ai-context-meter-budget m-0 flex min-w-0 flex-col gap-0.5" data-slot="ai-context-budget">
                <dt className="text-[10px] leading-3.5 text-muted-foreground">
                  {t('ai.workspace.contextUsage.compactionThreshold')}
                </dt>
                <dd className="m-0 whitespace-nowrap text-xs leading-4 font-medium">
                  {formatTokens(usage.requestBudget.compactionThresholdTokens)}
                  {thresholdPercent !== null ? ` (${thresholdPercent}%)` : null}
                </dd>
              </dl>
              {compactButton}
            </div>
          ) : usage.requestBudget ? (
            <dl className="ai-context-meter-rows ai-context-meter-footer mt-2 mb-0 pt-2" data-slot="ai-context-budget">
              <div className="flex items-center justify-between gap-3 py-0.5">
                <dt>{t('ai.workspace.contextUsage.compactionThreshold')}</dt>
                <dd className="m-0 whitespace-nowrap">
                  {formatTokens(usage.requestBudget.compactionThresholdTokens)}
                  {thresholdPercent !== null ? ` (${thresholdPercent}%)` : null}
                </dd>
              </div>
            </dl>
          ) : compactButton ? (
            <div className="ai-context-meter-footer mt-2.5 flex items-center justify-between gap-2 pt-2.5">
              <code className="font-mono text-[11px] text-muted-foreground">/compact</code>
              {compactButton}
            </div>
          ) : null}
          {hasNote && (
            <p className="ai-context-meter-note mt-2 mb-0 pt-2">
              {usage.afterCompaction ? t(usage.source === 'pending'
                ? 'ai.workspace.contextUsage.compactedPendingNote' : 'ai.workspace.contextUsage.compactedNote')
                : usage.source === 'pending' ? t('ai.workspace.contextUsage.pendingNote') : null}
              {usage.capacitySource === 'selectedModel' && <> {t('ai.workspace.contextUsage.currentCapacityNote')}</>}
            </p>
          )}
        </PopoverContent>
    </Popover>
  );
}
