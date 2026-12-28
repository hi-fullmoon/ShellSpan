import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';

import { menuPopupClassName } from '@/components/ui/dropdown-menu';
import { useSurfaceVisible } from '@/components/ui/surface-visibility';
import { useContextMenuNavigation } from '@/hooks/useContextMenuNavigation';
import { useI18n } from '@/hooks/useI18n';
import { DOCUMENT_LIMITS } from '@/lib/ai/document-import';
import {
  decodeDocumentMessage,
  encodeDocumentMessage,
  type DocumentAttachment,
} from '@/lib/ai/document-message';
import { sanitizeSingleLineTerminalCommand } from '@/lib/ai/terminal-insert';
import { writeClipboardText } from '@/lib/clipboard';
import { getPlatform } from '@/lib/platform';
import { cn } from '@/lib/utils';
import { AiTerminalInsertContext } from '../assistant-message-content';

const MAX_QUOTE_LENGTH = 1200;
const MAX_INLINE_QUOTE_VISUAL_WIDTH = 26;
const MAX_TERMINAL_SELECTION_LENGTH = 512;
const TOOLBAR_GAP_PX = 8;
const VIEWPORT_MARGIN_PX = 8;
const COPIED_RESET_MS = 650;
const DRAG_HIDE_THRESHOLD_PX = 4;
const DOUBLE_CLICK_DISMISS_GRACE_MS = 180;
const POSITION_SETTLE_TOLERANCE_PX = 2;

const SELECTION_IGNORE_SELECTOR = [
  'button',
  '[data-ai-selection-ignore]',
  '[aria-hidden="true"]',
  '.ai-message-actions',
  '.ai-markdown-code-toolbar',
  '.ai-markdown-code-actions',
  '.ai-content-copy',
  '.ai-tool-copy-button',
  '[data-slot="tooltip-content"]',
].join(', ');

const EDITABLE_ANCESTOR_SELECTOR = 'input, textarea, [contenteditable="true"], [contenteditable=""]';
const DIALOG_ANCESTOR_SELECTOR = '[role="dialog"], [role="alertdialog"]';

export interface SelectionSnapshot {
  readonly text: string;
  readonly terminalCommand: string | null;
  readonly anchorRect: RectBounds;
  readonly firstRect: RectBounds;
}

export interface RectBounds {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface PopupPosition {
  readonly left: number;
  readonly top: number;
  readonly placement: 'below' | 'above';
}

export function sanitizeSelectionTerminalCommand(raw: string): string | null {
  const trimmed = raw.replace(/\r\n?/g, '\n').trim();
  if (!trimmed || trimmed.length > MAX_TERMINAL_SELECTION_LENGTH) return null;
  const withoutPrompt = trimmed.replace(/^\$\s+/, '');
  const sanitized = sanitizeSingleLineTerminalCommand(withoutPrompt);
  if (!sanitized || sanitized.length > MAX_TERMINAL_SELECTION_LENGTH) return null;
  return sanitized;
}

function isInsideCodeElement(node: Node): boolean {
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return Boolean(element?.closest('code, pre, .ai-code-block, .ai-tool-code-block'));
}

export function extractRangeSelectionText(range: Range): string {
  const fragment = range.cloneContents();
  fragment.querySelectorAll(SELECTION_IGNORE_SELECTOR).forEach((node) => node.remove());
  return (fragment.textContent ?? '').replace(/\u00a0/g, ' ').trim();
}

export function formatSelectionAsMarkdownQuote(raw: string, maxLength = MAX_QUOTE_LENGTH): string {
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  const bounded = normalized.length > maxLength
    ? `${normalized.slice(0, maxLength).trimEnd()}…`
    : normalized;
  return bounded
    .split('\n')
    .map((line) => (line.trim().length > 0 ? `> ${line}` : '>'))
    .join('\n');
}

export function appendQuotedSelectionToDraft(existingText: string, selectedText: string): string {
  const quoted = formatSelectionAsMarkdownQuote(selectedText);
  if (!quoted) return existingText;
  const trimmedExisting = existingText.trimEnd();
  if (!trimmedExisting) return `${quoted}\n\n`;
  return `${trimmedExisting}\n\n${quoted}\n\n`;
}

function charVisualWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  return code <= 0x00ff ? 0.5 : 1;
}

