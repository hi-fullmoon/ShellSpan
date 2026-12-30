import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SurfaceVisibilityProvider } from '@/components/ui/surface-visibility';
import type { AiConversationNode } from '@/lib/ai/conversation-node';
import { decodeDocumentMessage } from '@/lib/ai/document-message';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { AiTerminalInsertContext, type AiTerminalInsertContextValue } from '../../assistant-message-content';
import { AiComposerEditor } from '../ai-composer-editor';
import { AiConversation, resolveQuoteTargetNode, type AiConversationHandle } from '../ai-conversation';
import { AiQuoteNavigationContext } from '../ai-quote-preview-popover';
import {
  AiSelectionMenu,
  appendInlineQuoteToDraft,
  appendQuotedSelectionToDraft,
  collectSelectedTextRects,
  computeContextMenuPosition,
  computeSelectionToolbarPosition,
  formatInlineQuoteLabel,
  formatSelectionAsMarkdownQuote,
  mergeClientRectsByLine,
  sanitizeSelectionTerminalCommand,
} from '../ai-selection-menu';
import { AiUserMessageText } from '../ai-user-message-text';

const writeClipboardTextMock = vi.fn<(text: string) => Promise<void>>();

vi.mock('@/lib/clipboard', () => ({
  writeClipboardText: (text: string) => writeClipboardTextMock(text),
}));

vi.mock('@/lib/platform', () => ({
  getPlatform: () => 'macos',
}));

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function selectNodeRange(
  startNode: Node,
  startOffset: number,
  endNode: Node,
  endOffset: number,
  rect = makeRect(120, 140, 140, 20),
): Range {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  Object.defineProperty(range, 'getBoundingClientRect', {
    configurable: true,
    value: () => rect,
  });
  Object.defineProperty(range, 'getClientRects', {
    configurable: true,
    value: () => [rect],
  });
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  return range;
}

