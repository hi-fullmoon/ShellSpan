import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MoreHorizontalIcon, ServerIcon, Trash2Icon, XIcon } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { EmptyState } from '@/components/ui/empty-state';
import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import type { LocaleKey } from '@/locales';
import {
  invokeClearTokenUsageHistory,
  invokeGetTokenUsageDayDetail,
  invokeGetTokenUsageOverview,
  type TokenUsageBreakdown,
  type TokenUsageDayDetail,
  type TokenUsageModelRow,
  type TokenUsageOverview,
  type TokenUsageSourceKind,
  type TokenUsageSourceRow,
} from '@/lib/ipc/tauri';
import {
  buildUsageCalendarGrid,
  computeCacheHitRate,
  formatCompactTokens,
  formatExactCount,
  formatLocalIsoDay,
  formatWeekdayShort,
  parseLocalIsoDay,
  resolveUsageDateRange,
  totalInputTokensOf,
  type TokenUsageMetric,
  type TokenUsageRangeDays,
} from '@/lib/ai/token-usage';
import { cn } from '@/lib/utils';
import type { AiProviderPreset } from '@/types/ai';
import {
  AnthropicBrandIcon,
  DeepSeekBrandIcon,
  GlmBrandIcon,
  KimiBrandIcon,
  MiniMaxBrandIcon,
  OllamaBrandIcon,
  OpenAiBrandIcon,
  OpenRouterBrandIcon,
  QwenBrandIcon,
  VolcengineBrandIcon,
} from './provider-brand-icons';
import { TokenUsageCalendar, TokenUsageHeatmapLegend } from './token-usage-calendar';

const PRESET_ICONS: Record<AiProviderPreset, React.ComponentType<React.SVGProps<SVGSVGElement>>> = {
  ollama: OllamaBrandIcon,
  openai: OpenAiBrandIcon,
  anthropic: AnthropicBrandIcon,
  deepseek: DeepSeekBrandIcon,
  minimax: MiniMaxBrandIcon,
  kimi: KimiBrandIcon,
  qwen: QwenBrandIcon,
  glm: GlmBrandIcon,
  volcengine: VolcengineBrandIcon,
  openrouter: OpenRouterBrandIcon,
  custom: ServerIcon,
};

const PRESET_LABELS: Record<AiProviderPreset, string> = {
  ollama: 'Ollama',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek',
  minimax: 'MiniMax',
  kimi: 'Kimi',
  qwen: 'Qwen',
  glm: 'GLM',
  volcengine: 'Volcengine',
  openrouter: 'OpenRouter',
  custom: 'Custom',
};

const SOURCE_LABEL_KEYS: Record<TokenUsageSourceKind, LocaleKey> = {
  main: 'settings.usage.source.main',
  subagent: 'settings.usage.source.subagent',
  compaction: 'settings.usage.source.compaction',
  title: 'settings.usage.source.title',
  other: 'settings.usage.source.other',
};

function normalizePreset(preset: string): AiProviderPreset {
  return Object.prototype.hasOwnProperty.call(PRESET_ICONS, preset)
    ? (preset as AiProviderPreset)
    : 'custom';
}

function providerDisplayLabel(preset: string, customLabel: string): string {
  const normalized = normalizePreset(preset);
  if (normalized === 'custom') return customLabel;
  return PRESET_LABELS[normalized];
}

export interface AiUsageSettingsSectionProps {
  readonly active: boolean;
}

