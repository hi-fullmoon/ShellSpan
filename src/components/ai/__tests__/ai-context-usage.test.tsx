import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { AiContextMeter } from '../workspace/ai-context-meter';
import { projectContextUsage } from '@/lib/ai/context-usage';
import type { AgentSessionEvent } from '@/types/agent-session';
import capture from '@/tests/fixtures/context-usage-runtime.json';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';

afterEach(cleanup);
const usageAt = (stream: readonly AgentSessionEvent[], seq: number) =>
  projectContextUsage(stream.filter(event => event.seq <= seq));

it.each(['zh-CN', 'en-US'] as const)('keeps confirmation stable and estimates separate in %s', async locale => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const user = userEvent.setup();
  const events = capture.requestTransitions as readonly AgentSessionEvent[];
  const { container, rerender } = render(<AiContextMeter usage={usageAt(events, 6507)} />);
  await user.click(screen.getByRole('button'));
  const header = container.ownerDocument.querySelector('.ai-context-meter-header')!;
  expect(header).toHaveTextContent('26%');
  expect(header).toHaveTextContent('81K / 312K');
  expect(header).not.toHaveTextContent('~');
  expect(screen.getByRole('dialog')).toHaveTextContent('~117K');
  expect(screen.getByRole('dialog').querySelector('.ai-context-meter-note')).toBeNull();
  expect(container.ownerDocument.querySelectorAll('.ai-context-meter-bar > span')).toHaveLength(1);
  rerender(<AiContextMeter usage={usageAt(events, 6684)} />);
  expect(header).toHaveTextContent('85.3K / 312K');
  rerender(<AiContextMeter usage={usageAt(events, 6710)} />);
  expect(header).toHaveTextContent('85.3K / 312K');
  expect(header).toHaveTextContent('27%');
  expect(screen.getByRole('dialog')).toHaveTextContent('~128K');
  expect(within(screen.getByRole('dialog')).getByText(locale === 'zh-CN' ? '最新输入估算' : 'Latest input estimate')).toBeVisible();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each(['zh-CN', 'en-US'] as const)('clears pre-compaction usage without displaying zero in %s', async locale => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const events = capture.compaction as readonly AgentSessionEvent[];
  const user = userEvent.setup();
  const { rerender } = render(<AiContextMeter usage={usageAt(events, 5640)} />);
  await user.click(screen.getByRole('button'));
  const panel = screen.getByRole('dialog');
  expect(panel).toHaveTextContent('142K / 312K');
  rerender(<AiContextMeter usage={usageAt(events, 5666)} />);
  expect(panel).not.toHaveTextContent('142K');
  expect(panel.querySelector('.ai-context-meter-header')).not.toHaveTextContent('0%');
  expect(panel).toHaveTextContent('— / 312K');
  expect(panel).toHaveTextContent(locale === 'zh-CN' ? '待确认' : 'Pending');
  expect(panel).toHaveTextContent(locale === 'zh-CN' ? '上下文已压缩' : 'Context compacted');
  expect(panel.querySelectorAll('[data-slot="ai-context-estimate"]')).toHaveLength(0);
  rerender(<AiContextMeter usage={usageAt(events, 5672)} />);
  expect(panel).toHaveTextContent('~62.5K / 312K');
  expect(panel).toHaveTextContent(locale === 'zh-CN' ? '压缩后估算' : 'After compaction');
  expect(panel.querySelector('.ai-context-meter-note')).toBeVisible();
  rerender(<AiContextMeter usage={usageAt(events, 5977)} />);
  expect(panel).toHaveTextContent('49.3K / 312K');
  expect(panel).toHaveTextContent(locale === 'zh-CN' ? '已确认占用' : 'Confirmed usage');
  expect(panel.querySelector('.ai-context-meter-note')).toBeNull();
  expect(panel).not.toHaveTextContent(locale === 'zh-CN' ? '旧用量已清除' : 'previous usage was cleared');
});

it.each(['zh-CN', 'en-US'] as const)('renders manual compact action and handles click, disabled, and loading states in %s', async locale => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const user = userEvent.setup();
  const onCompact = vi.fn();
  const events = capture.requestTransitions as readonly AgentSessionEvent[];
  const { rerender } = render(
    <AiContextMeter usage={usageAt(events, 6507)} onCompact={onCompact} />,
  );

  await user.click(screen.getByRole('button'));
  const compactButton = within(screen.getByRole('dialog')).getByRole('button', {
    name: locale === 'zh-CN' ? '压缩上下文' : 'Compact context',
  });
  expect(compactButton).toBeEnabled();
  await user.click(compactButton);
  expect(onCompact).toHaveBeenCalledTimes(1);

  rerender(
    <AiContextMeter
      usage={usageAt(events, 6507)}
      onCompact={onCompact}
      compactDisabled
      compactDisabledReason={locale === 'zh-CN' ? '已压缩，继续对话后可再次压缩。' : 'Already compacted. Send a message first.'}
    />,
  );
  const disabledButton = within(screen.getByRole('dialog')).getByRole('button', {
    name: locale === 'zh-CN' ? '压缩上下文' : 'Compact context',
  });
  expect(disabledButton).toBeDisabled();
  expect(disabledButton).not.toHaveAttribute('title');
  await user.hover(disabledButton.parentElement!);
  expect(await screen.findByRole('tooltip')).toHaveTextContent(
    locale === 'zh-CN'
      ? '已压缩，继续对话后可再次压缩。'
      : 'Already compacted. Send a message first.',
  );

  rerender(<AiContextMeter usage={usageAt(events, 6507)} onCompact={onCompact} compacting />);
  const loadingButton = within(screen.getByRole('dialog')).getByRole('button', {
    name: locale === 'zh-CN' ? '压缩中…' : 'Compacting…',
  });
  expect(loadingButton).toBeDisabled();
  expect(loadingButton).toHaveAttribute('aria-busy', 'true');
});

it('omits threshold percentage when compactionThresholdTokens is zero instead of rendering null%', async () => {
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
  const user = userEvent.setup();
  render(
    <AiContextMeter
      usage={{
        source: 'estimated',
        usedTokens: 1_000,
        contextWindow: 128_000,
        requestBudget: {
          outputTokens: 4_096,
          safetyTokens: 2_048,
          usableInputTokens: 120_000,
          compactionThresholdTokens: 0,
          compactionTargetTokens: 0,
        },
      }}
      onCompact={vi.fn()}
    />,
  );

  await user.click(screen.getByRole('button'));
  const dialog = screen.getByRole('dialog');
  expect(dialog).not.toHaveTextContent('null%');
  expect(dialog.querySelector('[data-slot="ai-context-budget"] dd')).toHaveTextContent(/^0$/);
});
