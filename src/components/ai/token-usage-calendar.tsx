import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import {
  formatCompactTokens,
  formatExactCount,
  formatMonthShort,
  formatWeekdayShort,
  type HeatmapLevel,
  type TokenUsageCalendarCell,
  type TokenUsageCalendarGrid,
  type TokenUsageMetric,
} from '@/lib/ai/token-usage';

const CELL_SIZE = 11;
const CELL_GAP = 2.5;
const CELL_STEP = CELL_SIZE + CELL_GAP;
const LEFT_LABEL_PAD = 22;
const TOP_LABEL_PAD = 18;

const LEVEL_FILLS: Record<HeatmapLevel, string> = {
  0: 'var(--app-surface-muted)',
  1: 'color-mix(in srgb, var(--app-success) 24%, var(--card))',
  2: 'color-mix(in srgb, var(--app-success) 48%, var(--card))',
  3: 'color-mix(in srgb, var(--app-success) 72%, var(--card))',
  4: 'color-mix(in srgb, var(--app-success) 96%, var(--card))',
};

const LEVEL_STROKES: Record<HeatmapLevel, string> = {
  0: 'var(--border)',
  1: 'color-mix(in srgb, var(--app-success) 34%, var(--border))',
  2: 'color-mix(in srgb, var(--app-success) 56%, var(--border))',
  3: 'color-mix(in srgb, var(--app-success) 78%, var(--border))',
  4: 'var(--app-success)',
};

export interface TokenUsageHeatmapLegendProps {
  readonly thresholds: readonly [number, number, number, number];
  readonly metric: TokenUsageMetric;
}

export const TokenUsageHeatmapLegend: React.FC<TokenUsageHeatmapLegendProps> = ({
  thresholds,
  metric,
}) => {
  const { t } = useI18n();
  const unitLabel = metric === 'requests'
    ? t('settings.usage.unit.requests')
    : t('settings.usage.unit.tokens');

  const descriptions = useMemo<Record<HeatmapLevel, string>>(() => ({
    0: t('settings.usage.legend.level0'),
    1: t('settings.usage.legend.range', {
      min: '1',
      max: formatCompactTokens(thresholds[0]),
      unit: unitLabel,
    }),
    2: t('settings.usage.legend.range', {
      min: formatCompactTokens(thresholds[0]),
      max: formatCompactTokens(thresholds[1]),
      unit: unitLabel,
    }),
    3: t('settings.usage.legend.range', {
      min: formatCompactTokens(thresholds[1]),
      max: formatCompactTokens(thresholds[2]),
      unit: unitLabel,
    }),
    4: t('settings.usage.legend.above', {
      min: formatCompactTokens(thresholds[2]),
      unit: unitLabel,
    }),
  }), [t, thresholds, unitLabel]);

  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <span>{t('settings.usage.legend.less')}</span>
      <div className="flex items-center gap-1">
        {([0, 1, 2, 3, 4] as const).map((level) => (
          <Tooltip key={level}>
            <TooltipTrigger
              render={
                <span
                  role="img"
                  aria-label={descriptions[level]}
                  className="inline-flex size-3 items-center justify-center rounded-[2.5px]"
                  style={{
                    backgroundColor: LEVEL_FILLS[level],
                    boxShadow: `inset 0 0 0 0.6px ${LEVEL_STROKES[level]}`,
                  }}
                />
              }
            />
            <TooltipContent>{descriptions[level]}</TooltipContent>
          </Tooltip>
        ))}
      </div>
      <span>{t('settings.usage.legend.more')}</span>
    </div>
  );
};

interface HoveredCellState {
  readonly cell: TokenUsageCalendarCell;
  readonly anchor: SVGRectElement;
}

export interface TokenUsageCalendarProps {
  readonly grid: TokenUsageCalendarGrid;
  readonly selectedDay: string | null;
  readonly onSelectDay: (day: string | null) => void;
}