export function formatInlineQuoteLabel(raw: string, maxVisualWidth = MAX_INLINE_QUOTE_VISUAL_WIDTH): string {
  // Strip backticks from the inline preview label so a truncated quote can never
  // leave an unclosed inline-code span in the Markdown composer; the full raw text
  // remains verbatim inside the quote attachment payload.
  const collapsed = raw.replace(/`/gu, '').replace(/\s+/gu, ' ').trim();
  if (!collapsed) return '';
  let width = 0;
  let result = '';
  for (const char of collapsed) {
    const nextWidth = width + charVisualWidth(char);
    if (nextWidth > maxVisualWidth) {
      return `${result.trimEnd()}...`;
    }
    result += char;
    width = nextWidth;
  }
  return result;
}

function createUniqueQuoteLabel(baseLabel: string, existingDocuments: readonly DocumentAttachment[]): string {
  const used = new Set(
    existingDocuments
      .map((document) => document.quoteLabel)
      .filter((label): label is string => Boolean(label)),
  );
  if (!used.has(baseLabel)) return baseLabel;
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${baseLabel} (${index})`;
    if (!used.has(candidate)) return candidate;
  }
  return `${baseLabel} (${Date.now().toString(36).slice(-4)})`;
}

function createQuoteAttachmentId(existingDocuments: readonly DocumentAttachment[]): string {
  const used = new Set(existingDocuments.map((document) => document.id));
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const suffix = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const id = `quote-${suffix}`;
    if (!used.has(id)) return id;
  }
  return `quote-${existingDocuments.length + 1}-${Date.now().toString(36)}`;
}

export function appendInlineQuoteToDraft(
  rawDraft: string,
  selectedText: string,
): { readonly rawDraft: string; readonly text: string } {
  const normalized = selectedText.replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    const decoded = decodeDocumentMessage(rawDraft);
    return { rawDraft, text: decoded.text };
  }

  const current = decodeDocumentMessage(rawDraft);
  const boundedText = normalized.length > DOCUMENT_LIMITS.maxCharacters
    ? `${normalized.slice(0, DOCUMENT_LIMITS.maxCharacters - 1).trimEnd()}…`
    : normalized;
  const baseLabel = formatInlineQuoteLabel(boundedText);
  if (!baseLabel) {
    return { rawDraft, text: current.text };
  }

  const existingSame = current.documents.find(
    (document) => document.quoteLabel !== undefined && document.text === boundedText,
  );
  let nextDocuments = current.documents;
  let label: string;
  if (existingSame?.quoteLabel) {
    label = existingSame.quoteLabel;
  } else {
    if (current.documents.length >= DOCUMENT_LIMITS.maxFiles) {
      const fallbackText = appendQuotedSelectionToDraft(current.text, boundedText);
      return {
        rawDraft: encodeDocumentMessage(fallbackText, current.documents, false, current.skills),
        text: fallbackText,
      };
    }
    label = createUniqueQuoteLabel(baseLabel, current.documents);
    const size = Math.max(1, new TextEncoder().encode(boundedText).byteLength);
    const attachment: DocumentAttachment = {
      id: createQuoteAttachmentId(current.documents),
      name: 'quote.txt',
      size,
      text: boundedText,
      quoteLabel: label,
    };
    nextDocuments = [...current.documents, attachment];
  }

  const prefix = current.text;
  const needsLeadingSpace = prefix.length > 0 && !/\s$/u.test(prefix);
  const nextText = `${prefix}${needsLeadingSpace ? ' ' : ''}${label} `;
  try {
    return {
      rawDraft: encodeDocumentMessage(nextText, nextDocuments, false, current.skills),
      text: nextText,
    };
  } catch {
    const fallbackText = appendQuotedSelectionToDraft(current.text, boundedText);
    return {
      rawDraft: encodeDocumentMessage(fallbackText, current.documents, false, current.skills),
      text: fallbackText,
    };
  }
}

