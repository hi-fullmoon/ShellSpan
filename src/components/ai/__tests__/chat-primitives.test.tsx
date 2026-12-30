import { StrictMode } from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiScrollAnchor } from '@/lib/ai/panel-route';
import { Message, MessageScroller } from '../chat-primitives';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

afterEach(() => vi.unstubAllGlobals());

function measureScroller(container: HTMLElement, itemCount: () => number) {
  const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
  let scrollTop = itemCount() * 100 + 32 - 100;
  const rect = (top: number, height: number) => ({
    top, bottom: top + height, height, left: 0, right: 320, width: 320,
    x: 0, y: top, toJSON: () => ({}),
  });
  const scrollTo = vi.fn(({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); });
  Object.defineProperties(viewport, {
    clientHeight: { configurable: true, value: 100 },
    scrollHeight: { configurable: true, get: () => itemCount() * 100 + 32 },
    scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
    scrollTo: { configurable: true, value: scrollTo },
    getBoundingClientRect: { configurable: true, value: () => rect(0, 100) },
  });
  const installItemRects = () => {
    container.querySelectorAll<HTMLElement>('[data-slot="message-scroller-item"]').forEach((item, index) => {
      item.getBoundingClientRect = () => rect(16 + index * 100 - scrollTop, 100);
    });
  };
  installItemRects();
  return {
    viewport, scrollTo, installItemRects,
    end: () => itemCount() * 100 + 32 - 100,
    get scrollTop() { return scrollTop; },
    set scrollTop(value: number) { scrollTop = value; },
  };
}

function ScrollAnchorRow({ id }: { id: string; scrollAnchor: boolean; scrollItemId?: string }) {
  return <div data-ai-node-key={id}>{id}</div>;
}

