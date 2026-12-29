import { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';

import { useDismissOnSurfaceHide, useSurfaceVisible } from '@/components/ui/surface-visibility';

export interface InlineQuoteReference {
  readonly label: string;
  readonly text: string;
  readonly sourceId?: string;
}

export interface QuoteNavigationTarget {
  readonly sourceId?: string;
  readonly text: string;
}

export const AiQuoteNavigationContext = createContext<
  ((target: QuoteNavigationTarget) => void) | undefined
>(undefined);

const OPEN_DELAY_MS = 120;
const CLOSE_DELAY_MS = 120;

interface ActiveQuotePreview {
  readonly anchor: HTMLElement;
  readonly label: string;
  readonly text: string;
}

function setAnchorHighlight(anchor: HTMLElement | null, active: boolean): void {
  if (!anchor) return;
  if (active) {
    anchor.dataset.quotePreviewOpen = 'true';
  } else {
    delete anchor.dataset.quotePreviewOpen;
  }
}

export function useInlineQuoteHoverPreview({
  quoteReferences,
  selector,
  labelAttribute,
  onNavigate,
}: {
  readonly quoteReferences: readonly InlineQuoteReference[];
  readonly selector: string;
  readonly labelAttribute: string;
  readonly onNavigate?: (target: QuoteNavigationTarget) => void;
}) {
  const surfaceVisible = useSurfaceVisible();
  const [preview, setPreview] = useState<ActiveQuotePreview | null>(null);
  const previewRef = useRef<ActiveQuotePreview | null>(preview);
  previewRef.current = preview;

  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const pointerInTriggerRef = useRef(false);
  const pointerInPopoverRef = useRef(false);

  const referenceByLabel = useMemo(() => {
    const map = new Map<string, InlineQuoteReference>();
    for (const reference of quoteReferences) {
      if (reference.label && reference.text) {
        map.set(reference.label, reference);
      }
    }
    return map;
  }, [quoteReferences]);

  const cancelTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const closeNow = useCallback(() => {
    cancelTimers();
    pointerInTriggerRef.current = false;
    pointerInPopoverRef.current = false;
    setAnchorHighlight(previewRef.current?.anchor ?? null, false);
    setPreview(null);
  }, [cancelTimers]);

  const scheduleClose = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (pointerInTriggerRef.current || pointerInPopoverRef.current) return;
      setAnchorHighlight(previewRef.current?.anchor ?? null, false);
      setPreview(null);
    }, CLOSE_DELAY_MS);
  }, []);

  const openForAnchor = useCallback((anchor: HTMLElement, label: string, text: string) => {
    const previousAnchor = previewRef.current?.anchor ?? null;
    if (previousAnchor && previousAnchor !== anchor) {
      setAnchorHighlight(previousAnchor, false);
    }
    setAnchorHighlight(anchor, true);
    setPreview({ anchor, label, text });
  }, []);

  const onPointerOver = useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (event.pointerType === 'touch' || referenceByLabel.size === 0) return;
    const target = event.target instanceof Element ? event.target : null;
    const match = target?.closest<HTMLElement>(selector) ?? null;
    if (!match) return;
    const label = match.getAttribute(labelAttribute) || match.textContent || '';
    const reference = referenceByLabel.get(label);
    if (!reference) return;

    pointerInTriggerRef.current = true;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }

    if (previewRef.current?.anchor === match && previewRef.current.text === reference.text) {
      return;
    }
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (previewRef.current) {
      openForAnchor(match, label, reference.text);
      return;
    }
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      if (!match.isConnected || !pointerInTriggerRef.current) return;
      const latestRef = referenceByLabel.get(label);
      if (!latestRef) return;
      openForAnchor(match, label, latestRef.text);
    }, OPEN_DELAY_MS);
  }, [labelAttribute, openForAnchor, referenceByLabel, selector]);

  const onClick = useCallback((event: React.MouseEvent<HTMLElement>) => {
    if (!onNavigate || referenceByLabel.size === 0) return;
    const selection = typeof window !== 'undefined' ? window.getSelection() : null;
    if (selection && !selection.isCollapsed) return;
    const target = event.target instanceof Element ? event.target : null;
    const match = target?.closest<HTMLElement>(selector) ?? null;
    if (!match) return;
    const label = match.getAttribute(labelAttribute) || match.textContent || '';
    const reference = referenceByLabel.get(label);
    if (!reference) return;
    closeNow();
    onNavigate({ sourceId: reference.sourceId, text: reference.text });
  }, [closeNow, labelAttribute, onNavigate, referenceByLabel, selector]);

  const onPointerOut = useCallback((event: React.PointerEvent<HTMLElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    const match = target?.closest<HTMLElement>(selector) ?? null;
    if (!match) return;
    const related = event.relatedTarget instanceof Element ? event.relatedTarget : null;
    if (related && match.contains(related)) return;
    pointerInTriggerRef.current = false;
    scheduleClose();
  }, [scheduleClose, selector]);

  const onPopoverPointerEnter = useCallback(() => {
    pointerInPopoverRef.current = true;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const onPopoverPointerLeave = useCallback(() => {
    pointerInPopoverRef.current = false;
    if (!pointerInTriggerRef.current) {
      scheduleClose();
    }
  }, [scheduleClose]);

  useEffect(() => {
    if (!surfaceVisible) closeNow();
  }, [closeNow, surfaceVisible]);

  useEffect(() => {
    if (!preview) return;
    if (!preview.anchor.isConnected || !referenceByLabel.has(preview.label)) {
      closeNow();
    }
  }, [closeNow, preview, referenceByLabel]);

  useEffect(() => {
    if (!preview) return;
    const handleScroll = (event: Event): void => {
      if (popoverRef.current && event.target instanceof Node && popoverRef.current.contains(event.target)) {
        return;
      }
      closeNow();
    };
    window.addEventListener('blur', closeNow);
    document.addEventListener('scroll', handleScroll, true);
    return () => {
      window.removeEventListener('blur', closeNow);
      document.removeEventListener('scroll', handleScroll, true);
    };
  }, [closeNow, preview]);

  useEffect(() => () => {
    cancelTimers();
    setAnchorHighlight(previewRef.current?.anchor ?? null, false);
  }, [cancelTimers]);

  const isOpen = Boolean(surfaceVisible && preview?.anchor.isConnected);
  const dismissProps = useDismissOnSurfaceHide({
    open: isOpen,
    onOpenChange: (nextOpen) => {
      if (!nextOpen) closeNow();
    },
  });

  const dialogContainer = preview?.anchor.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]') ?? undefined;

  const popover = (
    <Popover.Root open={isOpen} {...dismissProps} modal={false}>
      {isOpen && preview && (
        <Popover.Portal container={dialogContainer}>
          <Popover.Positioner
            anchor={preview.anchor}
            side="top"
            align="start"
            sideOffset={6}
            collisionPadding={8}
            className="z-50"
          >
            <Popover.Popup
              ref={popoverRef}
              data-slot="ai-quote-preview-popover"
              initialFocus={false}
              finalFocus={false}
              onPointerEnter={onPopoverPointerEnter}
              onPointerLeave={onPopoverPointerLeave}
              onMouseDown={(event) => event.stopPropagation()}
              className="ai-selectable-content ai-selection-floating-surface max-h-[min(200px,36vh)] max-w-[min(360px,calc(100vw-24px))] overflow-y-auto rounded-lg border border-border/80 bg-app-surface px-2.5 py-1.5 text-[11px] leading-4 text-foreground outline-none select-text whitespace-pre-wrap [overflow-wrap:anywhere]"
            >
              {preview.text}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      )}
    </Popover.Root>
  );

  return {
    onPointerOver,
    onPointerOut,
    onClick,
    dismiss: closeNow,
    popover,
  };
}