export function computeSelectionToolbarPosition(input: {
  readonly anchorRect: RectBounds;
  readonly firstRect: RectBounds;
  readonly viewportRect: RectBounds;
  readonly toolbarWidth: number;
  readonly toolbarHeight: number;
  readonly windowWidth: number;
  readonly windowHeight: number;
}): PopupPosition {
  const {
    anchorRect,
    firstRect,
    viewportRect,
    toolbarWidth,
    toolbarHeight,
    windowWidth,
    windowHeight,
  } = input;

  const bottomLimit = Math.min(viewportRect.bottom - 6, windowHeight - VIEWPORT_MARGIN_PX);
  const topLimit = Math.max(VIEWPORT_MARGIN_PX, viewportRect.top + 6);

  let placement: 'below' | 'above' = 'below';
  let top = anchorRect.bottom + TOOLBAR_GAP_PX;
  if (top + toolbarHeight > bottomLimit) {
    const flippedTop = firstRect.top - toolbarHeight - TOOLBAR_GAP_PX;
    if (flippedTop >= topLimit || flippedTop >= VIEWPORT_MARGIN_PX) {
      placement = 'above';
      top = flippedTop;
    }
  }
  top = Math.max(
    VIEWPORT_MARGIN_PX,
    Math.min(Math.max(VIEWPORT_MARGIN_PX, windowHeight - toolbarHeight - VIEWPORT_MARGIN_PX), top),
  );

  const centerX = anchorRect.left + anchorRect.width / 2;
  const minLeft = Math.max(VIEWPORT_MARGIN_PX, viewportRect.left + VIEWPORT_MARGIN_PX);
  const maxLeft = Math.max(
    minLeft,
    Math.min(
      windowWidth - toolbarWidth - VIEWPORT_MARGIN_PX,
      viewportRect.right - toolbarWidth - VIEWPORT_MARGIN_PX,
    ),
  );
  const left = Math.max(minLeft, Math.min(maxLeft, centerX - toolbarWidth / 2));

  return {
    left: Math.round(left),
    top: Math.round(top),
    placement,
  };
}

export function computeContextMenuPosition(input: {
  readonly x: number;
  readonly y: number;
  readonly menuWidth: number;
  readonly menuHeight: number;
  readonly windowWidth: number;
  readonly windowHeight: number;
  readonly boundsRect?: RectBounds;
}): { readonly left: number; readonly top: number } {
  const minLeft = input.boundsRect
    ? Math.max(VIEWPORT_MARGIN_PX, input.boundsRect.left + VIEWPORT_MARGIN_PX)
    : VIEWPORT_MARGIN_PX;
  const minTop = input.boundsRect
    ? Math.max(VIEWPORT_MARGIN_PX, input.boundsRect.top + VIEWPORT_MARGIN_PX)
    : VIEWPORT_MARGIN_PX;
  const rightLimit = input.boundsRect
    ? Math.min(input.windowWidth - VIEWPORT_MARGIN_PX, input.boundsRect.right - VIEWPORT_MARGIN_PX)
    : input.windowWidth - VIEWPORT_MARGIN_PX;
  const bottomLimit = input.boundsRect
    ? Math.min(input.windowHeight - VIEWPORT_MARGIN_PX, input.boundsRect.bottom - VIEWPORT_MARGIN_PX)
    : input.windowHeight - VIEWPORT_MARGIN_PX;
  const maxLeft = Math.max(minLeft, rightLimit - input.menuWidth);
  const maxTop = Math.max(minTop, bottomLimit - input.menuHeight);
  return {
    left: Math.round(Math.max(minLeft, Math.min(maxLeft, input.x))),
    top: Math.round(Math.max(minTop, Math.min(maxTop, input.y))),
  };
}

function toPortalCoordinates(
  viewportPos: { readonly left: number; readonly top: number },
  dialogContainer: HTMLElement | null,
): { readonly left: number; readonly top: number } {
  if (!dialogContainer) return viewportPos;
  const rect = dialogContainer.getBoundingClientRect();
  return {
    left: Math.round(viewportPos.left - rect.left - dialogContainer.clientLeft),
    top: Math.round(viewportPos.top - rect.top - dialogContainer.clientTop),
  };
}

function isEditableElement(node: Node | null): boolean {
  if (!node) return false;
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return Boolean(element?.closest(EDITABLE_ANCESTOR_SELECTOR));
}

function hasValidRect(rect: RectBounds): boolean {
  return rect.width > 0 || rect.height > 0;
}

