import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SurfaceVisibilityProvider } from '@/components/ui/surface-visibility';
import type { AiConversationNode } from '@/lib/ai/conversation-node';
import type { AiConversationTurnSummary } from '@/lib/ai/conversation-turns';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { Message, MessageScroller, type MessageScrollerVisibleNode } from '../../chat-primitives';
import { AiConversation } from '../ai-conversation';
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
    expect(nav.className).not.toContain('gap-0.5');

    const dots = screen.getAllByRole('button');
    expect(dots).toHaveLength(3);
    expect(dots[0].className).toContain('h-3');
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
    vi.useFakeTimers();
    try {
      fireEvent.pointerEnter(dots[0]);
      act(() => {
        dots[0].focus();
      });
      fireEvent.click(dots[0], { detail: 1 });
      expect(document.activeElement).not.toBe(dots[0]);
      fireEvent.pointerLeave(nav);
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(screen.queryByText('Inspect build errors')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps preview card open when moving pointer onto it, jumps on card click, and closes on leave', () => {
    vi.useFakeTimers();
    try {
      const onSelectTurn = vi.fn();
      const turns = [
        makeTurn(0, { promptText: 'Inspect build errors', replyPreview: 'Found two type mismatches.' }),
        makeTurn(1, { promptText: 'Commit changes', replyPreview: 'Pushed all 10 files to origin/main.' }),
      ];

      render(
        <AiConversationTurnNav
          turns={turns}
          activeTurnIndex={0}
          onSelectTurn={onSelectTurn}
        />,
      );

      const nav = screen.getByRole('navigation', { name: 'Conversation turns navigation' });
      const dots = screen.getAllByRole('button');

      // Hover second dot, leave rail, and move onto the preview popover before the close delay expires
      fireEvent.pointerEnter(dots[1]);
      const popover = document.querySelector<HTMLElement>('[data-slot="ai-turn-nav-popover"]');
      const card = document.querySelector<HTMLButtonElement>('[data-slot="ai-turn-nav-card"]');
      expect(popover).not.toBeNull();
      expect(card).not.toBeNull();
      expect(popover?.className).not.toContain('pointer-events-none');
      expect(card?.className).toContain('hover:bg-accent');
      expect(card?.className).toContain('cursor-pointer');
      expect(card?.getAttribute('aria-label')).toBe('Jump to turn 2 of 2: Commit changes');

      fireEvent.pointerLeave(nav);
      act(() => {
        vi.advanceTimersByTime(60);
      });
      fireEvent.pointerEnter(popover!);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.getByText('Commit changes')).toBeTruthy();

      // Leaving the popover and returning to the rail keeps it open
      fireEvent.pointerLeave(popover!);
      act(() => {
        vi.advanceTimersByTime(60);
      });
      fireEvent.pointerEnter(nav);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.getByText('Commit changes')).toBeTruthy();

      // Clicking the preview card jumps to the previewed turn and immediately dismisses the popover
      fireEvent.click(card!);
      expect(onSelectTurn).toHaveBeenCalledTimes(1);
      expect(onSelectTurn).toHaveBeenCalledWith(turns[1]);
      expect(document.querySelector('[data-slot="ai-turn-nav-popover"]')).toBeNull();

      // Hovering again and leaving the popover completely dismisses it after the grace delay
      fireEvent.pointerEnter(dots[0]);
      const reopenedPopover = document.querySelector<HTMLElement>('[data-slot="ai-turn-nav-popover"]');
      expect(reopenedPopover).not.toBeNull();
      fireEvent.pointerLeave(nav);
      fireEvent.pointerEnter(reopenedPopover!);
      fireEvent.pointerLeave(reopenedPopover!);
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(document.querySelector('[data-slot="ai-turn-nav-popover"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('inserts soft wrap opportunities after internal path separators without altering text content', () => {
    const turns = [
      makeTurn(0, {
        promptText: '分析 /Users/zhengbiwen/Developer/bijie-report 里的文件',
        replyPreview: '工作区 /Users/zhengbiwen/Developer/bijie-report 共 183 个文件（1 / 2）',
      }),
      makeTurn(1, { promptText: 'Follow up', replyPreview: 'Done.' }),
    ];

    render(
      <AiConversationTurnNav
        turns={turns}
        activeTurnIndex={0}
        onSelectTurn={vi.fn()}
      />,
    );

    const dots = screen.getAllByRole('button');
    fireEvent.pointerEnter(dots[0]);

    const promptEl = document.querySelector<HTMLElement>('[data-slot="ai-turn-nav-prompt"]');
    const replyEl = document.querySelector<HTMLElement>('[data-slot="ai-turn-nav-reply"]');
    expect(promptEl?.textContent).toBe('分析 /Users/zhengbiwen/Developer/bijie-report 里的文件');
    expect(replyEl?.textContent).toBe('工作区 /Users/zhengbiwen/Developer/bijie-report 共 183 个文件（1 / 2）');
    // Three internal slashes in `/Users/zhengbiwen/Developer/bijie-report`, none for leading `/` or spaced `1 / 2`.
    expect(promptEl?.querySelectorAll('wbr')).toHaveLength(3);
    expect(replyEl?.querySelectorAll('wbr')).toHaveLength(3);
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

describe('Turn navigation streaming and scroll performance regressions', () => {
  beforeEach(async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it('preserves completed turn dot DOM nodes and labels during streaming updates in AiConversation', () => {
    const baseNodes = makeNodeSeries(2);
    const streamingUser: AiConversationNode = {
      kind: 'userMessage',
      key: 'user:turn-2',
      sourceKind: 'agent',
      sessionId: 'sess-jump',
      turnId: 'turn-2',
      stepId: null,
      firstSeq: 4,
      lastSeq: 4,
      timestamp: '2026-12-25T11:02:00.000Z',
      messageId: 'u-2',
      content: 'Stream this response',
      delivery: 'committed',
    };
    const makeStreamingAssistant = (text: string, seq: number): AiConversationNode => ({
      kind: 'assistantMessage',
      key: 'assistant:turn-2',
      sourceKind: 'agent',
      sessionId: 'sess-jump',
      turnId: 'turn-2',
      stepId: 'step-2',
      firstSeq: 5,
      lastSeq: seq,
      timestamp: '2026-12-25T11:02:05.000Z',
      messageId: 'a-2',
      requestId: 'req-2',
      blocks: [{ type: 'text', text }],
      state: 'streaming',
    });

    const longPrefix = 'streaming '.repeat(150); // > 1280 chars
    const { container, rerender } = render(
      <AiConversation
        nodes={[...baseNodes, streamingUser, makeStreamingAssistant('Initial chunk', 5)]}
        status="running"
        throughSeq={5}
        showTurnNavigation
      />,
    );

    const initialDots = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-slot="ai-turn-nav-dot"]'));
    expect(initialDots).toHaveLength(3);
    const completedDot0 = initialDots[0];
    const completedDot1 = initialDots[1];
    const label0 = completedDot0.getAttribute('aria-label');
    const label1 = completedDot1.getAttribute('aria-label');

    // Update within preview window and then past preview window
    rerender(
      <AiConversation
        nodes={[...baseNodes, streamingUser, makeStreamingAssistant(longPrefix, 6)]}
        status="running"
        throughSeq={6}
        showTurnNavigation
      />,
    );
    rerender(
      <AiConversation
        nodes={[...baseNodes, streamingUser, makeStreamingAssistant(`${longPrefix} more text`, 7)]}
        status="running"
        throughSeq={7}
        showTurnNavigation
      />,
    );

    const updatedDots = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-slot="ai-turn-nav-dot"]'));
    expect(updatedDots).toHaveLength(3);
    expect(updatedDots[0]).toBe(completedDot0);
    expect(updatedDots[1]).toBe(completedDot1);
    expect(updatedDots[0].getAttribute('aria-label')).toBe(label0);
    expect(updatedDots[1].getAttribute('aria-label')).toBe(label1);
  });

  it('coalesces multiple scroll events in the same frame into a single onVisibleNodeChange call', () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback: FrameRequestCallback) => {
      const id = nextFrameId;
      nextFrameId += 1;
      frames.set(id, callback);
      return id;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      frames.delete(id);
    });
    const flushFrame = (): void => {
      const pending = Array.from(frames.entries());
      frames.clear();
      for (const [, callback] of pending) {
        callback(performance.now());
      }
    };

    const onVisibleNodeChange = vi.fn<(visible: MessageScrollerVisibleNode) => void>();
    const { container, unmount } = render(
      <MessageScroller followKey="1" ariaLabel="Conversation" onVisibleNodeChange={onVisibleNodeChange}>
        <Message key="m-0" role="user">
          <div data-ai-node-key="user:turn-0">Turn 0</div>
        </Message>
        <Message key="m-1" role="assistant">
          <div data-ai-node-key="assistant:turn-0">Reply 0</div>
        </Message>
        <Message key="m-2" role="user">
          <div data-ai-node-key="user:turn-1">Turn 1</div>
        </Message>
      </MessageScroller>,
    );

    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]');
    if (!viewport) throw new Error('MessageScroller viewport is unavailable');
    let scrollTop = 200;
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, get: () => 100 },
      scrollHeight: { configurable: true, get: () => 300 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = value; },
      },
      scrollTo: {
        configurable: true,
        value: vi.fn(({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); }),
      },
      getBoundingClientRect: {
        configurable: true,
        value: () => ({
          bottom: 100,
          height: 100,
          left: 0,
          right: 320,
          top: 0,
          width: 320,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }),
      },
    });
    const items = container.querySelectorAll<HTMLElement>('[data-slot="message-scroller-item"]');
    items.forEach((item, index) => {
      Object.defineProperty(item, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({
          bottom: (index + 1) * 100 - scrollTop,
          height: 100,
          left: 0,
          right: 320,
          top: index * 100 - scrollTop,
          width: 320,
          x: 0,
          y: index * 100 - scrollTop,
          toJSON: () => ({}),
        }),
      });
    });

    // Complete initial restore frames and initial visible-node report
    act(() => {
      flushFrame();
      flushFrame();
      flushFrame();
    });
    onVisibleNodeChange.mockClear();

    // Multiple scroll events before the next animation frame coalesce into one report
    scrollTop = 100;
    fireEvent.scroll(viewport);
    scrollTop = 50;
    fireEvent.scroll(viewport);
    scrollTop = 0;
    fireEvent.scroll(viewport);

    expect(onVisibleNodeChange).not.toHaveBeenCalled();

    act(() => {
      flushFrame();
    });
    expect(onVisibleNodeChange).toHaveBeenCalledTimes(1);
    expect(onVisibleNodeChange).toHaveBeenLastCalledWith({
      nodeKey: 'user:turn-0',
      atBottom: false,
    });

    // Unmounting cancels any queued frame without firing the callback
    onVisibleNodeChange.mockClear();
    scrollTop = 100;
    fireEvent.scroll(viewport);
    unmount();
    act(() => {
      flushFrame();
    });
    expect(onVisibleNodeChange).not.toHaveBeenCalled();
  });
});
