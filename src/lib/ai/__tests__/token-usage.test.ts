import { describe, expect, it } from 'vitest';
import {
  buildUsageCalendarGrid,
  computeCacheHitRate,
  computeQuantileThresholds,
  formatCompactTokens,
  levelForValue,
  resolveUsageDateRange,
} from '@/lib/ai/token-usage';
import type { TokenUsageDayPoint } from '@/lib/ipc/tauri';

function makeDay(day: string, totalTokens: number, overrides: Partial<TokenUsageDayPoint> = {}): TokenUsageDayPoint {
  return {
    day,
    requests: totalTokens > 0 ? 3 : 0,
    reportedRequests: totalTokens > 0 ? 3 : 0,
    uncachedInputTokens: Math.round(totalTokens * 0.2),
    cacheReadTokens: Math.round(totalTokens * 0.6),
    cacheWriteTokens: Math.round(totalTokens * 0.05),
    outputTokens: Math.round(totalTokens * 0.15),
    reasoningTokens: 0,
    totalTokens,
    topModelId: 'claude-sonnet-5-5',
    ...overrides,
  };
}

describe('token-usage domain helpers', () => {
  it('resolves inclusive date ranges ending on today', () => {
    const range = resolveUsageDateRange(90, new Date(2026, 11, 26));
    expect(range.endDay).toBe('2026-12-26');
    expect(range.startDay).toBe('2026-09-28');
  });

  it('builds Monday-aligned calendar grid covering every day in range with quantile levels', () => {
    const days = [
      makeDay('2026-11-01', 10_000),
      makeDay('2026-11-10', 50_000),
      makeDay('2026-11-20', 200_000),
      makeDay('2026-12-01', 800_000),
      makeDay('2026-12-15', 5_000_000),
    ];
    const grid = buildUsageCalendarGrid('2026-11-01', '2026-12-26', days, 'total');

    expect(grid.cells).toHaveLength(56);
    expect(grid.cells[0]?.day).toBe('2026-11-01');
    expect(grid.cells[grid.cells.length - 1]?.day).toBe('2026-12-26');
    // 2026-11-01 is Sunday -> dayOfWeek 6 in Monday-first indexing.
    expect(grid.cells[0]?.dayOfWeek).toBe(6);
    // Active cells should span levels 1..4 without collapsing under an outlier day.
    const low = grid.cells.find((c) => c.day === '2026-11-01');
    const mid = grid.cells.find((c) => c.day === '2026-11-20');
    const high = grid.cells.find((c) => c.day === '2026-12-15');
    const empty = grid.cells.find((c) => c.day === '2026-11-02');
    expect(empty?.level).toBe(0);
    expect(low?.level).toBe(1);
    expect(mid?.level).toBeGreaterThanOrEqual(2);
    expect(high?.level).toBe(4);
    expect(grid.monthLabels.length).toBeGreaterThanOrEqual(1);
  });

  it('handles empty datasets safely without NaN thresholds', () => {
    const thresholds = computeQuantileThresholds([]);
    expect(thresholds).toEqual([1, 2, 3, 4]);
    expect(levelForValue(0, thresholds)).toBe(0);
    expect(computeCacheHitRate({ uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeNull();
  });

  it('formats compact tokens and computes cache hit rate accurately', () => {
    expect(formatCompactTokens(0)).toBe('0');
    expect(formatCompactTokens(950)).toBe('950');
    expect(formatCompactTokens(12_400)).toBe('12.4K');
    expect(formatCompactTokens(2_450_000)).toBe('2.45M');
    expect(formatCompactTokens(1_250_000_000)).toBe('1.25B');

    const rate = computeCacheHitRate({
      uncachedInputTokens: 200,
      cacheReadTokens: 750,
      cacheWriteTokens: 50,
    });
    expect(rate).toBeCloseTo(75, 5);
  });
});