/** Merge inline fragments (text + inline code + trailing punctuation) on the same visual line. */
export function mergeClientRectsByLine(rects: readonly RectBounds[]): readonly RectBounds[] {
  const valid = rects.filter(hasValidRect);
  if (valid.length <= 1) return valid;

  const lines: { left: number; right: number; top: number; bottom: number }[] = [];
  for (const rect of valid) {
    const existing = lines.find((line) => {
      const overlap = Math.min(line.bottom, rect.bottom) - Math.max(line.top, rect.top);
      const minHeight = Math.min(line.bottom - line.top, rect.height);
      return (minHeight > 0 && overlap >= minHeight * 0.5) || Math.abs(line.top - rect.top) <= 6;
    });
    if (existing) {
      existing.left = Math.min(existing.left, rect.left);
      existing.right = Math.max(existing.right, rect.right);
      existing.top = Math.min(existing.top, rect.top);
      existing.bottom = Math.max(existing.bottom, rect.bottom);
    } else {
      lines.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
    }
  }

  return lines.map((line) => ({
    left: line.left,
    right: line.right,
    top: line.top,
    bottom: line.bottom,
    width: line.right - line.left,
    height: line.bottom - line.top,
  }));
}

export interface AiSelectionMenuProps {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly onQuoteSelection?: (selectedText: string) => void;
}

interface ContextMenuState {
  readonly x: number;
  readonly y: number;
  readonly snapshot: SelectionSnapshot;
}