function TestConversationHarness({
  onQuoteSelection,
  terminalInsert,
  visible = true,
}: {
  readonly onQuoteSelection?: (selectedText: string, sourceId?: string) => void;
  readonly terminalInsert?: AiTerminalInsertContextValue;
  readonly visible?: boolean;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  return (
    <SurfaceVisibilityProvider visible={visible}>
      <AiTerminalInsertContext.Provider value={terminalInsert}>
        <div ref={stageRef} data-slot="ai-conversation-stage">
          <AiSelectionMenu containerRef={stageRef} onQuoteSelection={onQuoteSelection} />
          <div data-slot="message-scroller-viewport">
            <div data-slot="message-scroller-content">
              <div data-message-id="assistant:msg-1">
                <p data-testid="prose">Worker connections limit is too low for peak traffic.</p>
              </div>
              <div className="ai-code-block">
                <div className="ai-markdown-code-toolbar">
                  <span>bash</span>
                  <button type="button">Copy</button>
                </div>
                <pre>
                  <code data-testid="single-command">systemctl reload nginx</code>
                </pre>
              </div>
              <pre>
                <code data-testid="multi-command">{'nginx -t\nsystemctl reload nginx'}</code>
              </pre>
              <a data-slot="context-menu-trigger" data-testid="link-trigger" href="https://example.com">
                https://example.com
              </a>
            </div>
          </div>
          <textarea data-testid="composer-outside" defaultValue="draft text" />
        </div>
      </AiTerminalInsertContext.Provider>
    </SurfaceVisibilityProvider>
  );
}

describe('ai-selection-menu helpers', () => {
  it('builds AGY-style inline quote labels and preserves full excerpt in document envelope', () => {
    const longSelection = '如果你确认，我可以立刻把这 5 项全部修掉并补齐对应回归测试（特别是 Dialog 内 Portal 挂载与坐标系）。';
    const label = formatInlineQuoteLabel(longSelection);
    expect(label).toBe('如果你确认，我可以立刻把这 5...');
    expect(formatInlineQuoteLabel('Keep worker_connections above 4096 for bursty traffic.')).toBe(
      'Keep worker_connections abov...',
    );
    expect(formatInlineQuoteLabel('清理根目录遗留：work/ 的')).toBe('清理根目录遗留：work/ 的');

    const first = appendInlineQuoteToDraft('', longSelection, 'assistant:msg-42');
    const decoded = decodeDocumentMessage(first.rawDraft);
    expect(decoded.text).toBe(`${label} `);
    expect(decoded.documents).toHaveLength(1);
    expect(decoded.documents[0].quoteLabel).toBe(label);
    expect(decoded.documents[0].quoteSourceId).toBe('assistant:msg-42');
    expect(decoded.documents[0].text).toBe(longSelection);

    // Distinct full text with the same truncated prefix gets a unique label
    const variant = `${longSelection} 补充说明`;
    const second = appendInlineQuoteToDraft(first.rawDraft, variant);
    const decodedSecond = decodeDocumentMessage(second.rawDraft);
    expect(decodedSecond.documents).toHaveLength(2);
    expect(decodedSecond.documents[1].quoteLabel).toBe(`${label} (2)`);
    expect(decodedSecond.documents[1].text).toBe(variant);

    // Backticks are stripped from the inline preview label so truncated quotes never
    // leave unclosed Markdown code spans, while the attachment keeps raw backticks.
    const withBackticks = '当初选 `~/.cache/shellspan-helper/` 是按 Linux XDG 规范考虑的';
    const backtickDraft = appendInlineQuoteToDraft('', withBackticks);
    const decodedBacktick = decodeDocumentMessage(backtickDraft.rawDraft);
    expect(decodedBacktick.documents[0].quoteLabel).not.toContain('`');
    expect(decodedBacktick.documents[0].text).toBe(withBackticks);
  });

  it('clamps context menu within dialog bounds when rendered inside an overflow-hidden dialog', () => {
    const dialogBounds = makeRect(100, 80, 600, 420);
    const pos = computeContextMenuPosition({
      x: 680,
      y: 490,
      menuWidth: 180,
      menuHeight: 110,
      windowWidth: 1280,
      windowHeight: 800,
      boundsRect: dialogBounds,
    });
    expect(pos).toEqual({ left: 512, top: 382 });
  });

  it('merges same-line inline fragments (text + code + punctuation) into one stable line rect', () => {
    const merged = mergeClientRectsByLine([
      makeRect(100, 200, 180, 20), // leading prose
      makeRect(284, 198, 220, 24), // inline code
      makeRect(508, 200, 14, 20),  // trailing period
      makeRect(100, 228, 120, 20), // second visual line
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual({
      left: 100,
      right: 522,
      top: 198,
      bottom: 222,
      width: 422,
      height: 24,
    });
    expect(merged[1]).toEqual({
      left: 100,
      right: 220,
      top: 228,
      bottom: 248,
      width: 120,
      height: 20,
    });

    // Zero-width ghost rects (e.g. WebKit trailing line-start caret boxes) must be dropped
    expect(mergeClientRectsByLine([
      makeRect(100, 200, 240, 22),
      makeRect(100, 250, 0, 22),
    ])).toHaveLength(1);
  });

  it('ignores trailing action-bar nodes and offset-0 sibling boundaries when collecting text rects', () => {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = '<p>pong — still here.</p><div class="ai-message-actions"><button type="button">Copy</button><span>16:09</span></div>';
    document.body.appendChild(wrapper);
    try {
      const pText = wrapper.querySelector('p')!.firstChild as Text;
      const actions = wrapper.querySelector('.ai-message-actions')!;
      const range = document.createRange();
      range.setStart(pText, 0);
      range.setEnd(actions, 0);

      const originalCreateRange = document.createRange.bind(document);
      const createRangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
        const sub = originalCreateRange();
        Object.defineProperty(sub, 'getClientRects', {
          configurable: true,
          value: () => {
            if (sub.startContainer === pText) {
              return [makeRect(120, 200, 220, 22)];
            }
            // Would be below the action bar if not filtered out
            return [makeRect(120, 260, 120, 22)];
          },
        });
        return sub;
      });
      try {
        const rects = collectSelectedTextRects(range);
        expect(rects).toHaveLength(1);
        expect(rects[0].top).toBe(200);
        expect(rects[0].bottom).toBe(222);
      } finally {
        createRangeSpy.mockRestore();
      }
    } finally {
      wrapper.remove();
    }
  });

  it('formats single-line, multi-line, and bounded markdown quotes', () => {
    expect(formatSelectionAsMarkdownQuote('hello\n\nworld')).toBe('> hello\n>\n> world');
    expect(formatSelectionAsMarkdownQuote('abcdef', 4)).toBe('> abcd…');
    expect(appendQuotedSelectionToDraft('', 'line 1')).toBe('> line 1\n\n');
    expect(appendQuotedSelectionToDraft('Existing note', 'line 1')).toBe('Existing note\n\n> line 1\n\n');
  });

  it('sanitizes single-line terminal commands and rejects multi-line or oversized selections', () => {
    expect(sanitizeSelectionTerminalCommand('  $ nginx -t  ')).toBe('nginx -t');
    expect(sanitizeSelectionTerminalCommand('nginx -t\nsystemctl reload nginx')).toBeNull();
    expect(sanitizeSelectionTerminalCommand('a'.repeat(513))).toBeNull();
  });

  it('positions toolbar below by default, flips above near bottom, and clamps within narrow viewport', () => {
    const viewport = makeRect(20, 40, 340, 400);
    const below = computeSelectionToolbarPosition({
      anchorRect: makeRect(100, 120, 80, 20),
      firstRect: makeRect(100, 120, 80, 20),
      viewportRect: viewport,
      toolbarWidth: 160,
      toolbarHeight: 32,
      windowWidth: 1200,
      windowHeight: 800,
    });
    expect(below).toEqual({ left: 60, top: 146, placement: 'below' });

    const flipped = computeSelectionToolbarPosition({
      anchorRect: makeRect(310, 415, 40, 20),
      firstRect: makeRect(310, 415, 40, 20),
      viewportRect: viewport,
      toolbarWidth: 180,
      toolbarHeight: 32,
      windowWidth: 1200,
      windowHeight: 800,
    });
    expect(flipped.placement).toBe('above');
    expect(flipped.top).toBe(377);
    expect(flipped.left).toBe(172); // clamped inside viewport.right (360) - 8 - 180

    // Anchors horizontally near the release cursor (clamped to the selected line)
    const wideViewport = makeRect(20, 40, 800, 500);
    const nearCursor = computeSelectionToolbarPosition({
      anchorRect: makeRect(60, 180, 500, 22),
      firstRect: makeRect(60, 150, 500, 22),
      viewportRect: wideViewport,
      toolbarWidth: 160,
      toolbarHeight: 32,
      windowWidth: 1200,
      windowHeight: 800,
      preferredAnchorX: 520,
    });
    expect(nearCursor).toEqual({ left: 440, top: 208, placement: 'below' });

    // Upward multi-line selection prefers placing above the first line near pointer
    const upward = computeSelectionToolbarPosition({
      anchorRect: makeRect(60, 220, 500, 22),
      firstRect: makeRect(60, 150, 500, 22),
      viewportRect: wideViewport,
      toolbarWidth: 160,
      toolbarHeight: 32,
      windowWidth: 1200,
      windowHeight: 800,
      preferredAnchorX: 160,
      preferAbove: true,
    });
    expect(upward).toEqual({ left: 80, top: 112, placement: 'above' });
  });
});

describe('AiSelectionMenu', () => {
  const rafQueue: FrameRequestCallback[] = [];

  beforeEach(async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    writeClipboardTextMock.mockReset();
    writeClipboardTextMock.mockResolvedValue(undefined);
    rafQueue.length = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      rafQueue.push(callback);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    cleanup();
    vi.restoreAllMocks();
  });

  function flushAnimationFrames(): void {
    while (rafQueue.length > 0) {
      const cb = rafQueue.shift();
      cb?.(performance.now());
    }
  }

  it('shows copy and quote toolbar for prose selection, copies text, and quotes into composer', async () => {
    const onQuote = vi.fn();
    render(<TestConversationHarness onQuoteSelection={onQuote} />);

    const prose = screen.getByTestId('prose');
    const textNode = prose.firstChild as Text;

    fireEvent.pointerDown(prose, { button: 0 });
    selectNodeRange(textNode, 0, textNode, 18);
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });

    const toolbar = screen.getByRole('toolbar', { name: 'Selection actions' });
    expect(toolbar).toBeTruthy();
    expect(within(toolbar).getByRole('button', { name: 'Copy' })).toBeTruthy();
    expect(within(toolbar).getByRole('button', { name: /Quote/ })).toBeTruthy();
    expect(within(toolbar).queryByRole('button', { name: 'Insert to terminal' })).toBeNull();

    await act(async () => {
      fireEvent.click(within(toolbar).getByRole('button', { name: 'Copy' }));
      await Promise.resolve();
    });
    expect(writeClipboardTextMock).toHaveBeenCalledWith('Worker connections');
    expect(within(toolbar).getByRole('button', { name: 'Copied' })).toBeTruthy();

    fireEvent.click(within(toolbar).getByRole('button', { name: /Quote/ }));
    expect(onQuote).toHaveBeenCalledWith('Worker connections', 'assistant:msg-1');
    expect(screen.queryByRole('toolbar', { name: 'Selection actions' })).toBeNull();
  });

  it('shows Insert to terminal only for single-line code/command when terminal context exists', () => {
    const insert = vi.fn(() => true);
    render(
      <TestConversationHarness
        onQuoteSelection={vi.fn()}
        terminalInsert={{ targetName: 'prod-web-01', insert }}
      />,
    );

    const code = screen.getByTestId('single-command');
    const codeText = code.firstChild as Text;
    fireEvent.pointerDown(code, { button: 0 });
    selectNodeRange(codeText, 0, codeText, codeText.data.length);
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });

    const insertButton = screen.getByRole('button', { name: 'Insert to terminal' });
    fireEvent.click(insertButton);
    expect(insert).toHaveBeenCalledWith('systemctl reload nginx');
    expect(screen.queryByRole('toolbar', { name: 'Selection actions' })).toBeNull();

    // Plain English prose must never trigger Insert to terminal even when terminal is connected
    const prose = screen.getByTestId('prose');
    const proseText = prose.firstChild as Text;
    fireEvent.pointerDown(prose, { button: 0 });
    selectNodeRange(proseText, 0, proseText, proseText.data.length);
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });
    expect(screen.getByRole('toolbar', { name: 'Selection actions' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Insert to terminal' })).toBeNull();

    // Multi-line selection must not offer terminal insert
    const multi = screen.getByTestId('multi-command');
    const multiText = multi.firstChild as Text;
    fireEvent.pointerDown(multi, { button: 0 });
    selectNodeRange(multiText, 0, multiText, multiText.data.length);
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });

    expect(screen.getByRole('toolbar', { name: 'Selection actions' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Insert to terminal' })).toBeNull();
  });

  it('strips ignored toolbar button labels when selection spans across code header', () => {
    const onQuote = vi.fn();
    render(<TestConversationHarness onQuoteSelection={onQuote} />);

    const codeBlock = screen.getByTestId('single-command').closest('.ai-code-block') as HTMLElement;
    const codeText = screen.getByTestId('single-command').firstChild as Text;
    fireEvent.pointerDown(codeBlock, { button: 0 });
    selectNodeRange(codeBlock, 0, codeText, codeText.data.length);
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });

    fireEvent.click(screen.getByRole('button', { name: /Quote/ }));
    expect(onQuote).toHaveBeenCalledWith('systemctl reload nginx', undefined);
  });

  it('supports Cmd+L shortcut to quote, Escape to dismiss, and scroll dismissal', () => {
    const onQuote = vi.fn();
    render(<TestConversationHarness onQuoteSelection={onQuote} />);

    const prose = screen.getByTestId('prose');
    const textNode = prose.firstChild as Text;
    fireEvent.pointerDown(prose, { button: 0 });
    selectNodeRange(textNode, 0, textNode, 18);
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });

    expect(screen.getByRole('toolbar', { name: 'Selection actions' })).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('toolbar', { name: 'Selection actions' })).toBeNull();

    // Re-show and dismiss on scroll
    fireEvent.pointerDown(prose, { button: 0 });
    selectNodeRange(textNode, 0, textNode, 18);
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });
    expect(screen.getByRole('toolbar', { name: 'Selection actions' })).toBeTruthy();

    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
    fireEvent.scroll(viewport);
    expect(screen.queryByRole('toolbar', { name: 'Selection actions' })).toBeNull();

    // Cmd+L triggers quote from active selection
    fireEvent.keyDown(document, { key: 'l', metaKey: true });
    expect(onQuote).toHaveBeenCalledWith('Worker connections', 'assistant:msg-1');
  });

  it('opens custom context menu for active selection and yields to existing link context menu triggers', () => {
    const onQuote = vi.fn();
    const insert = vi.fn(() => true);
    render(
      <TestConversationHarness
        onQuoteSelection={onQuote}
        terminalInsert={{ targetName: 'prod-web-01', insert }}
      />,
    );

    const code = screen.getByTestId('single-command');
    const codeText = code.firstChild as Text;
    selectNodeRange(codeText, 0, codeText, codeText.data.length);

    fireEvent.contextMenu(code, { clientX: 180, clientY: 220 });
    expect(screen.getByRole('menu', { name: 'Selection actions' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Copy/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Quote in composer/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Insert to prod-web-01' })).toBeTruthy();

    fireEvent.click(screen.getByRole('menuitem', { name: 'Insert to prod-web-01' }));
    expect(insert).toHaveBeenCalledWith('systemctl reload nginx');
    expect(screen.queryByRole('menu', { name: 'Selection actions' })).toBeNull();

    // Does not hijack existing link/file context menu trigger
    const link = screen.getByTestId('link-trigger');
    selectNodeRange(codeText, 0, codeText, codeText.data.length);
    fireEvent.contextMenu(link, { clientX: 200, clientY: 240 });
    expect(screen.queryByRole('menu', { name: 'Selection actions' })).toBeNull();
  });

  it('hides Quote in read-only mode and dismisses when surface becomes hidden', () => {
    const { rerender } = render(<TestConversationHarness visible />);

    const prose = screen.getByTestId('prose');
    const textNode = prose.firstChild as Text;
    fireEvent.pointerDown(prose, { button: 0 });
    selectNodeRange(textNode, 0, textNode, 18);
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });

    const toolbar = screen.getByRole('toolbar', { name: 'Selection actions' });
    expect(within(toolbar).getByRole('button', { name: 'Copy' })).toBeTruthy();
    expect(within(toolbar).queryByRole('button', { name: /Quote/ })).toBeNull();

    rerender(<TestConversationHarness visible={false} />);
    expect(screen.queryByRole('toolbar', { name: 'Selection actions' })).toBeNull();
  });

  it('mounts portals inside an enclosing dialog, stops Escape propagation, and dismisses on window blur', () => {
    const dialogKeyDown = vi.fn();
    function DialogHarness() {
      const stageRef = useRef<HTMLDivElement>(null);
      return (
        <div
          role="dialog"
          data-testid="host-dialog"
          onKeyDown={dialogKeyDown}
        >
          <div ref={stageRef} data-slot="ai-conversation-stage">
            <AiSelectionMenu containerRef={stageRef} onQuoteSelection={vi.fn()} />
            <div data-slot="message-scroller-viewport" data-testid="viewport">
              <span data-testid="margin-edge"> </span>
              <div data-slot="message-scroller-content">
                <p data-testid="dialog-prose">Dialog quoted content</p>
              </div>
            </div>
          </div>
        </div>
      );
    }

    render(<DialogHarness />);
    const dialog = screen.getByTestId('host-dialog');
    const marginEdge = screen.getByTestId('margin-edge');
    const prose = screen.getByTestId('dialog-prose');
    const proseText = prose.firstChild as Text;

    // Selection starting in viewport margin and intersecting content root still activates
    fireEvent.pointerDown(prose, { button: 0 });
    selectNodeRange(marginEdge, 0, proseText, proseText.data.length);
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });

    const toolbar = screen.getByRole('toolbar', { name: 'Selection actions' });
    expect(dialog.contains(toolbar)).toBe(true);
    expect(toolbar.className).toContain('absolute');

    // Escape closes toolbar without bubbling to dialog listener
    fireEvent.keyDown(prose, { key: 'Escape' });
    expect(screen.queryByRole('toolbar', { name: 'Selection actions' })).toBeNull();
    expect(dialogKeyDown).not.toHaveBeenCalled();

    // Window blur dismisses active toolbar
    fireEvent.pointerDown(prose, { button: 0 });
    selectNodeRange(proseText, 0, proseText, proseText.data.length);
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });
    expect(screen.getByRole('toolbar', { name: 'Selection actions' })).toBeTruthy();

    fireEvent.blur(window);
    expect(screen.queryByRole('toolbar', { name: 'Selection actions' })).toBeNull();
  });

  it('renders inline quote token in AiComposerEditor (with markdown enabled) and AiUserMessageText', () => {
    const rawWithBackticks = '当初选 `~/.cache/shellspan-helper/` 是按 Linux XDG 规范考虑的';
    const label = formatInlineQuoteLabel(rawWithBackticks);
    const { container } = render(
      <>
        <AiComposerEditor
          value={`${label} /review 先修前两项`}
          markdown
          placeholder="Ask"
          commandNames={['review']}
          quoteLabels={[label]}
          onChange={vi.fn()}
          onSelectionChange={vi.fn()}
        />
        <AiUserMessageText text={`${label} 先修前两项`} quoteLabels={[label]} />
      </>,
    );

    const editorToken = container.querySelector('[data-composer-quote-reference]');
    expect(editorToken?.textContent).toBe(label);
    expect(editorToken?.classList.contains('ai-composer-quote-reference')).toBe(true);
    expect(container.querySelector('[data-composer-command="review"]')).toBeTruthy();

    const bubbleToken = container.querySelector('[data-user-quote-reference]');
    expect(bubbleToken?.textContent).toBe(label);
    expect(bubbleToken?.classList.contains('ai-composer-quote-reference')).toBe(true);
  });

  it('shows full quoted excerpt in a hover popover for both composer and user message quote tokens', () => {
    vi.useFakeTimers();
    try {
      const fullText = '整个 Popover 浮层（离顶栏底边更贴近 1px，当前 sideOffset={6}）';
      const label = formatInlineQuoteLabel(fullText);
      const { container } = render(
        <>
          <AiComposerEditor
            value={`${label} 看下细节`}
            markdown
            placeholder="Ask"
            commandNames={[]}
            quoteReferences={[{ label, text: fullText }]}
            onChange={vi.fn()}
            onSelectionChange={vi.fn()}
          />
          <AiUserMessageText
            text={`${label} 看下细节`}
            quoteReferences={[{ label, text: fullText }]}
          />
        </>,
      );

      // 1) Hover over composer inline quote token
      const editorToken = container.querySelector('[data-composer-quote-reference]') as HTMLElement;
      fireEvent.pointerOver(editorToken, { pointerType: 'mouse' });
      act(() => {
        vi.advanceTimersByTime(150);
      });

      const editorPopover = document.querySelector('[data-slot="ai-quote-preview-popover"]');
      expect(editorPopover?.textContent).toBe(fullText);
      expect(editorToken.dataset.quotePreviewOpen).toBe('true');

      // Moving pointer into popover keeps it open; leaving closes it after grace delay
      fireEvent.pointerOut(editorToken, { pointerType: 'mouse', relatedTarget: editorPopover });
      fireEvent.pointerEnter(editorPopover as HTMLElement);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(document.querySelector('[data-slot="ai-quote-preview-popover"]')).toBeTruthy();

      fireEvent.pointerLeave(editorPopover as HTMLElement);
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(document.querySelector('[data-slot="ai-quote-preview-popover"]')).toBeNull();
      expect(editorToken.dataset.quotePreviewOpen).toBeUndefined();

      // 2) Hover over sent user message quote token
      const bubbleToken = container.querySelector('[data-user-quote-reference]') as HTMLElement;
      fireEvent.pointerOver(bubbleToken, { pointerType: 'mouse' });
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(document.querySelector('[data-slot="ai-quote-preview-popover"]')?.textContent).toBe(fullText);
    } finally {
      vi.useRealTimers();
    }
  });

  it('navigates to quoted source when clicking quote tokens in composer or sent bubble and highlights target block', () => {
    const onNavigate = vi.fn();
    const fullText = 'Keep worker_connections above 4096 for bursty traffic.';
    const label = formatInlineQuoteLabel(fullText);
    const { container } = render(
      <AiQuoteNavigationContext.Provider value={onNavigate}>
        <AiComposerEditor
          value={`${label} 确认下`}
          markdown
          placeholder="Ask"
          commandNames={[]}
          quoteReferences={[{ label, text: fullText, sourceId: 'assistant:turn-1' }]}
          onNavigateQuote={onNavigate}
          onChange={vi.fn()}
          onSelectionChange={vi.fn()}
        />
        <AiUserMessageText
          text={`${label} 确认下`}
          quoteReferences={[{ label, text: fullText, sourceId: 'assistant:turn-1' }]}
        />
      </AiQuoteNavigationContext.Provider>,
    );

    const editorToken = container.querySelector('[data-composer-quote-reference]') as HTMLElement;
    fireEvent.click(editorToken);
    expect(onNavigate).toHaveBeenNthCalledWith(1, { sourceId: 'assistant:turn-1', text: fullText });

    const bubbleToken = container.querySelector('[data-user-quote-reference]') as HTMLElement;
    fireEvent.click(bubbleToken);
    expect(onNavigate).toHaveBeenNthCalledWith(2, { sourceId: 'assistant:turn-1', text: fullText });

    // resolveQuoteTargetNode supports exact sourceId and text fallback (skipping quoting user message)
    const quotedDraft = appendInlineQuoteToDraft('', fullText);
    const nodes: AiConversationNode[] = [
      {
        kind: 'assistantMessage',
        key: 'assistant:turn-1',
        sourceKind: 'agent',
        sessionId: 'sess-1',
        turnId: 'turn-1',
        stepId: 'step-1',
        firstSeq: 1,
        lastSeq: 1,
        timestamp: '2026-12-28T10:00:00.000Z',
        messageId: 'a-1',
        requestId: 'req-1',
        blocks: [{ type: 'text', text: `Intro line.\n\n${fullText}` }],
        state: 'completed',
      },
      {
        kind: 'userMessage',
        key: 'user:turn-2',
        sourceKind: 'agent',
        sessionId: 'sess-1',
        turnId: 'turn-2',
        stepId: null,
        firstSeq: 2,
        lastSeq: 2,
        timestamp: '2026-12-28T10:00:10.000Z',
        messageId: 'u-2',
        content: quotedDraft.rawDraft,
        delivery: 'committed',
      },
    ];
    expect(resolveQuoteTargetNode(nodes, { sourceId: 'assistant:turn-1', text: fullText })).toEqual({
      nodeKey: 'assistant:turn-1',
      itemId: 'assistant:turn-1',
    });
    expect(resolveQuoteTargetNode(nodes, { text: fullText })).toEqual({
      nodeKey: 'assistant:turn-1',
      itemId: 'assistant:turn-1',
    });

    // End-to-end highlight on AiConversation
    vi.useFakeTimers();
    try {
      const convRef: { current: AiConversationHandle | null } = { current: null };
      const { container: convContainer } = render(
        <AiConversation
          nodes={nodes}
          status="idle"
          throughSeq={2}
          conversationRef={convRef}
        />,
      );
      let jumped = false;
      act(() => {
        jumped = convRef.current?.scrollToQuote({ sourceId: 'assistant:turn-1', text: fullText }) ?? false;
      });
      expect(jumped).toBe(true);
      const highlighted = convContainer.querySelector('[data-ai-quote-highlight="true"]');
      expect(highlighted?.textContent).toContain(fullText);

      act(() => {
        vi.advanceTimersByTime(1700);
      });
      expect(convContainer.querySelector('[data-ai-quote-highlight="true"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps toolbar mounted without flickering across repeated double-clicks on text', () => {
    render(<TestConversationHarness onQuoteSelection={vi.fn()} />);

    const prose = screen.getByTestId('prose');
    const textNode = prose.firstChild as Text;

    fireEvent.pointerDown(prose, { button: 0, clientX: 130, clientY: 150 });
    selectNodeRange(textNode, 0, textNode, 18, makeRect(120, 140, 140, 20));
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });

    const initialToolbar = screen.getByRole('toolbar', { name: 'Selection actions' });

    // Rapid second double-click: first pointerdown + brief collapse must not unmount toolbar
    fireEvent.pointerDown(prose, { button: 0, clientX: 130, clientY: 150 });
    expect(screen.getByRole('toolbar', { name: 'Selection actions' })).toBe(initialToolbar);

    window.getSelection()?.removeAllRanges();
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });
    expect(screen.getByRole('toolbar', { name: 'Selection actions' })).toBe(initialToolbar);

    // Second click re-selects the same range within the grace window: same toolbar node stays steady
    fireEvent.pointerDown(prose, { button: 0, clientX: 130, clientY: 150 });
    selectNodeRange(textNode, 0, textNode, 18, makeRect(121, 140, 140, 20));
    act(() => {
      fireEvent.pointerUp(window);
      flushAnimationFrames();
    });
    expect(screen.getByRole('toolbar', { name: 'Selection actions' })).toBe(initialToolbar);
  });
});