export const TokenUsageCalendar: React.FC<TokenUsageCalendarProps> = ({
  grid,
  selectedDay,
  onSelectDay,
}) => {
  const { t, locale } = useI18n();
  const viewportRef = useRef<HTMLDivElement>(null);
  const cellRefs = useRef<Map<string, SVGRectElement>>(new Map());
  const [hovered, setHovered] = useState<HoveredCellState | null>(null);

  const cellIndexByCoord = useMemo(() => {
    const map = new Map<string, TokenUsageCalendarCell>();
    for (const cell of grid.cells) {
      map.set(`${cell.weekIndex}:${cell.dayOfWeek}`, cell);
    }
    return map;
  }, [grid.cells]);

  useEffect(() => {
    setHovered(null);
    const viewport = viewportRef.current;
    if (!viewport) return;
    if (viewport.scrollWidth > viewport.clientWidth + 1) {
      viewport.scrollLeft = viewport.scrollWidth;
    } else {
      viewport.scrollLeft = 0;
    }
  }, [grid.startDay, grid.endDay, grid.weeks]);

  const svgWidth = LEFT_LABEL_PAD + Math.max(0, grid.weeks * CELL_STEP - CELL_GAP) + 1;
  const svgHeight = TOP_LABEL_PAD + 7 * CELL_STEP - CELL_GAP + 1;
  const fillFullWidth = grid.weeks > 40;

  const weekdayLabels = useMemo(
    () => (locale === 'zh-CN'
      ? [
          { row: 0, text: '一' },
          { row: 2, text: '三' },
          { row: 4, text: '五' },
        ]
      : [
          { row: 0, text: 'Mon' },
          { row: 2, text: 'Wed' },
          { row: 4, text: 'Fri' },
        ]),
    [locale],
  );

  const handleCellKeyDown = (
    event: React.KeyboardEvent<SVGRectElement>,
    cell: TokenUsageCalendarCell,
  ): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelectDay(selectedDay === cell.day ? null : cell.day);
      return;
    }
    let nextWeek = cell.weekIndex;
    let nextDow = cell.dayOfWeek;
    if (event.key === 'ArrowRight') nextWeek += 1;
    else if (event.key === 'ArrowLeft') nextWeek -= 1;
    else if (event.key === 'ArrowDown') {
      nextDow += 1;
      if (nextDow > 6) {
        nextDow = 0;
        nextWeek += 1;
      }
    } else if (event.key === 'ArrowUp') {
      nextDow -= 1;
      if (nextDow < 0) {
        nextDow = 6;
        nextWeek -= 1;
      }
    } else {
      return;
    }
    event.preventDefault();
    const neighbor = cellIndexByCoord.get(`${nextWeek}:${nextDow}`);
    if (neighbor) {
      cellRefs.current.get(neighbor.day)?.focus();
    }
  };

  const hoveredPoint = hovered?.cell.point ?? null;
  const hoveredUnreported = hoveredPoint
    ? Math.max(0, hoveredPoint.requests - hoveredPoint.reportedRequests)
    : 0;

  return (
    <>
      <ScrollArea viewportRef={viewportRef} horizontal vertical={false} className="w-full">
        <div
          className="w-full"
          style={fillFullWidth ? { minWidth: '520px' } : undefined}
        >
          <svg
            viewBox={`0 0 ${svgWidth} ${svgHeight}`}
            role="grid"
            aria-label={t('settings.usage.calendar.ariaLabel')}
            className="block h-auto w-full select-none"
            style={fillFullWidth ? undefined : { maxWidth: `${svgWidth}px` }}
            onMouseLeave={() => setHovered(null)}
          >
            {weekdayLabels.map(({ row, text }) => (
              <text
                key={row}
                x={0}
                y={TOP_LABEL_PAD + row * CELL_STEP + CELL_SIZE - 1}
                fontSize={10}
                fill="var(--muted-foreground)"
              >
                {text}
              </text>
            ))}

            {grid.monthLabels.map((label) => (
              <text
                key={`${label.year}-${label.month}-${label.weekIndex}`}
                x={LEFT_LABEL_PAD + label.weekIndex * CELL_STEP}
                y={11}
                fontSize={10}
                fill="var(--muted-foreground)"
              >
                {formatMonthShort(label.month, locale)}
              </text>
            ))}

            {grid.cells.map((cell) => {
              const isSelected = selectedDay === cell.day;
              const point = cell.point;
              const cellAriaLabel = point
                ? t('settings.usage.calendar.cellLabel', {
                    day: cell.day,
                    tokens: formatExactCount(point.totalTokens, locale),
                    requests: formatExactCount(point.requests, locale),
                  })
                : t('settings.usage.calendar.cellEmptyLabel', { day: cell.day });

              return (
                <rect
                  key={cell.day}
                  ref={(node) => {
                    if (node) cellRefs.current.set(cell.day, node);
                    else cellRefs.current.delete(cell.day);
                  }}
                  x={LEFT_LABEL_PAD + cell.weekIndex * CELL_STEP}
                  y={TOP_LABEL_PAD + cell.dayOfWeek * CELL_STEP}
                  width={CELL_SIZE}
                  height={CELL_SIZE}
                  rx={2.5}
                  tabIndex={0}
                  role="gridcell"
                  aria-label={cellAriaLabel}
                  aria-selected={isSelected}
                  data-usage-day={cell.day}
                  data-usage-level={cell.level}
                  className="cursor-pointer outline-none focus-visible:stroke-[var(--ring)] focus-visible:stroke-[1.6]"
                  style={{
                    fill: LEVEL_FILLS[cell.level],
                    stroke: isSelected ? 'var(--ring)' : LEVEL_STROKES[cell.level],
                    strokeWidth: isSelected ? 1.8 : 0.6,
                  }}
                  onMouseEnter={(event) => setHovered({ cell, anchor: event.currentTarget })}
                  onFocus={(event) => setHovered({ cell, anchor: event.currentTarget })}
                  onBlur={() => setHovered((prev) => (prev?.cell.day === cell.day ? null : prev))}
                  onClick={() => onSelectDay(isSelected ? null : cell.day)}
                  onKeyDown={(event) => handleCellKeyDown(event, cell)}
                />
              );
            })}
          </svg>
        </div>
      </ScrollArea>

      <Tooltip
        open={hovered !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setHovered(null);
        }}
      >
        {hovered && (
          <TooltipContent anchor={hovered.anchor} className="w-56 p-2.5 text-xs">
            <div className="flex w-full items-center justify-between gap-2">
              <span className="font-semibold tabular-nums">{hovered.cell.day}</span>
              <span className="opacity-75">{formatWeekdayShort(hovered.cell.day, locale)}</span>
            </div>
            {hoveredPoint ? (
              <div className="mt-1.5 flex w-full flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="opacity-75">{t('settings.usage.tooltip.total')}</span>
                  <span className="font-semibold tabular-nums">
                    {formatExactCount(hoveredPoint.totalTokens, locale)}
                  </span>
                </div>
                <div className="flex flex-col gap-0.5 border-t border-current/15 pt-1 tabular-nums">
                  <div className="flex justify-between gap-2">
                    <span className="opacity-75">{t('settings.usage.breakdown.cacheRead')}</span>
                    <span>{formatCompactTokens(hoveredPoint.cacheReadTokens)}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="opacity-75">{t('settings.usage.breakdown.uncachedInput')}</span>
                    <span>{formatCompactTokens(hoveredPoint.uncachedInputTokens)}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="opacity-75">{t('settings.usage.breakdown.cacheWrite')}</span>
                    <span>{formatCompactTokens(hoveredPoint.cacheWriteTokens)}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="opacity-75">{t('settings.usage.breakdown.output')}</span>
                    <span>{formatCompactTokens(hoveredPoint.outputTokens)}</span>
                  </div>
                  {hoveredPoint.reasoningTokens > 0 && (
                    <div className="flex justify-between gap-2">
                      <span className="opacity-75">{t('settings.usage.breakdown.reasoning')}</span>
                      <span>{formatCompactTokens(hoveredPoint.reasoningTokens)}</span>
                    </div>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2 border-t border-current/15 pt-1">
                  <span className="shrink-0 opacity-75">
                    {t('settings.usage.tooltip.requests', {
                      count: formatExactCount(hoveredPoint.requests, locale),
                    })}
                  </span>
                  {hoveredPoint.topModelId && (
                    <span className="min-w-0 truncate font-mono">{hoveredPoint.topModelId}</span>
                  )}
                </div>
                {hoveredUnreported > 0 && (
                  <div className="opacity-80">
                    {t('settings.usage.tooltip.unreported', { count: hoveredUnreported })}
                  </div>
                )}
              </div>
            ) : (
              <div className="mt-1 w-full opacity-75">{t('settings.usage.tooltip.empty')}</div>
            )}
          </TooltipContent>
        )}
      </Tooltip>
    </>
  );
};
