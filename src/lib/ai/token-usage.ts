import type { Locale } from '@/types';
import type { TokenUsageBreakdown, TokenUsageDayPoint } from '@/lib/ipc/tauri';

export type TokenUsageRangeDays = 90 | 180 | 365;
export type TokenUsageMetric = 'total' | 'net' | 'requests';
export type HeatmapLevel = 0 | 1 | 2 | 3 | 4;

export interface TokenUsageDateRange {
  readonly startDay: string;
  readonly endDay: string;
}

export interface TokenUsageCalendarCell {
  readonly day: string;
  readonly weekIndex: number;
  readonly dayOfWeek: number; // 0 = Monday .. 6 = Sunday
  readonly value: number;
  readonly level: HeatmapLevel;
  readonly point: TokenUsageDayPoint | null;
}

export interface TokenUsageMonthLabel {
  readonly weekIndex: number;
  readonly month: number; // 0..11
  readonly year: number;
}

export interface TokenUsageCalendarGrid {
  readonly startDay: string;
  readonly endDay: string;
  readonly weeks: number;
  readonly cells: readonly TokenUsageCalendarCell[];
  readonly monthLabels: readonly TokenUsageMonthLabel[];
  readonly thresholds: readonly [number, number, number, number];
}

export function formatLocalIsoDay(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function parseLocalIsoDay(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function addLocalDays(date: Date, delta: number): Date {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  next.setDate(next.getDate() + delta);
  return next;
}

export function resolveUsageDateRange(
  rangeDays: TokenUsageRangeDays,
  today: Date = new Date(),
): TokenUsageDateRange {
  const endDate = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const startDate = addLocalDays(endDate, -(rangeDays - 1));
  return {
    startDay: formatLocalIsoDay(startDate),
    endDay: formatLocalIsoDay(endDate),
  };
}

export function getDayMetricValue(
  point: TokenUsageDayPoint | null | undefined,
  metric: TokenUsageMetric,
): number {
  if (!point) return 0;
  if (metric === 'requests') return point.requests;
  if (metric === 'net') {
    return point.uncachedInputTokens + point.cacheWriteTokens + point.outputTokens;
  }
  return point.totalTokens;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[base + 1];
  if (next !== undefined) {
    return sorted[base] + rest * (next - sorted[base]);
  }
  return sorted[base];
}

export function computeQuantileThresholds(
  values: readonly number[],
): readonly [number, number, number, number] {
  const nonZero = values.filter((value) => value > 0).sort((a, b) => a - b);
  if (nonZero.length === 0) return [1, 2, 3, 4];
  return [
    Math.max(1, Math.round(quantile(nonZero, 0.25))),
    Math.max(1, Math.round(quantile(nonZero, 0.5))),
    Math.max(1, Math.round(quantile(nonZero, 0.75))),
    Math.max(1, Math.round(quantile(nonZero, 0.9))),
  ];
}

export function levelForValue(
  value: number,
  thresholds: readonly [number, number, number, number],
): HeatmapLevel {
  if (value <= 0) return 0;
  if (value <= thresholds[0]) return 1;
  if (value <= thresholds[1]) return 2;
  if (value <= thresholds[2]) return 3;
  return 4;
}

export function buildUsageCalendarGrid(
  startDay: string,
  endDay: string,
  days: readonly TokenUsageDayPoint[],
  metric: TokenUsageMetric,
): TokenUsageCalendarGrid {
  const startDate = parseLocalIsoDay(startDay);
  const endDate = parseLocalIsoDay(endDay);
  const dayMap = new Map<string, TokenUsageDayPoint>();
  for (const point of days) {
    dayMap.set(point.day, point);
  }

  const metricValues = days.map((point) => getDayMetricValue(point, metric));
  const thresholds = computeQuantileThresholds(metricValues);

  // Align the first column to Monday (0 = Monday .. 6 = Sunday).
  const startDow = (startDate.getDay() + 6) % 7;
  const gridStart = addLocalDays(startDate, -startDow);
  const spanDays = Math.max(
    1,
    Math.round((endDate.getTime() - gridStart.getTime()) / 86_400_000) + 1,
  );
  const weeks = Math.ceil(spanDays / 7);

  const cells: TokenUsageCalendarCell[] = [];
  const monthLabels: TokenUsageMonthLabel[] = [];
  let lastMonth = -1;
  let lastMonthWeek = -10;

  for (let weekIndex = 0; weekIndex < weeks; weekIndex += 1) {
    let firstVisibleInWeek: Date | null = null;
    let visibleCountInWeek = 0;
    for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek += 1) {
      const cellDate = addLocalDays(gridStart, weekIndex * 7 + dayOfWeek);
      const day = formatLocalIsoDay(cellDate);
      if (day < startDay || day > endDay) continue;
      if (!firstVisibleInWeek) firstVisibleInWeek = cellDate;
      visibleCountInWeek += 1;
      const point = dayMap.get(day) ?? null;
      const value = getDayMetricValue(point, metric);
      cells.push({
        day,
        weekIndex,
        dayOfWeek,
        value,
        level: levelForValue(value, thresholds),
        point,
      });
    }

    if (firstVisibleInWeek) {
      const month = firstVisibleInWeek.getMonth();
      const nextWeekStart = addLocalDays(gridStart, (weekIndex + 1) * 7);
      const isLeadingSliver = weekIndex === 0
        && visibleCountInWeek < 4
        && nextWeekStart.getMonth() !== month;
      if (!isLeadingSliver && month !== lastMonth && weekIndex - lastMonthWeek >= 3) {
        lastMonth = month;
        lastMonthWeek = weekIndex;
        monthLabels.push({ weekIndex, month, year: firstVisibleInWeek.getFullYear() });
      }
    }
  }

  return {
    startDay,
    endDay,
    weeks,
    cells,
    monthLabels,
    thresholds,
  };
}

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 1 : 2)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  }
  return String(Math.round(value));
}

export function formatExactCount(value: number, locale: Locale): string {
  if (!Number.isFinite(value)) return '0';
  return new Intl.NumberFormat(locale).format(Math.round(value));
}

export function totalInputTokensOf(breakdown: Pick<TokenUsageBreakdown, 'uncachedInputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number {
  return breakdown.uncachedInputTokens + breakdown.cacheReadTokens + breakdown.cacheWriteTokens;
}

export function computeCacheHitRate(
  breakdown: Pick<TokenUsageBreakdown, 'uncachedInputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>,
): number | null {
  const inputTotal = totalInputTokensOf(breakdown);
  if (inputTotal <= 0) return null;
  return (breakdown.cacheReadTokens / inputTotal) * 100;
}

export function formatMonthShort(month: number, locale: Locale): string {
  if (locale === 'zh-CN') return `${month + 1}月`;
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return names[month] ?? '';
}

export function formatWeekdayShort(isoDay: string, locale: Locale): string {
  const dow = parseLocalIsoDay(isoDay).getDay();
  if (locale === 'zh-CN') {
    return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][dow] ?? '';
  }
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dow] ?? '';
}
