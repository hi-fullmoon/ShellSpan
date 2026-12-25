import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SurfaceVisibilityProvider } from '@/components/ui/surface-visibility';
import type { AiConversationNode } from '@/lib/ai/conversation-node';
import type { AiConversationTurnSummary } from '@/lib/ai/conversation-turns';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { AiConversationTurnNav } from '../ai-conversation-turn-nav';
import { useConversationHistory } from '../use-conversation-history';

function makeTurn(index: number, overrides: Partial<AiConversationTurnSummary> = {}): AiConversationTurnSummary {
  return {
    index,
    nodeKey: `user:turn-${index}`,
    itemId: `user:u-${index}`,
    nodeIndex: index * 2,
    turnId: `turn-${index}`,
    promptText: `Prompt ${index + 1}`,
    imageCount: 0,
    replyPreview: `Reply preview for turn ${index + 1}`,
    errorText: null,
    status: 'completed',
    timestamp: '2026-12-25T11:47:00.000Z',
    ...overrides,
  };
}

function makeNodeSeries(turnCount: number): AiConversationNode[] {
  const nodes: AiConversationNode[] = [];
  for (let i = 0; i < turnCount; i += 1) {
    nodes.push(
      {
        kind: 'userMessage',
        key: `user:turn-${i}`,
        sourceKind: 'agent',
        sessionId: 'sess-jump',
        turnId: `turn-${i}`,
        stepId: null,
        firstSeq: i * 2,
        lastSeq: i * 2,
        timestamp: '2026-12-25T11:00:00.000Z',
        messageId: `u-${i}`,
        content: `Prompt ${i}`,
        delivery: 'committed',
      },
      {
        kind: 'assistantMessage',
        key: `assistant:turn-${i}`,
        sourceKind: 'agent',
        sessionId: 'sess-jump',
        turnId: `turn-${i}`,
        stepId: `step-${i}`,
        firstSeq: i * 2 + 1,
        lastSeq: i * 2 + 1,
        timestamp: '2026-12-25T11:00:05.000Z',
        messageId: `a-${i}`,
        requestId: `req-${i}`,
        blocks: [{ type: 'text', text: `Reply ${i}` }],
        state: 'completed',
      },
    );
  }
  return nodes;
}

