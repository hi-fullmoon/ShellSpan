import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AiUsageSettingsSection } from '@/components/ai/ai-usage-settings-section';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import type { TokenUsageDayDetail, TokenUsageOverview } from '@/lib/ipc/tauri';

const mockGetOverview = vi.fn();
const mockGetDayDetail = vi.fn();
const mockClearHistory = vi.fn();

vi.mock('@/lib/ipc/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ipc/tauri')>();
  return {
    ...actual,
    invokeGetTokenUsageOverview: (...args: unknown[]) => mockGetOverview(...args),
    invokeGetTokenUsageDayDetail: (...args: unknown[]) => mockGetDayDetail(...args),
    invokeClearTokenUsageHistory: (...args: unknown[]) => mockClearHistory(...args),
  };
});

function buildOverview(overrides: Partial<TokenUsageOverview> = {}): TokenUsageOverview {
  return {
    startDay: '2026-09-28',
    endDay: '2026-12-26',
    summary: {
      breakdown: {
        requests: 42,
        reportedRequests: 40,
        uncachedInputTokens: 300_000,
        cacheReadTokens: 900_000,
        cacheWriteTokens: 50_000,
        outputTokens: 200_000,
        reasoningTokens: 40_000,
        totalTokens: 1_450_000,
      },
      activeDays: 14,
      currentStreakDays: 5,
      longestStreakDays: 8,
    },
    days: [
      {
        day: '2026-12-25',
        requests: 10,
        reportedRequests: 10,
        uncachedInputTokens: 50_000,
        cacheReadTokens: 200_000,
        cacheWriteTokens: 10_000,
        outputTokens: 40_000,
        reasoningTokens: 5_000,
        totalTokens: 300_000,
        topModelId: 'claude-sonnet-5-5',
      },
    ],
    byModel: [
      {
        modelId: 'claude-sonnet-5-5',
        providerPreset: 'anthropic',
        requests: 30,
        reportedRequests: 30,
        uncachedInputTokens: 200_000,
        cacheReadTokens: 750_000,
        cacheWriteTokens: 40_000,
        outputTokens: 150_000,
        reasoningTokens: 30_000,
        totalTokens: 1_140_000,
      },
    ],
    bySource: [
      { sourceKind: 'main', requests: 32, reportedRequests: 30, totalTokens: 1_100_000 },
      { sourceKind: 'subagent', requests: 10, reportedRequests: 10, totalTokens: 350_000 },
    ],
    availableProviders: ['anthropic', 'openai'],
    ...overrides,
  };
}

function buildDayDetail(day: string): TokenUsageDayDetail {
  return {
    day,
    breakdown: {
      requests: 10,
      reportedRequests: 10,
      uncachedInputTokens: 50_000,
      cacheReadTokens: 200_000,
      cacheWriteTokens: 10_000,
      outputTokens: 40_000,
      reasoningTokens: 5_000,
      totalTokens: 300_000,
    },
    byModel: [
      {
        modelId: 'claude-sonnet-5-5',
        providerPreset: 'anthropic',
        requests: 10,
        reportedRequests: 10,
        uncachedInputTokens: 50_000,
        cacheReadTokens: 200_000,
        cacheWriteTokens: 10_000,
        outputTokens: 40_000,
        reasoningTokens: 5_000,
        totalTokens: 300_000,
      },
    ],
    bySource: [
      { sourceKind: 'main', requests: 10, reportedRequests: 10, totalTokens: 300_000 },
    ],
  };
}