export const AiUsageSettingsSection: React.FC<AiUsageSettingsSectionProps> = ({ active }) => {
  const { t, locale } = useI18n();
  const [rangeDays, setRangeDays] = useState<TokenUsageRangeDays>(365);
  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [modelFilter, setModelFilter] = useState<string | null>(null);
  const [metric, setMetric] = useState<TokenUsageMetric>('total');
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [rankTab, setRankTab] = useState<'model' | 'source'>('model');

  const [overview, setOverview] = useState<TokenUsageOverview | null>(null);
  const [dayDetail, setDayDetail] = useState<TokenUsageDayDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [showSpinner, setShowSpinner] = useState(false);
  const [dayLoading, setDayLoading] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearBusy, setClearBusy] = useState(false);
  const [todayIso, setTodayIso] = useState(() => formatLocalIsoDay(new Date()));
  const [reloadTick, setReloadTick] = useState(0);

  const mountedRef = useRef(true);
  const overviewRevRef = useRef(0);
  const dayRevRef = useRef(0);
  const rankViewportRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    const currentDay = formatLocalIsoDay(new Date());
    setTodayIso((prev) => (prev === currentDay ? prev : currentDay));
  }, [active]);

  useEffect(() => {
    if (!loading) {
      setShowSpinner(false);
      return;
    }
    const timer = window.setTimeout(() => {
      if (mountedRef.current) setShowSpinner(true);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [loading]);

  const dateRange = useMemo(
    () => resolveUsageDateRange(rangeDays, parseLocalIsoDay(todayIso)),
    [rangeDays, todayIso],
  );

  const loadOverview = useCallback(async (showToastOnError = false) => {
    const rev = ++overviewRevRef.current;
    setLoading(true);
    try {
      const result = await invokeGetTokenUsageOverview({
        startDay: dateRange.startDay,
        endDay: dateRange.endDay,
        providerPreset: providerFilter === 'all' ? null : providerFilter,
        modelId: modelFilter,
      });
      if (!mountedRef.current || rev !== overviewRevRef.current) return;
      setOverview(result);
    } catch {
      if (mountedRef.current && rev === overviewRevRef.current && showToastOnError) {
        toast.error(t('settings.usage.toast.loadFailed'), { id: 'usage-load-failed' });
      }
    } finally {
      if (mountedRef.current && rev === overviewRevRef.current) {
        setLoading(false);
      }
    }
  }, [dateRange.startDay, dateRange.endDay, providerFilter, modelFilter, t]);

  useEffect(() => {
    if (!active) return;
    void loadOverview(false);
  }, [active, loadOverview, reloadTick]);

  useEffect(() => {
    if (!active || !selectedDay) {
      setDayDetail(null);
      setDayLoading(false);
      return;
    }
    const rev = ++dayRevRef.current;
    setDayLoading(true);
    void invokeGetTokenUsageDayDetail({
      day: selectedDay,
      providerPreset: providerFilter === 'all' ? null : providerFilter,
      modelId: modelFilter,
    })
      .then((detail) => {
        if (!mountedRef.current || rev !== dayRevRef.current) return;
        setDayDetail(detail);
      })
      .catch(() => {
        if (!mountedRef.current || rev !== dayRevRef.current) return;
        toast.error(t('settings.usage.toast.loadFailed'), { id: 'usage-day-failed' });
      })
      .finally(() => {
        if (mountedRef.current && rev === dayRevRef.current) {
          setDayLoading(false);
        }
      });
  }, [active, selectedDay, providerFilter, modelFilter, t]);

  const providerItems = useMemo(() => {
    const customLabel = t('settings.usage.provider.custom');
    const seen = new Set<string>();
    const options: { value: string; label: string }[] = [
      { value: 'all', label: t('settings.usage.filter.allProviders') },
    ];
    for (const preset of overview?.availableProviders ?? []) {
      if (seen.has(preset)) continue;
      seen.add(preset);
      options.push({
        value: preset,
        label: providerDisplayLabel(preset, customLabel),
      });
    }
    if (providerFilter !== 'all' && !seen.has(providerFilter)) {
      options.push({
        value: providerFilter,
        label: providerDisplayLabel(providerFilter, customLabel),
      });
    }
    return options;
  }, [overview?.availableProviders, providerFilter, t]);

  const metricItems = useMemo<{ value: TokenUsageMetric; label: string }[]>(
    () => [
      { value: 'total', label: t('settings.usage.metric.total') },
      { value: 'net', label: t('settings.usage.metric.net') },
      { value: 'requests', label: t('settings.usage.metric.requests') },
    ],
    [t],
  );

  const calendarGrid = useMemo(
    () => buildUsageCalendarGrid(
      dateRange.startDay,
      dateRange.endDay,
      overview?.days ?? [],
      metric,
    ),
    [dateRange.startDay, dateRange.endDay, overview?.days, metric],
  );

  const summary = overview?.summary;
  const summaryBreakdown: TokenUsageBreakdown = summary?.breakdown ?? {
    requests: 0,
    reportedRequests: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };
  const totalInputTokens = totalInputTokensOf(summaryBreakdown);
  const cacheHitRate = computeCacheHitRate(summaryBreakdown);
  const activeDays = summary?.activeDays ?? 0;
  const avgPerActiveDay = activeDays > 0 ? summaryBreakdown.totalTokens / activeDays : 0;
  const hasAnyData = summaryBreakdown.requests > 0;
  const hasAnyStoredData = hasAnyData || (overview?.availableProviders.length ?? 0) > 0;
  const hasActiveFilter = providerFilter !== 'all' || modelFilter !== null;

  const activeBreakdown: TokenUsageBreakdown = selectedDay && dayDetail
    ? dayDetail.breakdown
    : summaryBreakdown;
  const activeModels: readonly TokenUsageModelRow[] = selectedDay && dayDetail
    ? dayDetail.byModel
    : (overview?.byModel ?? []);
  const activeSources: readonly TokenUsageSourceRow[] = selectedDay && dayDetail
    ? dayDetail.bySource
    : (overview?.bySource ?? []);

  const selectedDayPoint = useMemo(
    () => (selectedDay ? (overview?.days.find((point) => point.day === selectedDay) ?? null) : null),
    [overview?.days, selectedDay],
  );

  const handleRangeChange = (values: string[]): void => {
    const next = Number(values[0]);
    if (next === 90 || next === 180 || next === 365) {
      setRangeDays(next);
      setSelectedDay(null);
    }
  };

  const handleClearHistory = async (): Promise<void> => {
    if (clearBusy) return;
    setClearBusy(true);
    try {
      await invokeClearTokenUsageHistory();
      if (!mountedRef.current) return;
      setClearConfirmOpen(false);
      setSelectedDay(null);
      setModelFilter(null);
      setProviderFilter('all');
      setReloadTick((tick) => tick + 1);
      toast.success(t('settings.usage.toast.cleared'), { id: 'usage-cleared' });
    } catch {
      if (mountedRef.current) {
        toast.error(t('settings.usage.toast.clearFailed'), { id: 'usage-clear-failed' });
      }
    } finally {
      if (mountedRef.current) {
        setClearBusy(false);
      }
    }
  };

  const breakdownDenom = Math.max(
    1,
    activeBreakdown.uncachedInputTokens
      + activeBreakdown.cacheReadTokens
      + activeBreakdown.cacheWriteTokens
      + activeBreakdown.outputTokens,
  );

  const breakdownItems = useMemo(() => {
    const rows: {
      readonly key: string;
      readonly label: string;
      readonly value: number;
      readonly color: string;
      readonly includeInBar: boolean;
    }[] = [
      {
        key: 'cacheRead',
        label: t('settings.usage.breakdown.cacheRead'),
        value: activeBreakdown.cacheReadTokens,
        color: 'var(--app-success)',
        includeInBar: true,
      },
      {
        key: 'uncachedInput',
        label: t('settings.usage.breakdown.uncachedInput'),
        value: activeBreakdown.uncachedInputTokens,
        color: 'var(--chart-1)',
        includeInBar: true,
      },
      {
        key: 'cacheWrite',
        label: t('settings.usage.breakdown.cacheWrite'),
        value: activeBreakdown.cacheWriteTokens,
        color: 'var(--app-warning)',
        includeInBar: true,
      },
      {
        key: 'output',
        label: t('settings.usage.breakdown.output'),
        value: activeBreakdown.outputTokens,
        color: 'var(--chart-2)',
        includeInBar: true,
      },
    ];
    if (activeBreakdown.reasoningTokens > 0) {
      rows.push({
        key: 'reasoning',
        label: t('settings.usage.breakdown.reasoningInOutput'),
        value: activeBreakdown.reasoningTokens,
        color: 'var(--ring)',
        includeInBar: false,
      });
    }
    return rows;
  }, [activeBreakdown, t]);

  const unreportedActiveCount = Math.max(
    0,
    activeBreakdown.requests - activeBreakdown.reportedRequests,
  );

  const activeScopeLabel = selectedDay
    ? t('settings.usage.scope.day', { day: selectedDay })
    : t('settings.usage.scope.range', { days: rangeDays });

  const renderModelRow = (row: TokenUsageModelRow): React.ReactNode => {
    const totalDenom = Math.max(1, activeBreakdown.totalTokens);
    const pct = activeBreakdown.totalTokens > 0
      ? (row.totalTokens / totalDenom) * 100
      : 0;
    const rowCacheRate = computeCacheHitRate(row);
    const Icon = PRESET_ICONS[normalizePreset(row.providerPreset)];
    const isActiveModel = modelFilter === row.modelId;

    return (
      <button
        key={`${row.providerPreset}:${row.modelId}`}
        type="button"
        aria-pressed={isActiveModel}
        onClick={() => setModelFilter(isActiveModel ? null : row.modelId)}
        className={cn(
          'relative flex w-full min-w-0 flex-col gap-0.5 overflow-hidden rounded-lg border px-2.5 py-1 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset',
          isActiveModel
            ? 'border-primary/40 bg-primary/8'
            : 'border-transparent hover:bg-accent',
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-y-0 left-0 transition-[width] duration-150',
            isActiveModel ? 'bg-primary/12' : 'bg-primary/[0.07]',
          )}
          style={{ width: `${pct > 0 ? Math.max(2, Math.min(100, pct)) : 0}%` }}
        />
        <div className="relative z-10 flex min-w-0 items-center justify-between gap-2 leading-4">
          <div className="flex min-w-0 items-center gap-1">
            <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {row.modelId}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2 tabular-nums">
            <span className="font-semibold text-foreground">
              {formatCompactTokens(row.totalTokens)}
            </span>
            <span className="w-11 text-right text-muted-foreground">
              {pct.toFixed(1)}%
            </span>
          </div>
        </div>
        <div className="relative z-10 flex items-center justify-between gap-2 text-[11px] leading-4 tabular-nums text-muted-foreground">
          <span>
            {t('settings.usage.tooltip.requests', {
              count: formatExactCount(row.requests, locale),
            })}
          </span>
          {rowCacheRate !== null && (
            <span>
              {t('settings.usage.rank.cacheHit', {
                rate: Math.round(rowCacheRate),
              })}
            </span>
          )}
        </div>
      </button>
    );
  };

  const renderSourceRow = (row: TokenUsageSourceRow): React.ReactNode => {
    const totalDenom = Math.max(1, activeBreakdown.totalTokens);
    const pct = activeBreakdown.totalTokens > 0
      ? (row.totalTokens / totalDenom) * 100
      : 0;

    return (
      <div
        key={row.sourceKind}
        className="relative flex min-w-0 flex-col gap-0.5 overflow-hidden rounded-lg border border-transparent px-2.5 py-1 text-xs"
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 bg-primary/[0.07] transition-[width] duration-150"
          style={{ width: `${pct > 0 ? Math.max(2, Math.min(100, pct)) : 0}%` }}
        />
        <div className="relative z-10 flex min-w-0 items-center justify-between gap-2 leading-4">
          <span className="min-w-0 truncate font-medium text-foreground">
            {t(SOURCE_LABEL_KEYS[row.sourceKind])}
          </span>
          <div className="flex shrink-0 items-center gap-2 tabular-nums">
            <span className="font-semibold text-foreground">
              {formatCompactTokens(row.totalTokens)}
            </span>
            <span className="w-11 text-right text-muted-foreground">
              {pct.toFixed(1)}%
            </span>
          </div>
        </div>
        <div className="relative z-10 flex items-center justify-between gap-2 text-[11px] leading-4 tabular-nums text-muted-foreground">
          <span>
            {t('settings.usage.tooltip.requests', {
              count: formatExactCount(row.requests, locale),
            })}
          </span>
        </div>
      </div>
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* Filter toolbar */}
      <div
        data-settings-target="usage-overview"
        className="flex min-w-0 flex-wrap items-center justify-between gap-2"
      >
        <ToggleGroup
          variant="surface"
          size="sm"
          spacing={0.5}
          value={[String(rangeDays)]}
          onValueChange={handleRangeChange}
          aria-label={t('settings.usage.filter.rangeLabel')}
          className="shrink-0"
        >
          <ToggleGroupItem value="90">{t('settings.usage.range.90d')}</ToggleGroupItem>
          <ToggleGroupItem value="180">{t('settings.usage.range.180d')}</ToggleGroupItem>
          <ToggleGroupItem value="365">{t('settings.usage.range.365d')}</ToggleGroupItem>
        </ToggleGroup>

        <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
          {modelFilter && (
            <div className="inline-flex h-8 max-w-44 items-center gap-1 rounded-lg border border-border/70 bg-card px-2 text-xs">
              <span className="truncate font-mono text-foreground">{modelFilter}</span>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t('settings.usage.filter.clearModel')}
                      onClick={() => setModelFilter(null)}
                    />
                  }
                >
                  <XIcon />
                </TooltipTrigger>
                <TooltipContent>{t('settings.usage.filter.clearModel')}</TooltipContent>
              </Tooltip>
            </div>
          )}

          <Select
            items={providerItems}
            value={providerFilter}
            onValueChange={(value) => {
              if (!value) return;
              setProviderFilter(value);
              setModelFilter(null);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto min-w-0 border-border/70 bg-card px-2.5 text-xs hover:bg-[color-mix(in_srgb,var(--foreground)_4%,var(--card))]"
              aria-label={t('settings.usage.filter.providerLabel')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" alignItemWithTrigger={false}>
              <SelectGroup>
                {providerItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>

          <Select
            items={metricItems}
            value={metric}
            onValueChange={(value) => {
              if (value === 'total' || value === 'net' || value === 'requests') {
                setMetric(value);
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto min-w-0 border-border/70 bg-card px-2.5 text-xs hover:bg-[color-mix(in_srgb,var(--foreground)_4%,var(--card))]"
              aria-label={t('settings.usage.filter.metricLabel')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" alignItemWithTrigger={false}>
              <SelectGroup>
                {metricItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>

          {showSpinner && <Spinner className="size-3.5 text-muted-foreground" />}

          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger
                render={
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="text-app-text-soft hover:text-app-text-soft"
                        aria-label={t('settings.usage.actions.more')}
                      />
                    }
                  />
                }
              >
                <MoreHorizontalIcon />
              </TooltipTrigger>
              <TooltipContent>{t('settings.usage.actions.more')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" className="w-max min-w-44">
              <DropdownMenuItem
                size="sm"
                disabled={loading}
                onClick={() => {
                  const currentDay = formatLocalIsoDay(new Date());
                  if (currentDay !== todayIso) setTodayIso(currentDay);
                  void loadOverview(true);
                }}
              >
                {t('settings.usage.actions.refresh')}
              </DropdownMenuItem>
              <DropdownMenuSeparator inset />
              <DropdownMenuItem
                size="sm"
                variant="destructive"
                disabled={!hasAnyStoredData || clearBusy}
                onClick={() => setClearConfirmOpen(true)}
              >
                {t('settings.usage.actions.clear')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* 4 KPI summary cards */}
      <div
        className={cn(
          'grid grid-cols-2 gap-3 transition-opacity duration-150 @min-[36rem]:grid-cols-4',
          loading && overview !== null && 'opacity-70',
        )}
      >
        <Card size="sm" radius="compact" variant="outline" className="gap-1 py-3">
          <CardContent className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-muted-foreground">{t('settings.usage.kpi.totalTokens')}</span>
            <span className="text-lg font-semibold tracking-tight tabular-nums text-foreground">
              {formatCompactTokens(summaryBreakdown.totalTokens)}
            </span>
            <span className="truncate text-xs tabular-nums text-muted-foreground">
              {t('settings.usage.kpi.inputOutput', {
                input: formatCompactTokens(totalInputTokens),
                output: formatCompactTokens(summaryBreakdown.outputTokens),
              })}
            </span>
          </CardContent>
        </Card>

        <Card size="sm" radius="compact" variant="outline" className="gap-1 py-3">
          <CardContent className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-muted-foreground">{t('settings.usage.kpi.cacheHitRate')}</span>
            <span className="text-lg font-semibold tracking-tight tabular-nums text-foreground">
              {cacheHitRate !== null ? `${cacheHitRate.toFixed(1)}%` : '—'}
            </span>
            <span className="truncate text-xs tabular-nums text-muted-foreground">
              {t('settings.usage.kpi.cacheRead', {
                tokens: formatCompactTokens(summaryBreakdown.cacheReadTokens),
              })}
            </span>
          </CardContent>
        </Card>

        <Card size="sm" radius="compact" variant="outline" className="gap-1 py-3">
          <CardContent className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-muted-foreground">{t('settings.usage.kpi.activeDays')}</span>
            <span className="text-lg font-semibold tracking-tight tabular-nums text-foreground">
              {t('settings.usage.kpi.daysCount', { count: activeDays })}
            </span>
            <span className="truncate text-xs tabular-nums text-muted-foreground">
              {t('settings.usage.kpi.streak', {
                current: summary?.currentStreakDays ?? 0,
                longest: summary?.longestStreakDays ?? 0,
              })}
            </span>
          </CardContent>
        </Card>

        <Card size="sm" radius="compact" variant="outline" className="gap-1 py-3">
          <CardContent className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-muted-foreground">{t('settings.usage.kpi.requests')}</span>
            <span className="text-lg font-semibold tracking-tight tabular-nums text-foreground">
              {formatExactCount(summaryBreakdown.requests, locale)}
            </span>
            <span className="truncate text-xs tabular-nums text-muted-foreground">
              {t('settings.usage.kpi.dailyAvg', {
                tokens: formatCompactTokens(avgPerActiveDay),
              })}
            </span>
          </CardContent>
        </Card>
      </div>

      {/* Calendar heatmap card */}
      <Card
        data-settings-target="usage-calendar"
        size="sm"
        radius="compact"
        variant="outline"
        className={cn(
          'transition-opacity duration-150',
          loading && overview !== null && 'opacity-70',
        )}
      >
        <CardHeader className="items-center">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <CardTitle>{t('settings.usage.calendar.title')}</CardTitle>
            <span className="text-xs tabular-nums text-muted-foreground">
              {t('settings.usage.calendar.period', {
                start: dateRange.startDay,
                end: dateRange.endDay,
              })}
            </span>
          </div>
          <CardAction>
            <TokenUsageHeatmapLegend thresholds={calendarGrid.thresholds} metric={metric} />
          </CardAction>
        </CardHeader>
        <CardContent className="flex min-w-0 flex-col gap-2.5">
          <TokenUsageCalendar
            grid={calendarGrid}
            selectedDay={selectedDay}
            onSelectDay={setSelectedDay}
          />
          <div className="flex min-h-7 flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2 text-xs">
            {selectedDay ? (
              <>
                <span className="text-muted-foreground tabular-nums">
                  {t('settings.usage.calendar.selectedSummary', {
                    day: selectedDay,
                    weekday: formatWeekdayShort(selectedDay, locale),
                    tokens: formatExactCount(selectedDayPoint?.totalTokens ?? 0, locale),
                  })}
                </span>
                <Button
                  variant="soft"
                  size="sm"
                  onClick={() => setSelectedDay(null)}
                >
                  {t('settings.usage.calendar.backToRange')}
                </Button>
              </>
            ) : (
              <span className="text-muted-foreground">
                {t('settings.usage.calendar.hint')}
              </span>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Empty state or breakdown cards */}
      <div data-settings-target="usage-breakdown" className="min-w-0">
        {!hasAnyData && !loading ? (
          <EmptyState
            title={t(hasActiveFilter ? 'settings.usage.empty.filteredTitle' : 'settings.usage.empty.title')}
            description={t(hasActiveFilter ? 'settings.usage.empty.filteredDescription' : 'settings.usage.empty.description')}
            action={hasActiveFilter ? (
              <Button
                variant="soft"
                size="sm"
                onClick={() => {
                  setProviderFilter('all');
                  setModelFilter(null);
                }}
              >
                {t('settings.usage.empty.resetFilters')}
              </Button>
            ) : undefined}
            className="rounded-lg border border-dashed border-border/70 bg-muted/30 py-6"
          />
        ) : (
          <div
            data-usage-breakdown-grid=""
            className={cn(
              'grid grid-cols-1 gap-3 transition-opacity duration-150 @min-[40rem]:grid-cols-2',
              dayLoading && 'opacity-70',
            )}
          >
          {/* Token breakdown card */}
          <Card size="sm" radius="compact" variant="outline">
            <CardHeader className="min-h-6 items-center">
              <CardTitle>{t('settings.usage.breakdown.title')}</CardTitle>
              <CardAction>
                <span className="rounded-md bg-muted px-2 py-0.5 text-xs tabular-nums text-muted-foreground">
                  {activeScopeLabel}
                </span>
              </CardAction>
            </CardHeader>
            <CardContent className="flex min-w-0 flex-1 flex-col gap-3">
              <div className="flex h-2.5 w-full gap-px overflow-hidden rounded-full bg-muted">
                {breakdownItems
                  .filter((item) => item.includeInBar && item.value > 0)
                  .map((item) => (
                    <div
                      key={item.key}
                      className="h-full transition-[width] duration-150"
                      style={{
                        width: `${Math.max(1.5, (item.value / breakdownDenom) * 100)}%`,
                        backgroundColor: item.color,
                      }}
                    />
                  ))}
              </div>

              {activeBreakdown.totalTokens === 0 ? (
                <p className="flex flex-1 items-center justify-center py-3 text-center text-xs text-muted-foreground">
                  {t('settings.usage.breakdown.emptyDay')}
                </p>
              ) : (
                <div className="flex flex-col gap-2 text-xs">
                  {breakdownItems.map((item) => {
                    const pct = ((item.value / breakdownDenom) * 100).toFixed(1);
                    return (
                      <div key={item.key} className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            className="size-2.5 shrink-0 rounded-[2px]"
                            style={{ backgroundColor: item.color }}
                          />
                          <span className="truncate text-foreground">{item.label}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2 tabular-nums">
                          <span className="font-medium text-foreground">
                            {formatExactCount(item.value, locale)}
                          </span>
                          <span className="w-11 text-right text-muted-foreground">{pct}%</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {unreportedActiveCount > 0 && (
                <p className="rounded-md bg-muted/60 px-2.5 py-2 text-xs leading-relaxed text-muted-foreground">
                  {t('settings.usage.breakdown.unreportedNote', { count: unreportedActiveCount })}
                </p>
              )}
            </CardContent>
          </Card>

          {/* Model / Source distribution card — anchored to left card height on wide screens */}
          <div className="min-w-0 @min-[40rem]:relative">
            <Card
              size="sm"
              radius="compact"
              variant="outline"
              className="min-h-0 pb-0 @min-[40rem]:absolute @min-[40rem]:inset-0"
            >
              <CardHeader className="min-h-6 shrink-0 items-center">
                <CardTitle>
                  {rankTab === 'model'
                    ? t('settings.usage.rank.modelsTitle')
                    : t('settings.usage.rank.sourcesTitle')}
                </CardTitle>
                <CardAction>
                  <ToggleGroup
                    variant="surface"
                    size="xs"
                    spacing={0.5}
                    value={[rankTab]}
                    onValueChange={(values) => {
                      const next = values[0];
                      if (next === 'model' || next === 'source') {
                        setRankTab(next);
                        if (rankViewportRef.current) rankViewportRef.current.scrollTop = 0;
                      }
                    }}
                    aria-label={t('settings.usage.rank.dimensionLabel')}
                  >
                    <ToggleGroupItem value="model">{t('settings.usage.rank.byModel')}</ToggleGroupItem>
                    <ToggleGroupItem value="source">{t('settings.usage.rank.bySource')}</ToggleGroupItem>
                  </ToggleGroup>
                </CardAction>
              </CardHeader>
              <CardContent className="flex min-h-0 min-w-0 flex-1 flex-col px-0">
                <ScrollArea
                  viewportRef={rankViewportRef}
                  size="default"
                  className="max-h-60 min-h-0 flex-1 @min-[40rem]:max-h-none"
                >
                  <ScrollAreaContent
                    className="flex min-h-full flex-col gap-1 px-3 pb-3 group-data-[has-overflow-y]/scroll-area:pr-4"
                    style={{ minWidth: 0 }}
                  >
                    {rankTab === 'model' ? (
                      activeModels.length === 0 ? (
                        <p className="flex flex-1 items-center justify-center py-3 text-center text-xs text-muted-foreground">
                          {t('settings.usage.rank.empty')}
                        </p>
                      ) : (
                        activeModels.map((row) => renderModelRow(row))
                      )
                    ) : activeSources.length === 0 ? (
                      <p className="flex flex-1 items-center justify-center py-3 text-center text-xs text-muted-foreground">
                        {t('settings.usage.rank.empty')}
                      </p>
                    ) : (
                      activeSources.map((row) => renderSourceRow(row))
                    )}
                  </ScrollAreaContent>
                </ScrollArea>
              </CardContent>
            </Card>
          </div>
          </div>
        )}
      </div>

      <ConfirmationDialog
        textOnlyActions
        open={clearConfirmOpen}
        onOpenChange={(nextOpen) => {
          if (!clearBusy) setClearConfirmOpen(nextOpen);
        }}
        title={t('settings.usage.clearDialog.title')}
        description={t('settings.usage.clearDialog.description')}
        confirmLabel={t('settings.usage.clearDialog.confirm')}
        confirmVariant="destructive"
        confirmPending={clearBusy}
        media={<Trash2Icon />}
        mediaVariant="destructive"
        buttonSize="sm"
        onConfirm={() => void handleClearHistory()}
      />
    </div>
  );
};