describe('AiConversationTurnNav', () => {
  beforeEach(async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
  });

  afterEach(cleanup);

  it('does not render when fewer than 2 turns exist', () => {
    const { container } = render(
      <AiConversationTurnNav
        turns={[makeTurn(0)]}
        activeTurnIndex={0}
        onSelectTurn={vi.fn()}
      />,
    );
    expect(container.querySelector('[data-slot="ai-turn-nav"]')).toBeNull();
  });

  it('renders dots, shows hover preview card, supports keyboard navigation, and jumps on click', () => {
    const onSelectTurn = vi.fn();
    const turns = [
      makeTurn(0, { promptText: 'Inspect build errors', replyPreview: 'Found two type mismatches.' }),
      makeTurn(1, { promptText: 'Commit changes', replyPreview: 'Pushed all 10 files to origin/main.' }),
      makeTurn(2, { promptText: '', imageCount: 2, replyPreview: '', status: 'streaming' }),
    ];

    render(
      <AiConversationTurnNav
        turns={turns}
        activeTurnIndex={1}
        onSelectTurn={onSelectTurn}
      />,
    );

    const nav = screen.getByRole('navigation', { name: 'Conversation turns navigation' });
    expect(nav.className).toContain('hidden');
    expect(nav.className).toContain('@min-[720px]/ai-conversation:flex');

    const dots = screen.getAllByRole('button');
    expect(dots).toHaveLength(3);
    expect(dots[1].getAttribute('aria-current')).toBe('location');
    expect(dots[1].getAttribute('data-active')).toBe('true');
    expect(dots[0].getAttribute('title')).toBeNull();

    // Hovering second dot shows preview popover
    fireEvent.pointerEnter(dots[1]);
    expect(screen.getByText('Commit changes')).toBeTruthy();
    expect(screen.getByText('Pushed all 10 files to origin/main.')).toBeTruthy();
    expect(screen.getByText('2 of 3')).toBeTruthy();

    // Keyboard ArrowDown moves focus and updates preview to streaming image turn
    fireEvent.focus(dots[1]);
    fireEvent.keyDown(dots[1], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(dots[2]);
    expect(screen.getByText('Image attachment (2)')).toBeTruthy();
    expect(screen.getByText('Responding…')).toBeTruthy();
    expect(screen.getByText('3 of 3')).toBeTruthy();

    // Clicking first dot triggers onSelectTurn
    fireEvent.click(dots[0]);
    expect(onSelectTurn).toHaveBeenCalledTimes(1);
    expect(onSelectTurn).toHaveBeenCalledWith(turns[0]);

    // Escape dismisses preview card
    fireEvent.keyDown(dots[2], { key: 'Escape' });
    expect(screen.queryByText('Image attachment (2)')).toBeNull();

    // Pointer-clicking a dot blurs it so leaving the rail dismisses the preview card
    fireEvent.pointerEnter(dots[0]);
    act(() => {
      dots[0].focus();
    });
    fireEvent.click(dots[0], { detail: 1 });
    expect(document.activeElement).not.toBe(dots[0]);
    fireEvent.pointerLeave(nav);
    expect(screen.queryByText('Inspect build errors')).toBeNull();
  });

  it('uses localized zh-CN labels and clears preview when surface hides', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');

    const turns = [
      makeTurn(0, { promptText: '排查构建', replyPreview: '已经修复完成。' }),
      makeTurn(1, { promptText: '提交代码', replyPreview: '全部改动已提交。' }),
    ];

    const { rerender } = render(
      <SurfaceVisibilityProvider visible={true}>
        <AiConversationTurnNav
          turns={turns}
          activeTurnIndex={1}
          onSelectTurn={vi.fn()}
        />
      </SurfaceVisibilityProvider>,
    );

    const dots = screen.getAllByRole('button');
    fireEvent.pointerEnter(dots[1]);
    expect(screen.getByText('第 2 / 2 轮')).toBeTruthy();

    // Hiding the surface clears the portaled preview popover
    rerender(
      <SurfaceVisibilityProvider visible={false}>
        <AiConversationTurnNav
          turns={turns}
          activeTurnIndex={1}
          onSelectTurn={vi.fn()}
        />
      </SurfaceVisibilityProvider>,
    );
    expect(screen.queryByText('第 2 / 2 轮')).toBeNull();
  });
});

describe('useConversationHistory jumpToNode', () => {
  it('shifts sliding window when jumping to an out-of-window turn and skips shifting when already mounted', () => {
    const allNodes = makeNodeSeries(150); // 300 nodes total (> pageSize 80 and maxWindowNodes 240)
    const { result } = renderHook(() =>
      useConversationHistory(
        allNodes,
        80,
        undefined,
        undefined,
        undefined,
        undefined,
        { alignToTurn: true, maxWindowNodes: 160 },
      ),
    );

    // Initially displays the tail page
    expect(result.current.startIndex).toBeGreaterThan(0);
    expect(result.current.nodes.some((n) => n.key === 'user:turn-149')).toBe(true);
    expect(result.current.nodes.some((n) => n.key === 'user:turn-5')).toBe(false);

    // Jumping to an already visible turn does not shift the window
    let shifted = false;
    act(() => {
      shifted = result.current.jumpToNode('user:turn-149');
    });
    expect(shifted).toBe(false);

    // Jumping to an early turn shifts the window to include it and caps window size
    act(() => {
      shifted = result.current.jumpToNode('user:turn-5');
    });
    expect(shifted).toBe(true);
    expect(result.current.nodes.some((n) => n.key === 'user:turn-5')).toBe(true);
    expect(result.current.nodes.length).toBeLessThanOrEqual(160);
    expect(result.current.hasNewer).toBe(true);
  });
});