describe('MessageScroller', () => {
  it('reveals the positioned transcript after StrictMode remounts its effects', async () => {
    const { container } = render(
      <StrictMode>
        <MessageScroller followKey="initial">
          <div data-ai-node-key="response">Historical response</div>
        </MessageScroller>
      </StrictMode>,
    );
    const scroller = container.querySelector('[data-slot="message-scroller"]');
    expect(scroller).toHaveClass('invisible');
    await waitFor(() => expect(scroller).not.toHaveClass('invisible'));
  });

  it.each([
    { offset: -100, scrollTop: 300 },
    { offset: 100, scrollTop: 100 },
  ])('restores an end position at offset $offset without blank space and resumes following', async (anchor) => {
    let scrollTop = 0;
    let itemCount = 2;
    const thread = () => (
      <MessageScroller
        followKey={String(itemCount)}
        initialAnchor={{ nodeKey: 'last-response', ...anchor }}
      >
        <div data-ai-node-key="earlier">Earlier content</div>
        <div
          data-ai-node-key="last-response"
          ref={(node) => {
            if (!node) return;
            const viewport = node.closest<HTMLElement>('[data-message-scroller-viewport]')!;
            const content = node.closest<HTMLElement>('[data-slot="message-scroller-content"]')!;
            const rect = (top: number, height: number) => ({
              top, bottom: top + height, height, left: 0, right: 320, width: 320,
              x: 0, y: top, toJSON: () => ({}),
            });
            Object.defineProperties(viewport, {
              clientHeight: { configurable: true, value: 200 },
              scrollHeight: {
                configurable: true,
                get: () => 100 + itemCount * 100 + (Number.parseFloat((content.lastElementChild as HTMLElement).style.height) || 0),
              },
              scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
              scrollTo: { configurable: true, value: ({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); } },
              getBoundingClientRect: { configurable: true, value: () => rect(0, 200) },
            });
            // A reopened/collapsed transcript is shorter than when this offset was saved.
            content.querySelectorAll<HTMLElement>('[data-slot="message-scroller-item"]').forEach((item, index) => {
              item.getBoundingClientRect = () => rect((index === 0 ? 0 : 100 + index * 100) - scrollTop, index === 0 ? 200 : 100);
            });
          }}
        >
          A now shorter response
        </div>
        {itemCount > 2 && <div data-ai-node-key="new-response">More output</div>}
      </MessageScroller>
    );
    const { container, rerender } = render(thread());

    await waitFor(() => {
      expect(scrollTop).toBe(100);
      expect(container.querySelector('[data-message-scroller-spacer]')).toHaveAttribute('hidden');
    });
    // The deferred correction for content-visibility must also remain clamped.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(scrollTop).toBe(100);
    expect(container.querySelector('[data-message-scroller-spacer]')).toHaveAttribute('hidden');

    itemCount = 3;
    rerender(thread());
    await waitFor(() => expect(scrollTop).toBe(200));
  });

  it('uses an overlay ScrollArea around the message scroller viewport as the sole scroll owner', async () => {
    const { container } = render(
      <MessageScroller followKey="1" contentClassName="gap-2 px-3 py-3" ariaLabel="Conversation">
        <Message role="assistant">Response</Message>
      </MessageScroller>,
    );

    const scrollArea = container.querySelector('[data-slot="scroll-area"]');
    const scroller = scrollArea?.querySelector('[data-slot="message-scroller"]');
    const viewport = scroller?.querySelector('[data-message-scroller-viewport]');

    await waitFor(() => {
      expect(scrollArea).toBeInTheDocument();
      expect(scroller).toBeInTheDocument();
      expect(viewport).toBeInTheDocument();
      expect(viewport?.parentElement).toBe(scroller);
      expect(viewport).toHaveAttribute('data-slot', 'message-scroller-viewport');
      expect(viewport).toHaveAttribute('role', 'region');
      expect(viewport).toHaveAttribute('tabindex', '0');
      expect(viewport).toHaveClass('base-ui-disable-scrollbar', '[scrollbar-gutter:auto]');
      expect(viewport).toHaveStyle({ overflow: 'hidden scroll' });
      const content = viewport?.querySelector('[data-slot="message-scroller-content"]');
      expect(content).toBeInTheDocument();
      expect(content).toHaveAttribute('role', 'log');
      expect(content).toHaveClass('gap-2', 'px-3', 'py-3');
      expect(content).not.toHaveClass('gap-5', 'px-4', 'py-5');
      expect(content).toHaveStyle({ minWidth: '0' });
      const jumpButton = container.querySelector('[data-slot="message-scroller-button"]');
      expect(jumpButton).toHaveClass('rounded-full', 'border', 'border-border', 'bg-popover', 'shadow-2xs');
      expect(jumpButton).not.toHaveClass('hover:bg-accent', 'shadow-sm', 'hover:shadow-md');
    });
  });

  it('shows three loading dots while generating and restores the jump arrow when finished', () => {
    const { container, rerender } = render(<MessageScroller followKey="1" generating>Response</MessageScroller>);
    const jump = container.querySelector('[data-slot="message-scroller-button"]')!;
    expect(jump.querySelector('.ai-scroll-loading')).toHaveAttribute('aria-hidden', 'true');
    expect(jump.querySelectorAll('.ai-scroll-loading > span')).toHaveLength(3);
    expect(jump).not.toBeDisabled();
    rerender(<MessageScroller followKey="1" generating={false}>Response</MessageScroller>);
    expect(jump.querySelector('.ai-scroll-loading')).not.toBeInTheDocument();
    expect(jump.querySelector('svg')).toBeInTheDocument();
  });

  it('does not allocate spacing for empty conditional children', async () => {
    const { container } = render(
      <MessageScroller followKey="1" ariaLabel="Conversation">
        <div>First card</div>
        {false && <div>Hidden card</div>}
        <div>Second card</div>
      </MessageScroller>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll('[data-slot="message-scroller-item"]')).toHaveLength(2);
      expect(container.querySelector('[data-slot="message-scroller-content"]'))
        .toHaveClass('gap-4', 'px-3', 'py-4');
    });
  });

  it.each([
    { input: 'wheel', restored: false },
    { input: 'native scrollbar', restored: false },
    { input: 'content pointer', restored: false },
    { input: 'wheel', restored: true },
    { input: 'native scrollbar', restored: true },
    { input: 'content pointer', restored: true },
  ])('follows at the live edge, detaches on $input input, and jumps back to latest (restored: $restored)', async ({ input, restored }) => {
    let itemCount = 3;
    const thread = () => (
      <MessageScroller
        followKey={String(itemCount)}
        ariaLabel="Conversation"
        initialAnchor={restored ? { nodeKey: 'message-2', offset: 0, scrollTop: 200, atBottom: true } : undefined}
      >
        {Array.from({ length: itemCount }, (_, index) => (
          <Message key={`message-${index}`} role="assistant">
            Message {index}
          </Message>
        ))}
      </MessageScroller>
    );
    const { container, rerender } = render(thread());
    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]');
    if (!viewport) throw new Error('MessageScroller viewport is unavailable');
    let scrollTop = 200;
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, get: () => 100 },
      scrollHeight: { configurable: true, get: () => itemCount * 100 },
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
    const scrollTo = vi.mocked(viewport.scrollTo);
    const installItemRects = (): void => {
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
    };
    installItemRects();
    fireEvent.scroll(viewport);
    scrollTo.mockClear();

    itemCount = 4;
    rerender(thread());
    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
    expect(scrollTop).toBe(300);

    installItemRects();
    scrollTo.mockClear();
    if (input === 'native scrollbar') {
      // Native scrollbar gestures target the overflow viewport rather than a
      // separately mounted scrollbar element.
      fireEvent.pointerDown(viewport);
    } else if (input === 'content pointer') {
      fireEvent.pointerDown(viewport.querySelector('[data-slot="message-scroller-content"]')!);
    } else {
      fireEvent.wheel(viewport, { deltaY: -100 });
    }
    scrollTop = 100;
    fireEvent.scroll(viewport);
    const jump = container.querySelector<HTMLButtonElement>('[data-slot="message-scroller-button"]');
    await waitFor(() => expect(jump).toHaveAttribute('data-active', 'true'));

    // A downward gesture while still reading above the live edge must not resume follow.
    fireEvent.wheel(viewport, { deltaY: 20 });
    itemCount = 5;
    rerender(thread());
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(scrollTo).not.toHaveBeenCalled();

    installItemRects();
    fireEvent.click(jump!);
    expect(scrollTo).toHaveBeenCalledWith({ behavior: 'smooth', top: 400 });
    fireEvent.scroll(viewport);

    // Jump-to-latest resumes following subsequent output, too.
    itemCount = 6;
    rerender(thread());
    await waitFor(() => expect(scrollTop).toBe(500));
  });

  it.each(['content pointer', 'downward wheel'])('keeps following after $input at the bottom', async (input) => {
    let itemCount = 3;
    const thread = () => (
      <MessageScroller followKey={String(itemCount)}>
        {Array.from({ length: itemCount }, (_, index) => (
          <div key={index} data-ai-node-key={`node-${index}`}>Message {index}</div>
        ))}
      </MessageScroller>
    );
    const { container, rerender } = render(thread());
    const geometry = measureScroller(container, () => itemCount);
    await waitFor(() => expect(container.querySelector('[data-slot="message-scroller"]')).not.toHaveClass('invisible'));
    geometry.scrollTop = geometry.end();
    fireEvent.scroll(geometry.viewport);
    geometry.scrollTo.mockClear();

    if (input === 'content pointer') {
      fireEvent.pointerDown(container.querySelector('[data-slot="message-scroller-content"]')!);
    } else {
      fireEvent.wheel(geometry.viewport, { deltaY: 100 });
    }
    itemCount = 4;
    rerender(thread());
    geometry.installItemRects();

    await waitFor(() => expect(geometry.scrollTop).toBe(geometry.end()));
    expect(geometry.scrollTo).toHaveBeenCalled();
  });

  it('preserves the native bottom rubber-band overscroll while following at the live edge', async () => {
    let itemCount = 3;
    const thread = () => (
      <MessageScroller followKey={String(itemCount)}>
        {Array.from({ length: itemCount }, (_, index) => (
          <div key={index} data-ai-node-key={`node-${index}`}>Message {index}</div>
        ))}
      </MessageScroller>
    );
    const { container, rerender } = render(thread());
    const geometry = measureScroller(container, () => itemCount);
    await waitFor(() => expect(container.querySelector('[data-slot="message-scroller"]')).not.toHaveClass('invisible'));
    geometry.scrollTop = geometry.end();
    fireEvent.scroll(geometry.viewport);
    geometry.scrollTo.mockClear();

    // Downward wheel input at the exact bottom must stay native; a programmatic
    // clamp here would cancel the platform bounce (e.g. macOS rubber band).
    fireEvent.wheel(geometry.viewport, { deltaY: 100 });
    expect(geometry.scrollTo).not.toHaveBeenCalled();

    // The rubber band stretches scrollTop past the bottom edge while wheel
    // events keep firing; each of them must leave the stretched offset alone.
    geometry.scrollTop = geometry.end() + 24;
    fireEvent.scroll(geometry.viewport);
    fireEvent.wheel(geometry.viewport, { deltaY: 100 });
    expect(geometry.scrollTo).not.toHaveBeenCalled();
    expect(geometry.scrollTop).toBe(geometry.end() + 24);

    // Riding the bounce must not drop follow intent: streamed growth still lands on the live edge.
    itemCount = 4;
    rerender(thread());
    geometry.installItemRects();
    await waitFor(() => expect(geometry.scrollTop).toBe(geometry.end()));
    expect(geometry.scrollTo).toHaveBeenCalled();
  });

  it('preserves the bottom rubber-band overscroll while the pointer is pressed in the transcript', async () => {
    const { container } = render(
      <MessageScroller followKey="pressed">
        {Array.from({ length: 3 }, (_, index) => (
          <div key={index} data-ai-node-key={`node-${index}`}>Message {index}</div>
        ))}
      </MessageScroller>,
    );
    const geometry = measureScroller(container, () => 3);
    await waitFor(() => expect(container.querySelector('[data-slot="message-scroller"]')).not.toHaveClass('invisible'));
    geometry.scrollTop = geometry.end();
    fireEvent.scroll(geometry.viewport);
    geometry.scrollTo.mockClear();

    fireEvent.pointerDown(container.querySelector('[data-slot="message-scroller-content"]')!);
    geometry.scrollTop = geometry.end() + 24;
    fireEvent.scroll(geometry.viewport);

    expect(geometry.scrollTo).not.toHaveBeenCalled();
    expect(geometry.scrollTop).toBe(geometry.end() + 24);
  });

  it.each(['no input', 'content pointer', 'downward wheel'])('keeps following a growing streaming row after $input during resize lag', async (input) => {
    const BaseResizeObserver = globalThis.ResizeObserver;
    const resizeCallbacks: ResizeObserverCallback[] = [];
    class ResizeObserverMock extends BaseResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        resizeCallbacks.push(callback);
      }
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverMock);

    const { container } = render(
      <MessageScroller followKey="streaming">
        <div data-ai-node-key="response">Streaming response</div>
      </MessageScroller>,
    );
    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
    const content = container.querySelector<HTMLElement>('[data-slot="message-scroller-content"]')!;
    const item = container.querySelector<HTMLElement>('[data-slot="message-scroller-item"]')!;
    let height = 300;
    let scrollTop = 200;
    const rect = (top: number, rectHeight: number) => ({
      top, bottom: top + rectHeight, height: rectHeight, left: 0, right: 320, width: 320,
      x: 0, y: top, toJSON: () => ({}),
    });
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); });
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, get: () => height },
      scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
      scrollTo: { configurable: true, value: scrollTo },
      getBoundingClientRect: { configurable: true, value: () => rect(0, 100) },
    });
    item.getBoundingClientRect = () => rect(-scrollTop, height);
    await waitFor(() => expect(container.querySelector('[data-slot="message-scroller"]')).not.toHaveClass('invisible'));
    fireEvent.scroll(viewport);
    scrollTo.mockClear();

    // A streamed line wraps before MessageScroller's scheduled resize pass.
    height = 400;
    if (input === 'content pointer') {
      fireEvent.pointerDown(content);
      fireEvent.pointerUp(content);
    } else if (input === 'downward wheel') {
      fireEvent.wheel(viewport, { deltaY: 20 });
    }
    act(() => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
    });

    await waitFor(() => expect(scrollTop).toBe(300));
    expect(scrollTo).toHaveBeenCalled();
  });

  // Keyboard + streamed resize coverage lives in verify-ai-streaming.mjs,
  // exercising native layout/ResizeObserver rather than a followKey scroll write.

  it('anchors a new user turn near the top instead of chasing its streamed tail', async () => {
    let ids = ['first', 'second'];
    const thread = () => (
      <MessageScroller followKey={ids.join(':')}>
        {ids.map((id) => <ScrollAnchorRow key={id} id={id} scrollAnchor={id === 'user'} />)}
      </MessageScroller>
    );
    const { container, rerender } = render(thread());
    const geometry = measureScroller(container, () => ids.length);
    await waitFor(() => expect(container.querySelector('[data-slot="message-scroller"]')).not.toHaveClass('invisible'));
    geometry.scrollTop = geometry.end();
    fireEvent.scroll(geometry.viewport);

    ids = [...ids, 'user'];
    rerender(thread());
    geometry.installItemRects();
    const userItem = container.querySelector('[data-ai-node-key="user"]')!.closest('[data-slot="message-scroller-item"]');
    expect(userItem).toHaveAttribute('data-scroll-anchor', 'true');
    await waitFor(() => expect(geometry.scrollTo).toHaveBeenCalled());
    const anchoredScrollTop = geometry.scrollTop;
    expect(anchoredScrollTop).toBeLessThan(geometry.end());

    ids = [...ids, 'assistant'];
    rerender(thread());
    geometry.installItemRects();
    await waitFor(() => expect(geometry.scrollTop).toBe(anchoredScrollTop));
    expect(geometry.scrollTop).toBeLessThan(geometry.end());
    expect(userItem).toHaveAttribute('data-scroll-anchor', 'true');
  });

  it('keeps the new user message anchored when reading above the bottom', async () => {
    let ids = ['first', 'second'];
    const thread = () => (
      <MessageScroller followKey={ids.join(':')}>
        {ids.map((id) => <ScrollAnchorRow key={id} id={id} scrollAnchor={id === 'user'} />)}
      </MessageScroller>
    );
    const { container, rerender } = render(thread());
    const geometry = measureScroller(container, () => ids.length);
    await waitFor(() => expect(container.querySelector('[data-slot="message-scroller"]')).not.toHaveClass('invisible'));
    geometry.scrollTop = 0;
    fireEvent.wheel(geometry.viewport, { deltaY: -100 });
    fireEvent.scroll(geometry.viewport);
    geometry.scrollTo.mockClear();

    ids = [...ids, 'user'];
    rerender(thread());
    geometry.installItemRects();
    const userItem = container.querySelector('[data-ai-node-key="user"]')!.closest('[data-slot="message-scroller-item"]');
    expect(userItem).toHaveAttribute('data-scroll-anchor', 'true');
    await waitFor(() => expect(geometry.scrollTo).toHaveBeenCalled());
    expect(userItem).toHaveAttribute('data-scroll-anchor', 'true');
  });

  it('preserves a completed turn reading position when rows change and the conversation reopens', async () => {
    let itemCount = 2;
    let scrollTop = 0;
    let savedAnchor: AiScrollAnchor | undefined;
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); });
    const rect = (top: number) => ({
      top, bottom: top + 100, height: 100, left: 0, right: 320, width: 320,
      x: 0, y: top, toJSON: () => ({}),
    });
    const PositionedRow = ({ id, index }: {
      id: string;
      index: number;
      scrollAnchor?: boolean;
      scrollItemId?: string;
    }) => (
      <div
        data-ai-node-key={id}
        ref={(node) => {
          if (!node) return;
          const viewport = node.closest<HTMLElement>('[data-message-scroller-viewport]')!;
          const item = node.closest<HTMLElement>('[data-slot="message-scroller-item"]')!;
          Object.defineProperties(viewport, {
            clientHeight: { configurable: true, value: 100 },
            scrollHeight: { configurable: true, get: () => itemCount * 100 },
            scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
            scrollTo: { configurable: true, value: scrollTo },
            getBoundingClientRect: { configurable: true, value: () => rect(0) },
          });
          item.getBoundingClientRect = () => rect(index * 100 - scrollTop);
        }}
      >
        {id}
      </div>
    );
    const thread = (initialAnchor?: AiScrollAnchor) => (
      <MessageScroller
        followKey={String(itemCount)}
        turnAnchorKey="user"
        initialAnchor={initialAnchor}
        onAnchorChange={(anchor) => { savedAnchor = anchor; }}
      >
        <PositionedRow key="history" id="history" index={0} />
        <PositionedRow key="user" id="user" index={1} scrollAnchor scrollItemId="user" />
        {itemCount > 2 && <PositionedRow key="assistant" id="assistant" index={2} />}
      </MessageScroller>
    );
    const { container, rerender, unmount } = render(thread());
    const scroller = container.querySelector('[data-slot="message-scroller"]');

    expect(scroller).toHaveClass('invisible');
    await waitFor(() => expect(scrollTop).toBe(100));
    await waitFor(() => expect(scroller).not.toHaveClass('invisible'));
    expect(container.querySelector('[data-ai-node-key="user"]')?.closest('[data-slot="message-scroller-item"]'))
      .toHaveAttribute('data-scroll-anchor', 'true');

    fireEvent.scroll(container.querySelector('[data-message-scroller-viewport]')!);
    expect(savedAnchor).toEqual(expect.objectContaining({ atBottom: false }));
    itemCount = 3;
    rerender(thread());
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)); });
    expect(scrollTop).toBe(100);

    unmount();
    scrollTop = 0;
    const restored = render(thread(savedAnchor));
    await waitFor(() => expect(scrollTop).toBe(100));
    fireEvent.scroll(restored.container.querySelector('[data-message-scroller-viewport]')!);
    expect(savedAnchor).toEqual(expect.objectContaining({ atBottom: false }));
  });

  it('preserves a saved live-edge position instead of replaying the turn anchor', async () => {
    let scrollTop = 0;
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); });
    const rect = (top: number) => ({
      top, bottom: top + 100, height: 100, left: 0, right: 320, width: 320,
      x: 0, y: top, toJSON: () => ({}),
    });
    const PositionedRow = ({ id, index }: {
      id: string;
      index: number;
      scrollAnchor?: boolean;
      scrollItemId?: string;
    }) => (
      <div
        data-ai-node-key={id}
        ref={(node) => {
          if (!node) return;
          const viewport = node.closest<HTMLElement>('[data-message-scroller-viewport]')!;
          const item = node.closest<HTMLElement>('[data-slot="message-scroller-item"]')!;
          Object.defineProperties(viewport, {
            clientHeight: { configurable: true, value: 100 },
            scrollHeight: { configurable: true, value: 300 },
            scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
            scrollTo: { configurable: true, value: scrollTo },
            getBoundingClientRect: { configurable: true, value: () => rect(0) },
          });
          item.getBoundingClientRect = () => rect(index * 100 - scrollTop);
        }}
      >
        {id}
      </div>
    );

    render(
      <MessageScroller
        followKey="restored-live-edge"
        turnAnchorKey="user"
        initialAnchor={{ nodeKey: 'assistant', offset: 0, scrollTop: 200, atBottom: true }}
      >
        <PositionedRow key="history" id="history" index={0} />
        <PositionedRow key="user" id="user" index={1} scrollAnchor scrollItemId="user" />
        <PositionedRow key="assistant" id="assistant" index={2} />
      </MessageScroller>,
    );

    await waitFor(() => expect(scrollTop).toBe(200));
    expect(scrollTo).not.toHaveBeenCalledWith({ behavior: 'auto', top: 100 });
  });

  it('keeps the first visible node anchored when older rows are prepended', async () => {
    let keys = ['node-0', 'node-1', 'node-2'];
    const saved = vi.fn();
    const thread = () => (
      <MessageScroller followKey={keys.join(':')} ariaLabel="Conversation" onAnchorChange={saved}>
        {keys.map((key) => <div key={key} data-ai-node-key={key}>{key}</div>)}
      </MessageScroller>
    );
    const { container, rerender } = render(thread());
    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]');
    if (!viewport) throw new Error('MessageScroller viewport is unavailable');
    let scrollTop = 100;
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, get: () => 100 },
      scrollHeight: { configurable: true, get: () => keys.length * 100 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = value; },
      },
      scrollTo: {
        configurable: true,
        value: ({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); },
      },
      getBoundingClientRect: {
        configurable: true,
        value: () => ({ top: 0, bottom: 100, height: 100, left: 0, right: 320, width: 320, x: 0, y: 0, toJSON: () => ({}) }),
      },
    });
    const installRects = (): void => {
      container.querySelectorAll<HTMLElement>('[data-ai-node-key]').forEach((row) => {
        Object.defineProperty(row.parentElement!, 'getBoundingClientRect', {
          configurable: true,
          value: () => {
            const index = keys.indexOf(row.dataset.aiNodeKey ?? '');
            return ({
            top: index * 100 - scrollTop,
            bottom: (index + 1) * 100 - scrollTop,
            height: 100,
            left: 0,
            right: 320,
            width: 320,
            x: 0,
            y: index * 100 - scrollTop,
            toJSON: () => ({}),
          });
          },
        });
      });
    };
    installRects();
    fireEvent.scroll(viewport);
    expect(saved).toHaveBeenLastCalledWith({ nodeKey: 'node-1', offset: 0, scrollTop: 100, atBottom: false });

    keys = ['older', ...keys];
    rerender(thread());
    installRects();
    rerender(thread());
    await waitFor(() => expect(scrollTop).toBe(200));
  });

  it('saves the visible row without forcing layout inside offscreen messages', () => {
    const saved = vi.fn();
    const { container } = render(
      <MessageScroller followKey="long-thread" onAnchorChange={saved}>
        {Array.from({ length: 256 }, (_, index) => (
          <div key={index} data-ai-node-key={`node-${index}`}>Message {index}</div>
        ))}
      </MessageScroller>,
    );
    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
    const rect = (top: number) => ({ top, bottom: top + 100, height: 100, left: 0, right: 320, width: 320, x: 0, y: top, toJSON: () => ({}) });
    Object.defineProperties(viewport, {
      scrollTop: { configurable: true, value: 25_050, writable: true },
      scrollHeight: { configurable: true, value: 25_600 },
      clientHeight: { configurable: true, value: 100 },
      getBoundingClientRect: { configurable: true, value: () => rect(0) },
    });
    const measureMessage = vi.fn(() => rect(0));
    container.querySelectorAll<HTMLElement>('[data-ai-node-key]').forEach((node, index) => {
      node.getBoundingClientRect = measureMessage;
      node.parentElement!.getBoundingClientRect = () => rect(index * 100 - viewport.scrollTop);
    });

    fireEvent.scroll(viewport);

    expect(saved).toHaveBeenLastCalledWith({ nodeKey: 'node-250', offset: -50, scrollTop: 25_050, atBottom: false });
    expect(measureMessage).not.toHaveBeenCalled();

    viewport.scrollTop = 25_500;
    fireEvent.scroll(viewport);
    expect(saved).toHaveBeenLastCalledWith({ nodeKey: 'node-255', offset: 0, scrollTop: 25_500, atBottom: true });

    viewport.scrollTop = 25_495;
    fireEvent.scroll(viewport);
    expect(saved).toHaveBeenLastCalledWith(expect.objectContaining({ atBottom: true, scrollTop: 25_495 }));
  });

  it('does not replay saved scroll positions when the parent updates during reading', async () => {
    const children = <div data-ai-node-key="node-1">A long response</div>;
    const { container, rerender } = render(<MessageScroller followKey="1">{children}</MessageScroller>);
    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
    const scrollTo = vi.fn();
    Object.defineProperties(viewport, {
      scrollTop: { configurable: true, value: 120, writable: true },
      scrollTo: { configurable: true, value: scrollTo },
    });

    rerender(
      <MessageScroller followKey="2" initialAnchor={{ nodeKey: 'node-1', offset: -20, scrollTop: 120 }}>
        {children}
      </MessageScroller>,
    );
    await new Promise((resolve) => window.setTimeout(resolve, 0));

    expect(viewport.scrollTop).toBe(120);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('aligns a growing streamed row in the render commit only while following', async () => {
    let height = 300;
    let scrollTop = 200;
    const row = (text: string, key: string) => (
      <MessageScroller followKey={key}>
        <div data-ai-node-key="answer">{text}</div>
      </MessageScroller>
    );
    const { container, rerender } = render(row('First line', '1'));
    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); });
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, get: () => height },
      scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
      scrollTo: { configurable: true, value: scrollTo },
    });
    await waitFor(() => expect(container.querySelector('[data-slot="message-scroller"]')).not.toHaveClass('invisible'));
    scrollTo.mockClear();
    viewport.removeAttribute('data-scrollable');

    height = 324;
    rerender(row('First line\nSecond line', '2'));
    expect(scrollTop).toBe(224);
    expect(scrollTo).toHaveBeenCalledWith({ top: 224, behavior: 'instant' });

    fireEvent.wheel(viewport, { deltaY: -144 });
    scrollTop = 80;
    viewport.dataset.scrollable = 'end';
    scrollTo.mockClear();
    height = 348;
    rerender(row('First line\nSecond line\nThird line', '3'));
    expect(scrollTop).toBe(80);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('detaches bottom following when expanding a disclosure trigger so height growth does not chase the bottom', async () => {
    const BaseResizeObserver = globalThis.ResizeObserver;
    const resizeCallbacks: ResizeObserverCallback[] = [];
    class ResizeObserverMock extends BaseResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        resizeCallbacks.push(callback);
      }
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverMock);

    const { container } = render(
      <MessageScroller followKey="completed">
        <div data-ai-node-key="step">
          <button type="button" data-slot="collapsible-trigger" aria-expanded="false">
            Expand step
          </button>
          <button type="button" data-slot="collapsible-trigger" aria-expanded="true">
            Collapse step
          </button>
          <button type="button" aria-haspopup="dialog" aria-expanded="false">
            Usage popover
          </button>
        </div>
      </MessageScroller>,
    );
    const scroller = container.querySelector<HTMLElement>('[data-slot="message-scroller"]')!;
    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
    let height = 300;
    let scrollTop = 200;
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); });
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, get: () => height },
      scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
      scrollTo: { configurable: true, value: scrollTo },
    });
    await waitFor(() => expect(scroller).not.toHaveClass('invisible'));
    expect(scroller).toHaveAttribute('data-following', 'true');
    scrollTo.mockClear();

    // Popover triggers and collapsing already-open disclosures preserve bottom following.
    fireEvent.click(container.querySelector('[aria-haspopup="dialog"]')!);
    expect(scroller).toHaveAttribute('data-following', 'true');
    fireEvent.click(container.querySelector('[data-slot="collapsible-trigger"][aria-expanded="true"]')!);
    expect(scroller).toHaveAttribute('data-following', 'true');

    // Expanding a collapsed disclosure switches to reading so animated height growth does not jitter the bottom.
    fireEvent.click(container.querySelector('[data-slot="collapsible-trigger"][aria-expanded="false"]')!);
    expect(scroller).toHaveAttribute('data-following', 'false');

    height = 420;
    act(() => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
    });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(scrollTop).toBe(200);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('synchronously aligns scrollTop during ResizeObserver while following before the next animation frame', async () => {
    const BaseResizeObserver = globalThis.ResizeObserver;
    const resizeCallbacks: ResizeObserverCallback[] = [];
    class ResizeObserverMock extends BaseResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        resizeCallbacks.push(callback);
      }
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverMock);

    const { container } = render(
      <MessageScroller followKey="streaming" generating>
        <div data-ai-node-key="response">Streaming response</div>
      </MessageScroller>,
    );
    const scroller = container.querySelector<HTMLElement>('[data-slot="message-scroller"]')!;
    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
    let height = 300;
    let scrollTop = 200;
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); });
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, get: () => height },
      scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
      scrollTo: { configurable: true, value: scrollTo },
    });
    await waitFor(() => expect(scroller).not.toHaveClass('invisible'));
    scrollTo.mockClear();

    height = 360;
    act(() => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
    });

    // Must already be aligned synchronously inside ResizeObserver, before any rAF runs.
    expect(scrollTop).toBe(260);
    expect(scrollTo).toHaveBeenCalledWith({ top: 260, behavior: 'instant' });
  });

  it('restores a reading scroll position after a retained panel is hidden and shown again', async () => {
    const BaseResizeObserver = globalThis.ResizeObserver;
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    class ResizeObserverMock extends BaseResizeObserver {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        this.callback = callback;
        resizeCallbacks.add(callback);
      }
      override disconnect() {
        resizeCallbacks.delete(this.callback);
        super.disconnect();
      }
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverMock);

    const { container } = render(
      <MessageScroller followKey="history">
        <div data-ai-node-key="older">Older history</div>
        <div data-ai-node-key="latest">Latest reply</div>
      </MessageScroller>,
    );
    const scroller = container.querySelector<HTMLElement>('[data-slot="message-scroller"]')!;
    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
    let clientHeight = 100;
    let scrollHeight = 600;
    let scrollTop = 500;
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); });
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, get: () => clientHeight },
      scrollHeight: { configurable: true, get: () => scrollHeight },
      scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
      scrollTo: { configurable: true, value: scrollTo },
    });
    await waitFor(() => expect(scroller).not.toHaveClass('invisible'));

    // User scrolls up to read older messages.
    fireEvent.wheel(viewport, { deltaY: -120 });
    scrollTop = 180;
    fireEvent.scroll(viewport);
    expect(scroller).toHaveAttribute('data-following', 'false');
    scrollTo.mockClear();

    // Panel hides via display: none, collapsing viewport height and resetting browser scrollTop to 0.
    clientHeight = 0;
    scrollHeight = 0;
    scrollTop = 0;
    act(() => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
    });

    // Panel reopens: layout returns with scrollTop still at browser-reset 0.
    clientHeight = 100;
    scrollHeight = 600;
    act(() => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
    });

    expect(scrollTop).toBe(180);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(scroller).toHaveAttribute('data-following', 'false');
  });

  it('keeps an active short turn spacer across waiting or completion, and hides it on reopened history or once filled', async () => {
    let answerHeight = 40;
    const renderTurn = (turnAnchorKey: string, generating: boolean, includeSecondUser = false) => (
      <MessageScroller followKey={`${turnAnchorKey}:${generating}:${answerHeight}`} turnAnchorKey={turnAnchorKey} generating={generating}>
        <ScrollAnchorRow key="first" id="first" scrollAnchor={!includeSecondUser} scrollItemId="first" />
        <div key="first-answer" data-ai-node-key="first-answer">First answer</div>
        {includeSecondUser && <ScrollAnchorRow key="second" id="second" scrollAnchor scrollItemId="second" />}
        {includeSecondUser && <div key="second-answer" data-ai-node-key="second-answer">Second answer</div>}
      </MessageScroller>
    );

    const { container, rerender } = render(renderTurn('first', false));
    const spacer = () => container.querySelector<HTMLElement>('[data-message-scroller-spacer]')!;
    expect(spacer()).toHaveClass('hidden');

    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
    const rect = (top: number, height: number) => ({
      top, bottom: top + height, height, left: 0, right: 320, width: 320,
      x: 0, y: top, toJSON: () => ({}),
    });
    let scrollTop = 0;
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); });
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 200 },
      scrollHeight: { configurable: true, get: () => 400 + answerHeight },
      scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
      scrollTo: { configurable: true, value: scrollTo },
      getBoundingClientRect: { configurable: true, value: () => rect(0, 200) },
    });
    await waitFor(() => expect(container.querySelector('[data-slot="message-scroller"]')).not.toHaveClass('invisible'));

    rerender(renderTurn('second', true, true));
    expect(spacer()).not.toHaveClass('hidden');
    await act(async () => { await Promise.resolve(); });

    // Entering waiting or completing a short turn keeps the spacer so the top-aligned message does not jump back down.
    rerender(renderTurn('second', false, true));
    expect(spacer()).not.toHaveClass('hidden');
    await act(async () => { await Promise.resolve(); });

    // Scrolling up to read history while the turn later fills the viewport releases the obsolete spacer without moving scrollTop.
    fireEvent.wheel(viewport, { deltaY: -80 });
    scrollTop = 20;
    fireEvent.scroll(viewport);
    scrollTo.mockClear();

    answerHeight = 240;
    const items = container.querySelectorAll<HTMLElement>('[data-slot="message-scroller-item"]');
    items.forEach((item, index) => {
      const top = index === 2 ? 200 : index === 3 ? 260 : index * 100;
      const height = index === 3 ? answerHeight : 60;
      item.getBoundingClientRect = () => rect(top - scrollTop, height);
    });
    rerender(renderTurn('second', true, true));

    await waitFor(() => expect(spacer()).toHaveClass('hidden'));
    expect(scrollTop).toBe(20);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('restores top-alignment before paint when an anchored turn update clamps scrollTop backwards', async () => {
    const rect = (top: number, height: number) => ({
      top, bottom: top + height, height, left: 0, right: 320, width: 320,
      x: 0, y: top, toJSON: () => ({}),
    });
    let scrollTop = 0;
    let scrollHeight = 600;
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => { scrollTop = Number(top ?? 0); });
    let clampOnUnmount = false;

    const ClampingIndicator = () => (
      <div
        data-ai-node-key="pending-indicator"
        ref={(node) => {
          if (node === null && clampOnUnmount) {
            // Simulate WebKit synchronously clamping scrollTop backwards during
            // React's deletion-before-insertion commit at the turn spacer edge.
            scrollTop -= 24;
          }
        }}
      >
        Processing
      </div>
    );

    const renderThread = (stage: 'history' | 'waiting' | 'thinking') => (
      <MessageScroller
        followKey={stage}
        turnAnchorKey={stage === 'history' ? undefined : 'turn-2'}
        generating={stage !== 'history'}
      >
        <div key="history" data-ai-node-key="history">History</div>
        {stage !== 'history' && (
          <ScrollAnchorRow key="turn-2" id="turn-2" scrollAnchor scrollItemId="turn-2" />
        )}
        {stage === 'waiting' && <ClampingIndicator key="indicator" />}
        {stage === 'thinking' && <div key="thinking" data-ai-node-key="thinking">Thinking…</div>}
      </MessageScroller>
    );

    const { container, rerender } = render(renderThread('history'));
    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
    const content = container.querySelector<HTMLElement>('[data-slot="message-scroller-content"]')!;
    const spacer = content.querySelector<HTMLElement>('[data-message-scroller-spacer]')!;
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, get: () => scrollHeight },
      scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
      scrollTo: { configurable: true, value: scrollTo },
      getBoundingClientRect: { configurable: true, value: () => rect(0, 300) },
    });
    const syncRects = () => {
      const items = content.querySelectorAll<HTMLElement>('[data-slot="message-scroller-item"]');
      items.forEach((item) => {
        if (item.dataset.messageId === 'turn-2') {
          item.getBoundingClientRect = () => rect(400 - scrollTop, 80);
        } else if (item.querySelector('[data-ai-node-key="history"]')) {
          item.getBoundingClientRect = () => rect(0 - scrollTop, 400);
        } else {
          item.getBoundingClientRect = () => rect(480 - scrollTop, 24);
        }
      });
    };
    syncRects();
    await waitFor(() => expect(container.querySelector('[data-slot="message-scroller"]')).not.toHaveClass('invisible'));

    // Submit follow-up turn and settle top-alignment at scrollTop = 400.
    scrollHeight = 700;
    rerender(renderThread('waiting'));
    syncRects();
    spacer.hidden = false;
    spacer.style.height = '196px';
    scrollTop = 400;
    fireEvent.scroll(viewport);
    scrollTo.mockClear();

    // Unmount indicator while inserting Thinking…: clamp simulates WebKit's -24px jump.
    clampOnUnmount = true;
    scrollHeight = 731;
    rerender(renderThread('thinking'));
    syncRects();

    // Scroll position must already be restored synchronously before any rAF runs.
    expect(scrollTop).toBe(400);
    expect(scrollTo).toHaveBeenCalledWith({ top: 400, behavior: 'instant' });

    // Detaching into reading mode must not pull the reader back to the anchor.
    fireEvent.wheel(viewport, { deltaY: -120 });
    scrollTop = 120;
    fireEvent.scroll(viewport);
    scrollTo.mockClear();
    rerender(renderThread('thinking'));
    expect(scrollTop).toBe(120);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('undoes a mid-scroll backward clamp without cancelling or skipping smooth turn anchoring', async () => {
    const rect = (top: number, height: number) => ({
      top, bottom: top + height, height, left: 0, right: 320, width: 320,
      x: 0, y: top, toJSON: () => ({}),
    });
    let scrollTop = 0;
    let scrollHeight = 400;
    const scrollCalls: ScrollToOptions[] = [];
    const scrollTo = vi.fn((options: ScrollToOptions) => {
      scrollCalls.push(options);
      if (options.behavior !== 'smooth') scrollTop = Number(options.top ?? 0);
    });
    let clampOnUnmount = false;

    const ClampingIndicator = () => (
      <div
        data-ai-node-key="pending-indicator"
        ref={(node) => {
          if (node === null && clampOnUnmount) scrollTop = 376;
        }}
      >
        Processing
      </div>
    );

    const renderThread = (stage: 'history' | 'waiting' | 'thinking') => (
      <MessageScroller
        followKey={stage}
        turnAnchorKey={stage === 'history' ? undefined : 'turn-2'}
        generating={stage !== 'history'}
      >
        <div key="history" data-ai-node-key="history">History</div>
        {stage !== 'history' && (
          <ScrollAnchorRow key="turn-2" id="turn-2" scrollAnchor scrollItemId="turn-2" />
        )}
        {stage === 'waiting' && <ClampingIndicator key="indicator" />}
        {stage === 'thinking' && <div key="thinking" data-ai-node-key="thinking">Thinking…</div>}
      </MessageScroller>
    );

    const { container, rerender } = render(renderThread('history'));
    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
    const content = container.querySelector<HTMLElement>('[data-slot="message-scroller-content"]')!;
    const spacer = content.querySelector<HTMLElement>('[data-message-scroller-spacer]')!;
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, get: () => scrollHeight },
      scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
      scrollTo: { configurable: true, value: scrollTo },
      getBoundingClientRect: { configurable: true, value: () => rect(0, 300) },
    });
    const syncRects = () => {
      const items = content.querySelectorAll<HTMLElement>('[data-slot="message-scroller-item"]');
      items.forEach((item) => {
        if (item.dataset.messageId === 'turn-2') {
          item.getBoundingClientRect = () => rect(400 - scrollTop, 80);
        } else if (item.querySelector('[data-ai-node-key="history"]')) {
          item.getBoundingClientRect = () => rect(0 - scrollTop, 400);
        } else {
          item.getBoundingClientRect = () => rect(480 - scrollTop, 24);
        }
      });
    };
    syncRects();
    await waitFor(() => expect(container.querySelector('[data-slot="message-scroller"]')).not.toHaveClass('invisible'));

    scrollHeight = 700;
    rerender(renderThread('waiting'));
    syncRects();
    spacer.hidden = false;
    spacer.style.height = '196px';
    viewport.style.scrollBehavior = 'smooth';
    // Smooth scroll is 12px away from the target (388 of 400), not yet settled.
    scrollTop = 388;
    scrollCalls.length = 0;

    clampOnUnmount = true;
    rerender(renderThread('thinking'));
    syncRects();

    expect(scrollCalls).toEqual([
      { top: 388, behavior: 'instant' },
      { top: 400, behavior: 'smooth' },
    ]);
    expect(scrollTop).toBe(388);
  });
});