describe('AiUsageSettingsSection', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 11, 26, 12, 0, 0));
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    mockGetOverview.mockReset();
    mockGetDayDetail.mockReset();
    mockClearHistory.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('renders KPIs, calendar heatmap without native title attributes, and drills down on day click', async () => {
    mockGetOverview.mockResolvedValue(buildOverview());
    mockGetDayDetail.mockResolvedValue(buildDayDetail('2026-12-25'));

    const { container } = render(
      <TooltipProvider>
        <AiUsageSettingsSection active />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('1.45M')).toBeInTheDocument();
    });
    expect(screen.getByText('72.0%')).toBeInTheDocument();
    expect(screen.getByText('14 days')).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getByText('claude-sonnet-5-5')).toBeInTheDocument();
    // Native HTML title attributes are prohibited by UI conventions.
    expect(container.querySelector('[title]')).toBeNull();
    // Filter selects must stay inline (w-auto) rather than stretching full width.
    const comboboxes = screen.getAllByRole('combobox');
    expect(comboboxes).toHaveLength(2);
    for (const select of comboboxes) {
      expect(select).toHaveClass('w-auto');
    }
    // Calendar SVG scales cleanly via viewBox without a fixed pixel width attribute
    // and fills 100% card width for the 1-year range.
    const calendarGrid = screen.getByRole('grid', { name: 'Daily token usage heatmap calendar' });
    expect(calendarGrid).not.toHaveAttribute('width');
    expect(calendarGrid).toHaveClass('w-full', 'h-auto');
    expect(calendarGrid).not.toHaveStyle({ maxWidth: '739.5px' });

    const dayCell = container.querySelector('[data-usage-day="2026-12-25"]');
    expect(dayCell).not.toBeNull();
    fireEvent.click(dayCell!);

    await waitFor(() => {
      expect(mockGetDayDetail).toHaveBeenCalledWith(
        expect.objectContaining({ day: '2026-12-25' }),
      );
    });
    expect(screen.getByRole('button', { name: 'Back to range summary' })).toBeInTheDocument();
    expect(screen.getByText('2026-12-25 (day)')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Back to range summary' }));
    expect(screen.queryByRole('button', { name: 'Back to range summary' })).not.toBeInTheDocument();
  });

  it('toggles model filter when clicking a model distribution row and switches to source tab', async () => {
    mockGetOverview.mockResolvedValue(buildOverview());

    render(
      <TooltipProvider>
        <AiUsageSettingsSection active />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('claude-sonnet-5-5')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('claude-sonnet-5-5'));
    await waitFor(() => {
      expect(mockGetOverview).toHaveBeenLastCalledWith(
        expect.objectContaining({ modelId: 'claude-sonnet-5-5' }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'By source' }));
    expect(screen.getByText('Main session')).toBeInTheDocument();
    expect(screen.getByText('Subagent')).toBeInTheDocument();
  });

  it('renders empty state alongside the calendar skeleton when no requests exist', async () => {
    mockGetOverview.mockResolvedValue(
      buildOverview({
        summary: {
          breakdown: {
            requests: 0,
            reportedRequests: 0,
            uncachedInputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
          },
          activeDays: 0,
          currentStreakDays: 0,
          longestStreakDays: 0,
        },
        days: [],
        byModel: [],
        bySource: [],
        availableProviders: [],
      }),
    );

    render(
      <TooltipProvider>
        <AiUsageSettingsSection active />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('No token usage recorded yet')).toBeInTheDocument();
    });
    expect(screen.getByRole('grid', { name: 'Daily token usage heatmap calendar' })).toBeInTheDocument();
  });

  it('anchors the rank card to the breakdown card height with an internal ScrollArea for overflow', async () => {
    const models = Array.from({ length: 10 }, (_, index) => ({
      modelId: `model-${index + 1}`,
      providerPreset: 'openai',
      requests: 12 - index,
      reportedRequests: 12 - index,
      uncachedInputTokens: 50_000,
      cacheReadTokens: 100_000,
      cacheWriteTokens: 0,
      outputTokens: 20_000,
      reasoningTokens: 0,
      totalTokens: 170_000 - index * 10_000,
    }));

    mockGetOverview.mockResolvedValue(
      buildOverview({
        byModel: models,
        bySource: [
          { sourceKind: 'main', requests: 20, reportedRequests: 20, totalTokens: 600_000 },
          { sourceKind: 'title', requests: 4, reportedRequests: 4, totalTokens: 50_000 },
        ],
      }),
    );

    const { container } = render(
      <TooltipProvider>
        <AiUsageSettingsSection active />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('model-1')).toBeInTheDocument();
    });

    // All models render inside the card's ScrollArea without artificial min-height padding or truncation.
    expect(screen.getByText('model-10')).toBeInTheDocument();
    const breakdownGrid = container.querySelector('[data-usage-breakdown-grid]');
    expect(breakdownGrid).toHaveClass('@min-[40rem]:grid-cols-2');
    const anchoredCard = breakdownGrid?.querySelector('[class*="@min-[40rem]:absolute"]');
    expect(anchoredCard).not.toBeNull();
    expect(anchoredCard).toHaveClass('@min-[40rem]:inset-0', 'pb-0');

    const scrollContent = anchoredCard?.querySelector('[data-slot="scroll-area-content"]');
    expect(scrollContent).toHaveClass('px-3', 'pb-3');
    expect(scrollContent).not.toHaveClass('group-data-[has-overflow-y]/scroll-area:pr-4');

    // Switching to By source keeps the same anchored card structure.
    fireEvent.click(screen.getByRole('button', { name: 'By source' }));
    expect(screen.getByText('Main session')).toBeInTheDocument();
    expect(screen.getByText('Title generation')).toBeInTheDocument();
  });
});