export function AiSelectionMenu({
  containerRef,
  onQuoteSelection,
}: AiSelectionMenuProps): React.ReactNode {
  const { t } = useI18n();
  const surfaceVisible = useSurfaceVisible();
  const terminalInsert = useContext(AiTerminalInsertContext);

  const toolbarRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const pointerDraggingRef = useRef(false);
  const pointerDownPointRef = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const pointerMovedRef = useRef(false);
  const copiedTimerRef = useRef<number | null>(null);
  const dismissGraceTimerRef = useRef<number | null>(null);

  const [toolbarSnapshot, setToolbarSnapshot] = useState<SelectionSnapshot | null>(null);
  const [toolbarPos, setToolbarPos] = useState<PopupPosition | null>(null);
  const [copiedFeedback, setCopiedFeedback] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [contextMenuPos, setContextMenuPos] = useState<{ readonly left: number; readonly top: number } | null>(null);

  const toolbarSnapshotRef = useRef<SelectionSnapshot | null>(toolbarSnapshot);
  toolbarSnapshotRef.current = toolbarSnapshot;
  const contextMenuStateRef = useRef<ContextMenuState | null>(contextMenu);
  contextMenuStateRef.current = contextMenu;

  const canQuote = Boolean(onQuoteSelection);
  const mac = getPlatform() === 'macos';
  const copyShortcutLabel = mac ? '⌘C' : 'Ctrl+C';
  const quoteShortcutLabel = mac ? '⌘L' : 'Ctrl+L';

  const getDialogContainer = useCallback((): HTMLElement | null => (
    containerRef.current?.closest<HTMLElement>(DIALOG_ANCESTOR_SELECTOR) ?? null
  ), [containerRef]);

  const clearCopiedTimer = useCallback(() => {
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
  }, []);

  const clearDismissGraceTimer = useCallback(() => {
    if (dismissGraceTimerRef.current !== null) {
      window.clearTimeout(dismissGraceTimerRef.current);
      dismissGraceTimerRef.current = null;
    }
  }, []);

  const dismissToolbar = useCallback(() => {
    clearCopiedTimer();
    clearDismissGraceTimer();
    setCopiedFeedback(false);
    setToolbarSnapshot(null);
    setToolbarPos(null);
  }, [clearCopiedTimer, clearDismissGraceTimer]);

  const scheduleToolbarDismiss = useCallback(() => {
    clearDismissGraceTimer();
    dismissGraceTimerRef.current = window.setTimeout(() => {
      dismissGraceTimerRef.current = null;
      if (pointerDraggingRef.current) return;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) {
        dismissToolbar();
      }
    }, DOUBLE_CLICK_DISMISS_GRACE_MS);
  }, [clearDismissGraceTimer, dismissToolbar]);

  const dismissContextMenu = useCallback(() => {
    setContextMenu(null);
    setContextMenuPos(null);
  }, []);

  const dismissAll = useCallback(() => {
    dismissToolbar();
    dismissContextMenu();
  }, [dismissContextMenu, dismissToolbar]);

  const getContentRoot = useCallback((): HTMLElement | null => {
    const container = containerRef.current;
    if (!container) return null;
    return container.querySelector<HTMLElement>('[data-slot="message-scroller-content"]') ?? container;
  }, [containerRef]);

  const getViewportRoot = useCallback((): HTMLElement | null => {
    const container = containerRef.current;
    if (!container) return null;
    return container.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]') ?? container;
  }, [containerRef]);

  const readSelectionSnapshot = useCallback((): SelectionSnapshot | null => {
    if (typeof window === 'undefined' || !surfaceVisible) return null;
    const container = containerRef.current;
    const contentRoot = getContentRoot();
    if (!container || !contentRoot) return null;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

    const range = selection.getRangeAt(0);
    if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return null;
    if (!contentRoot.contains(range.commonAncestorContainer) && !range.intersectsNode(contentRoot)) return null;
    if (isEditableElement(range.startContainer) || isEditableElement(range.endContainer)) return null;

    const text = extractRangeSelectionText(range);
    if (!text) return null;

    const clientRects = typeof range.getClientRects === 'function'
      ? mergeClientRectsByLine(Array.from(range.getClientRects()))
      : [];
    const fallbackRect = range.getBoundingClientRect();
    const anchorRect = clientRects.length > 0 ? clientRects[clientRects.length - 1] : fallbackRect;
    const firstRect = clientRects.length > 0 ? clientRects[0] : fallbackRect;
    if (!hasValidRect(anchorRect)) return null;

    const candidateCommand = terminalInsert ? sanitizeSelectionTerminalCommand(text) : null;
    const terminalCommand = candidateCommand
      && isInsideCodeElement(range.startContainer)
      && isInsideCodeElement(range.endContainer)
      ? candidateCommand
      : null;

    return { text, terminalCommand, anchorRect, firstRect };
  }, [containerRef, getContentRoot, surfaceVisible, terminalInsert]);

  const syncToolbarFromSelection = useCallback((allowGraceDismiss = false) => {
    if (pointerDraggingRef.current) return;
    const snapshot = readSelectionSnapshot();
    if (!snapshot) {
      if (allowGraceDismiss && toolbarSnapshotRef.current) {
        scheduleToolbarDismiss();
      } else {
        dismissToolbar();
      }
      return;
    }
    clearDismissGraceTimer();
    clearCopiedTimer();
    setCopiedFeedback(false);
    setToolbarSnapshot((previous) => {
      if (
        previous
        && previous.text === snapshot.text
        && previous.terminalCommand === snapshot.terminalCommand
        && Math.abs(previous.anchorRect.left - snapshot.anchorRect.left) <= POSITION_SETTLE_TOLERANCE_PX
        && Math.abs(previous.anchorRect.right - snapshot.anchorRect.right) <= POSITION_SETTLE_TOLERANCE_PX
        && Math.abs(previous.anchorRect.top - snapshot.anchorRect.top) <= POSITION_SETTLE_TOLERANCE_PX
        && Math.abs(previous.anchorRect.bottom - snapshot.anchorRect.bottom) <= POSITION_SETTLE_TOLERANCE_PX
      ) {
        return previous;
      }
      return snapshot;
    });
  }, [clearCopiedTimer, clearDismissGraceTimer, dismissToolbar, readSelectionSnapshot, scheduleToolbarDismiss]);

  const handleCopy = useCallback((snapshot: SelectionSnapshot, fromToolbar: boolean) => {
    void writeClipboardText(snapshot.text).then(
      () => {
        dismissContextMenu();
        if (fromToolbar) {
          setCopiedFeedback(true);
          clearCopiedTimer();
          copiedTimerRef.current = window.setTimeout(() => {
            copiedTimerRef.current = null;
            setCopiedFeedback(false);
            setToolbarSnapshot(null);
            setToolbarPos(null);
          }, COPIED_RESET_MS);
        }
      },
      () => {
        toast.error(t('ai.selection.copyFailed'));
        dismissAll();
      },
    );
  }, [clearCopiedTimer, dismissAll, dismissContextMenu, t]);

  const handleQuote = useCallback((snapshot: SelectionSnapshot) => {
    if (!onQuoteSelection) return;
    window.getSelection()?.removeAllRanges();
    // Move focus to the composer before unmounting any open context menu so
    // useContextMenuNavigation's cleanup never restores focus back to the transcript.
    onQuoteSelection(snapshot.text);
    dismissAll();
  }, [dismissAll, onQuoteSelection]);

  const handleInsertToTerminal = useCallback((snapshot: SelectionSnapshot) => {
    if (!terminalInsert || !snapshot.terminalCommand) return;
    // Focus transfers into the terminal synchronously inside insert(), ahead of
    // context-menu unmount cleanup.
    const inserted = terminalInsert.insert(snapshot.terminalCommand);
    if (inserted) {
      window.getSelection()?.removeAllRanges();
      dismissAll();
    }
  }, [dismissAll, terminalInsert]);

  useEffect(() => {
    if (!surfaceVisible) dismissAll();
  }, [dismissAll, surfaceVisible]);

  useEffect(() => () => {
    clearCopiedTimer();
    clearDismissGraceTimer();
  }, [clearCopiedTimer, clearDismissGraceTimer]);

  useLayoutEffect(() => {
    if (!toolbarSnapshot || !toolbarRef.current) {
      setToolbarPos(null);
      return;
    }
    const toolbarRect = toolbarRef.current.getBoundingClientRect();
    const viewportRoot = getViewportRoot();
    const viewportRect = viewportRoot?.getBoundingClientRect() ?? {
      left: 0,
      right: window.innerWidth,
      top: 0,
      bottom: window.innerHeight,
      width: window.innerWidth,
      height: window.innerHeight,
    };
    const pos = computeSelectionToolbarPosition({
      anchorRect: toolbarSnapshot.anchorRect,
      firstRect: toolbarSnapshot.firstRect,
      viewportRect,
      toolbarWidth: toolbarRect.width,
      toolbarHeight: toolbarRect.height,
      windowWidth: window.innerWidth,
      windowHeight: window.innerHeight,
    });
    const translated = toPortalCoordinates(pos, getDialogContainer());
    const nextPos: PopupPosition = { ...pos, ...translated };
    setToolbarPos((previous) => (
      previous
      && previous.placement === nextPos.placement
      && Math.abs(previous.left - nextPos.left) <= POSITION_SETTLE_TOLERANCE_PX
      && Math.abs(previous.top - nextPos.top) <= POSITION_SETTLE_TOLERANCE_PX
        ? previous
        : nextPos
    ));
  }, [copiedFeedback, getDialogContainer, getViewportRoot, toolbarSnapshot]);

  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) {
      setContextMenuPos(null);
      return;
    }
    const rect = contextMenuRef.current.getBoundingClientRect();
    const dialogContainer = getDialogContainer();
    const pos = computeContextMenuPosition({
      x: contextMenu.x,
      y: contextMenu.y,
      menuWidth: rect.width,
      menuHeight: rect.height,
      windowWidth: window.innerWidth,
      windowHeight: window.innerHeight,
      boundsRect: dialogContainer?.getBoundingClientRect(),
    });
    setContextMenuPos(toPortalCoordinates(pos, dialogContainer));
  }, [contextMenu, getDialogContainer]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !surfaceVisible) return;

    let frameId: number | null = null;
    const scheduleSync = (allowGraceDismiss = false): void => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        syncToolbarFromSelection(allowGraceDismiss);
      });
    };

    const handlePointerDown = (event: PointerEvent): void => {
      if (event.button !== 0) return;
      if (toolbarRef.current?.contains(event.target as Node)) return;
      if (contextMenuRef.current?.contains(event.target as Node)) return;
      pointerDraggingRef.current = true;
      pointerMovedRef.current = false;
      pointerDownPointRef.current = { x: event.clientX, y: event.clientY };
      clearDismissGraceTimer();
      dismissContextMenu();
    };

    const handlePointerMove = (event: PointerEvent): void => {
      if (!pointerDraggingRef.current || pointerMovedRef.current) return;
      const origin = pointerDownPointRef.current;
      if (!origin) return;
      if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) >= DRAG_HIDE_THRESHOLD_PX) {
        pointerMovedRef.current = true;
        dismissToolbar();
      }
    };

    const handlePointerUp = (): void => {
      if (!pointerDraggingRef.current) return;
      const dragged = pointerMovedRef.current;
      pointerDraggingRef.current = false;
      pointerMovedRef.current = false;
      pointerDownPointRef.current = null;
      scheduleSync(!dragged);
    };

    const handleKeyUp = (event: KeyboardEvent): void => {
      if (event.shiftKey || event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
        scheduleSync(false);
      }
    };

    const handleSelectionChange = (): void => {
      if (pointerDraggingRef.current) return;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) {
        if (toolbarSnapshotRef.current) {
          scheduleToolbarDismiss();
        }
      } else {
        clearDismissGraceTimer();
      }
    };

    const handleDismissTrigger = (): void => {
      dismissAll();
    };

    const handleContextMenu = (event: MouseEvent): void => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-slot="context-menu-trigger"]')) return;
      const snapshot = readSelectionSnapshot();
      if (!snapshot) {
        dismissContextMenu();
        return;
      }
      event.preventDefault();
      dismissToolbar();
      setContextMenu({ x: event.clientX, y: event.clientY, snapshot });
    };

    const handleDocumentMouseDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (toolbarRef.current?.contains(target)) return;
      if (contextMenuRef.current?.contains(target)) return;
      dismissContextMenu();
      if (target && !container.contains(target)) {
        dismissToolbar();
      }
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === 'Escape') {
        if (toolbarSnapshotRef.current || contextMenuStateRef.current) {
          event.preventDefault();
          event.stopPropagation();
          dismissAll();
        }
        return;
      }
      if (!canQuote) return;
      const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!modifier || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'l') return;
      if (event.target instanceof Element && event.target.closest(DIALOG_ANCESTOR_SELECTOR)) {
        return;
      }
      if (isEditableElement(document.activeElement)) return;
      const snapshot = toolbarSnapshotRef.current ?? contextMenuStateRef.current?.snapshot ?? readSelectionSnapshot();
      if (!snapshot) return;
      event.preventDefault();
      event.stopPropagation();
      handleQuote(snapshot);
    };

    container.addEventListener('pointerdown', handlePointerDown);
    container.addEventListener('keyup', handleKeyUp);
    container.addEventListener('scroll', handleDismissTrigger, true);
    container.addEventListener('contextmenu', handleContextMenu);
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    window.addEventListener('resize', handleDismissTrigger);
    window.addEventListener('blur', handleDismissTrigger);
    document.addEventListener('selectionchange', handleSelectionChange);
    document.addEventListener('mousedown', handleDocumentMouseDown);
    document.addEventListener('keydown', handleKeyDown, true);

    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      container.removeEventListener('pointerdown', handlePointerDown);
      container.removeEventListener('keyup', handleKeyUp);
      container.removeEventListener('scroll', handleDismissTrigger, true);
      container.removeEventListener('contextmenu', handleContextMenu);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
      window.removeEventListener('resize', handleDismissTrigger);
      window.removeEventListener('blur', handleDismissTrigger);
      document.removeEventListener('selectionchange', handleSelectionChange);
      document.removeEventListener('mousedown', handleDocumentMouseDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [
    canQuote,
    clearDismissGraceTimer,
    containerRef,
    dismissAll,
    dismissContextMenu,
    dismissToolbar,
    handleQuote,
    mac,
    readSelectionSnapshot,
    scheduleToolbarDismiss,
    surfaceVisible,
    syncToolbarFromSelection,
  ]);

  const contextMenuNavigation = useContextMenuNavigation(contextMenuRef, Boolean(contextMenu));

  if (!surfaceVisible || typeof document === 'undefined') return null;

  const dialogContainer = getDialogContainer();
  const portalTarget = dialogContainer ?? document.body;
  const positionClass = dialogContainer ? 'absolute' : 'fixed';

  const insertLabel = terminalInsert?.targetName
    ? t('ai.selection.insertTerminalTo', { target: terminalInsert.targetName })
    : t('ai.selection.insertTerminal');

  return (
    <>
      {toolbarSnapshot && createPortal(
        <div
          ref={toolbarRef}
          role="toolbar"
          aria-label={t('ai.selection.toolbar')}
          data-slot="ai-selection-toolbar"
          data-placement={toolbarPos?.placement ?? 'below'}
          style={toolbarPos ? { left: `${toolbarPos.left}px`, top: `${toolbarPos.top}px` } : { left: '-9999px', top: '-9999px' }}
          onMouseDown={(event) => event.preventDefault()}
          className={cn(
            positionClass,
            'z-50 inline-flex h-8 items-center gap-0.5 rounded-full border border-border bg-app-surface px-1 text-xs text-foreground shadow-md select-none',
            !toolbarPos && 'pointer-events-none opacity-0',
          )}
        >
          <button
            type="button"
            data-action="copy"
            onClick={() => handleCopy(toolbarSnapshot, true)}
            className="inline-flex h-6 items-center rounded-full px-2.5 font-medium whitespace-nowrap transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {copiedFeedback ? t('ai.selection.copied') : t('ai.selection.copy')}
          </button>

          {canQuote && (
            <>
              <span className="h-3.5 w-px shrink-0 bg-border" aria-hidden="true" />
              <button
                type="button"
                data-action="quote"
                onClick={() => handleQuote(toolbarSnapshot)}
                className="inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 font-medium whitespace-nowrap transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>{t('ai.selection.quote')}</span>
                <span className="font-normal text-muted-foreground">{quoteShortcutLabel}</span>
              </button>
            </>
          )}

          {toolbarSnapshot.terminalCommand && terminalInsert && (
            <>
              <span className="h-3.5 w-px shrink-0 bg-border" aria-hidden="true" />
              <button
                type="button"
                data-action="insert-terminal"
                onClick={() => handleInsertToTerminal(toolbarSnapshot)}
                className="inline-flex h-6 items-center rounded-full px-2.5 font-medium whitespace-nowrap text-primary transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t('ai.selection.insertTerminal')}
              </button>
            </>
          )}
        </div>,
        portalTarget,
      )}

      {contextMenu && createPortal(
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label={t('ai.selection.toolbar')}
          data-slot="ai-selection-context-menu"
          style={contextMenuPos ? { left: `${contextMenuPos.left}px`, top: `${contextMenuPos.top}px` } : { left: '-9999px', top: '-9999px' }}
          onMouseDown={(event) => event.preventDefault()}
          onKeyDown={contextMenuNavigation.onKeyDown}
          onPointerMove={contextMenuNavigation.onPointerMove}
          className={cn(
            menuPopupClassName,
            positionClass,
            'z-50 flex min-w-44 max-w-[calc(100vw-16px)] flex-col gap-0.5 select-none',
            !contextMenuPos && 'pointer-events-none opacity-0',
          )}
        >
          <button
            type="button"
            role="menuitem"
            data-action="copy"
            onClick={() => handleCopy(contextMenu.snapshot, false)}
            className="flex h-7 w-full items-center justify-between gap-4 rounded-sm px-2.5 text-left text-xs text-popover-foreground outline-none transition-colors hover:bg-accent focus:bg-accent"
          >
            <span>{t('ai.selection.copy')}</span>
            <span className="text-muted-foreground">{copyShortcutLabel}</span>
          </button>

          {canQuote && (
            <button
              type="button"
              role="menuitem"
              data-action="quote"
              onClick={() => handleQuote(contextMenu.snapshot)}
              className="flex h-7 w-full items-center justify-between gap-4 rounded-sm px-2.5 text-left text-xs text-popover-foreground outline-none transition-colors hover:bg-accent focus:bg-accent"
            >
              <span>{t('ai.selection.quoteToComposer')}</span>
              <span className="text-muted-foreground">{quoteShortcutLabel}</span>
            </button>
          )}

          {contextMenu.snapshot.terminalCommand && terminalInsert && (
            <>
              <div role="separator" className="my-1 mx-2 h-px bg-border" />
              <button
                type="button"
                role="menuitem"
                data-action="insert-terminal"
                onClick={() => handleInsertToTerminal(contextMenu.snapshot)}
                className="flex h-7 w-full items-center justify-between gap-4 rounded-sm px-2.5 text-left text-xs text-primary outline-none transition-colors hover:bg-accent focus:bg-accent"
              >
                <span className="truncate">{insertLabel}</span>
              </button>
            </>
          )}
        </div>,
        portalTarget,
      )}
    </>
  );
}
