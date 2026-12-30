import React, {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { ScrollArea as ScrollAreaPrimitive } from '@base-ui/react/scroll-area';
import { ArrowDownIcon, CheckIcon, CopyIcon } from 'lucide-react';
import {
  Bubble as BubblePrimitive,
  BubbleContent,
} from '@/components/ui/bubble';
import {
  Marker as MarkerPrimitive,
  MarkerContent,
} from '@/components/ui/marker';
import {
  Message as MessagePrimitive,
  MessageContent,
} from '@/components/ui/message';
import {
  MessageScroller as MessageScrollerPrimitive,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from '@/components/ui/message-scroller';
import { useI18n } from '@/hooks/useI18n';
import type { AiScrollAnchor } from '@/lib/ai/panel-route';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { ScrollBar } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { MessageLayoutContext } from './message-layout-context';
import { useTurnScrollTransition } from './workspace/use-turn-scroll-transition';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';

export interface MessageScrollerHandle {
  readonly scrollToItem: (itemId: string, options?: { readonly behavior?: ScrollBehavior }) => boolean;
}

export interface MessageScrollerVisibleNode {
  readonly nodeKey: string;
  readonly atBottom: boolean;
}

interface MessageScrollerProps {
  children: React.ReactNode;
  header?: React.ReactNode;
  followKey: string;
  generating?: boolean;
  turnAnchorKey?: string;
  /** New local submission/message identities resume following once per identity. */
  scrollToBottomKeys?: readonly string[];
  className?: string;
  contentClassName?: string;
  ariaLabel?: string;
  initialAnchor?: AiScrollAnchor;
  onAnchorChange?: (anchor: AiScrollAnchor) => void;
  onVisibleNodeChange?: (visible: MessageScrollerVisibleNode) => void;
  onFollowLatest?: () => void;
  scrollerRef?: React.Ref<MessageScrollerHandle>;
  hasOlder?: boolean;
  hasNewer?: boolean;
  loadingOlder?: boolean;
  onAutoLoadOlder?: (options: { readonly allowTrimTail: boolean }) => void;
  onAutoLoadNewer?: (options: { readonly allowTrimHead: boolean }) => void;
}

type ConversationScrollMode = 'anchored' | 'reading' | 'following';

interface ConversationScrollerProps extends MessageScrollerProps {
  restoreToEnd?: boolean;
  scrollMode: ConversationScrollMode;
  onScrollModeChange: (mode: ConversationScrollMode) => void;
}

const SCROLL_EDGE_THRESHOLD = 8;
const AUTO_LOAD_EDGE_PX = 240;
const AUTO_LOAD_COOLDOWN_MS = 160;

// Base UI clamps thumb height to 16px; 8px track padding + 4px thumb margin
// with a 10px ::before extension on each end keeps a >=36px visual thumb on
// long transcripts while keeping Base UI's track-click math centered.
const longTranscriptScrollbarClassName = [
  'py-2',
  '[&>[data-slot=scroll-area-thumb]]:my-1',
  '[&>[data-slot=scroll-area-thumb]]:bg-transparent',
  '[&>[data-slot=scroll-area-thumb]]:hover:bg-transparent',
  '[&>[data-slot=scroll-area-thumb]]:active:bg-transparent',
  '[&>[data-slot=scroll-area-thumb]]:before:content-[""]',
  '[&>[data-slot=scroll-area-thumb]]:before:absolute',
  '[&>[data-slot=scroll-area-thumb]]:before:inset-x-0',
  '[&>[data-slot=scroll-area-thumb]]:before:-inset-y-2.5',
  '[&>[data-slot=scroll-area-thumb]]:before:rounded-full',
  '[&>[data-slot=scroll-area-thumb]]:before:transition-colors',
  '[&>[data-slot=scroll-area-thumb]]:before:duration-150',
  '[&>[data-slot=scroll-area-thumb]]:before:ease-out',
  '[&>[data-slot=scroll-area-thumb]]:motion-reduce:before:transition-none',
  '[&>[data-slot=scroll-area-thumb]]:before:bg-app-scrollbar-thumb',
  '[&>[data-slot=scroll-area-thumb]]:hover:before:bg-app-scrollbar-thumb-hover',
  '[&>[data-slot=scroll-area-thumb]]:active:before:bg-app-scrollbar-thumb-active',
].join(' ');

/** Remaining distance to the bottom edge; negative while rubber-band overscroll stretches past it. */
function distanceToBottom(viewport: HTMLElement): number {
  return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
}

function isNearBottom(viewport: HTMLElement): boolean {
  return distanceToBottom(viewport) <= SCROLL_EDGE_THRESHOLD;
}

function lastVisibleMessageItem(content: HTMLElement): Element | null {
  let item = content.lastElementChild;
  while (item && (!item.hasAttribute('data-message-id') || item.getBoundingClientRect().height === 0)) {
    item = item.previousElementSibling;
  }
  return item;
}

function activeScrollAnchor(content: HTMLElement, anchorId?: string): HTMLElement | null {
  const anchors = content.querySelectorAll<HTMLElement>('[data-scroll-anchor="true"]');
  if (anchors.length === 0) return null;
  if (anchorId !== undefined) {
    for (let index = anchors.length - 1; index >= 0; index -= 1) {
      if (anchors[index].dataset.messageId === anchorId) return anchors[index];
    }
  }
  return anchors[anchors.length - 1];
}

function measuredContentHeight(
  content: HTMLElement,
  spacer: HTMLElement | null,
  viewport: HTMLElement,
  paddingStart: number,
  paddingEnd: number,
): number {
  const viewportTop = viewport.getBoundingClientRect().top;
  const scrollTop = viewport.scrollTop;
  let maxBottom = paddingStart + paddingEnd;
  for (const child of content.children) {
    if (!(child instanceof HTMLElement) || child === spacer) continue;
    const rect = child.getBoundingClientRect();
    if (rect.height === 0) continue;
    maxBottom = Math.max(maxBottom, rect.bottom - viewportTop + scrollTop + paddingEnd);
  }
  return maxBottom;
}

function canNestedViewportScroll(viewport: HTMLElement, target: EventTarget, deltaY: number): boolean {
  if (deltaY === 0) return false;
  for (let element = target instanceof Element ? target : null;
    element && element !== viewport; element = element.parentElement) {
    if (element.clientHeight === 0 || element.scrollHeight <= element.clientHeight) continue;
    const remaining = deltaY < 0 ? element.scrollTop
      : element.scrollHeight - element.clientHeight - element.scrollTop;
    if (remaining <= 0.5) continue;
    const overflow = getComputedStyle(element).overflowY;
    if (overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay') return true;
  }
  return false;
}

function canNestedViewportScrollX(viewport: HTMLElement, target: EventTarget, deltaX: number): boolean {
  if (deltaX === 0) return false;
  for (let element = target instanceof Element ? target : null;
    element && element !== viewport; element = element.parentElement) {
    if (element.clientWidth === 0 || element.scrollWidth <= element.clientWidth) continue;
    const remaining = deltaX < 0 ? element.scrollLeft
      : element.scrollWidth - element.clientWidth - element.scrollLeft;
    if (remaining <= 0.5) continue;
    const overflow = getComputedStyle(element).overflowX;
    if (overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay') return true;
  }
  return false;
}

function isExpandingDisclosureTrigger(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const trigger = target.closest<HTMLElement>(
    '[data-slot="collapsible-trigger"], [aria-expanded]:not([aria-haspopup])',
  );
  return trigger?.getAttribute('aria-expanded') === 'false';
}

function wantsScrollAnchor(child: React.ReactNode): boolean {
  return React.isValidElement<{ role?: string; scrollAnchor?: boolean }>(child)
    && (child.props.scrollAnchor ?? child.props.role === 'user');
}

function messageItemId(child: React.ReactNode, index: number): string {
  if (!React.isValidElement<{ scrollItemId?: string }>(child)) return String(index);
  return child.props.scrollItemId
    ?? (child.key === null ? String(index) : String(child.key));
}

function messageItemClassName(child: React.ReactNode): string | undefined {
  return React.isValidElement<{ scrollItemClassName?: string }>(child)
    ? child.props.scrollItemClassName
    : undefined;
}

export const MessageScroller: React.FC<MessageScrollerProps> = (props) => {
  const openingAnchor = useRef(props.initialAnchor);
  const restoreToEnd = openingAnchor.current?.atBottom === true;
  // Following the latest output is navigation state too. Restoring it through
  // scrollToMessage would leave the primitive in its detached jump mode.
  const readingAnchor = restoreToEnd ? undefined : openingAnchor.current;
  const openingScrollPosition = useRef<'start' | 'end' | 'last-anchor'>(
    readingAnchor ? 'start' : props.turnAnchorKey && !restoreToEnd ? 'last-anchor' : 'end',
  );
  const [navigation, setNavigation] = useState<{ turnKey?: string; mode: ConversationScrollMode }>(() => ({
    turnKey: props.turnAnchorKey,
    mode: restoreToEnd || (readingAnchor?.atBottom !== false && !props.turnAnchorKey)
      ? 'following' : readingAnchor ? 'reading' : 'anchored',
  }));
  const scrollMode: ConversationScrollMode = navigation.turnKey !== props.turnAnchorKey
    ? (props.turnAnchorKey ? 'anchored' : 'following')
    : navigation.mode;
  if (navigation.turnKey !== props.turnAnchorKey) {
    setNavigation({ turnKey: props.turnAnchorKey, mode: scrollMode });
  }
  const updateScrollMode = useCallback((mode: ConversationScrollMode) => {
    setNavigation(current => current.mode === mode ? current : { ...current, mode });
  }, []);
  return (
    <MessageScrollerProvider
      autoScroll={scrollMode === 'following'}
      defaultScrollPosition={openingScrollPosition.current}
      scrollEdgeThreshold={SCROLL_EDGE_THRESHOLD}
      scrollPreviousItemPeek={0}
    >
      <ConversationScroller {...props} initialAnchor={readingAnchor} restoreToEnd={restoreToEnd}
        scrollMode={scrollMode} onScrollModeChange={updateScrollMode} />
    </MessageScrollerProvider>
  );
};

const ConversationScroller: React.FC<ConversationScrollerProps> = ({
  children,
  header,
  followKey,
  generating = false,
  turnAnchorKey,
  scrollToBottomKeys,
  className,
  contentClassName,
  ariaLabel,
  initialAnchor,
  onAnchorChange,
  onVisibleNodeChange,
  onFollowLatest,
  scrollerRef,
  hasOlder = false,
  hasNewer = false,
  loadingOlder = false,
  onAutoLoadOlder,
  onAutoLoadNewer,
  restoreToEnd = false,
  scrollMode,
  onScrollModeChange,
}) => {
  const { t } = useI18n();
  const contentRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  // A top-aligned turn can also sit at the scrollport's bottom. Its own scroll
  // event must not turn that reading position into live-tail follow mode.
  const suppressProgrammaticFollowRef = useRef(initialAnchor?.atBottom === false);
  const following = scrollMode === 'following';
  const activeTurnRef = useRef({ key: turnAnchorKey, generated: generating });
  if (activeTurnRef.current.key !== turnAnchorKey) {
    activeTurnRef.current = { key: turnAnchorKey, generated: generating };
  } else if (generating) {
    activeTurnRef.current.generated = true;
  }
  // Once the turn reaches its live edge, its top-alignment space is no longer
  // scrollable content. Pausing to read must not introduce that space again.
  const [releasedSpacer, setReleasedSpacer] = useState({ key: turnAnchorKey, released: following });
  useLayoutEffect(() => {
    if (following && (releasedSpacer.key !== turnAnchorKey || !releasedSpacer.released)) {
      setReleasedSpacer({ key: turnAnchorKey, released: true });
    }
  }, [following, releasedSpacer, turnAnchorKey]);
  const needsTurnSpacer = activeTurnRef.current.generated && !following
    && !(releasedSpacer.key === turnAnchorKey && releasedSpacer.released);
  const needsTurnSpacerRef = useRef(needsTurnSpacer);
  needsTurnSpacerRef.current = needsTurnSpacer;
  const modeRef = useRef(scrollMode);
  modeRef.current = scrollMode;
  const followIntentRef = useRef(following);
  followIntentRef.current = following;
  const setScrollMode = useCallback((mode: ConversationScrollMode) => {
    if (mode !== 'following') smoothFollowInFlightRef.current = false;
    if (modeRef.current === mode) return;
    modeRef.current = mode;
    followIntentRef.current = mode === 'following';
    onScrollModeChange(mode);
  }, [onScrollModeChange]);
  const setFollowIntent = useCallback((following: boolean) => {
    setScrollMode(following ? 'following' : 'reading');
  }, [setScrollMode]);
  const resumeFollowOnScrollRef = useRef(false);
  const smoothFollowInFlightRef = useRef(false);
  const pointerScrollStartRef = useRef<number | null>(null);
  const wheelScrollStartRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef<number | null>(null);
  const lastAutoLoadAtRef = useRef<number>(0);
  const programmaticJumpUntilRef = useRef<number>(0);
  const wasHiddenRef = useRef(false);
  const hiddenScrollTopRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    wheelScrollStartRef.current = null;
    resumeFollowOnScrollRef.current = false;
  }, [generating]);
  const selectionPausedRef = useRef(false);
  const navigationTurnRef = useRef({ applied: turnAnchorKey, current: turnAnchorKey });
  navigationTurnRef.current.current = turnAnchorKey;
  if (navigationTurnRef.current.applied !== turnAnchorKey) {
    // A new question is explicit navigation intent. Previous reading gestures
    // and selections must not detach the new turn during its first layout.
    suppressProgrammaticFollowRef.current = false;
    pointerScrollStartRef.current = null;
    wheelScrollStartRef.current = null;
    resumeFollowOnScrollRef.current = false;
    selectionPausedRef.current = false;
  }
  const restoredAnchorRef = useRef(false);
  const restoreFrameRef = useRef<number | null>(null);
  const [positionReady, setPositionReady] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const { scrollToEnd, scrollToMessage, scrollToStart } = useMessageScroller();
  const observedBottomKeys = useRef(new Set(scrollToBottomKeys));
  const childItems = React.Children.toArray(children);
  const turnAnchor = [...childItems].reverse().find(wantsScrollAnchor);
  const turnAnchorId = turnAnchor ? messageItemId(turnAnchor, childItems.indexOf(turnAnchor)) : undefined;
  useTurnScrollTransition(viewportRef, turnAnchorId);
  const anchoredTurnStateRef = useRef<{
    anchorId: string | undefined;
    settled: boolean;
    highestScrollTop: number;
  }>({ anchorId: turnAnchorId, settled: false, highestScrollTop: 0 });
  // Snapshot the live scrollTop before React's mutation phase runs. In WebKit,
  // deleting a row/indicator before inserting its replacement can synchronously
  // clamp scrollTop backwards before any scroll event updates highestScrollTop.
  if (
    scrollMode === 'anchored'
    && positionReady
    && anchoredTurnStateRef.current.anchorId === turnAnchorId
    && viewportRef.current
    && viewportRef.current.clientHeight > 0
  ) {
    const preCommitTop = viewportRef.current.scrollTop;
    if (preCommitTop > anchoredTurnStateRef.current.highestScrollTop) {
      anchoredTurnStateRef.current.highestScrollTop = preCommitTop;
    }
  }
  const clearSpacerMinHeight = useCallback(() => {
    const spacer = contentRef.current?.querySelector<HTMLElement>('[data-message-scroller-spacer]');
    if (spacer?.style.minHeight) spacer.style.minHeight = '';
  }, []);
  useLayoutEffect(() => {
    if (anchoredTurnStateRef.current.anchorId !== turnAnchorId) {
      anchoredTurnStateRef.current = {
        anchorId: turnAnchorId,
        settled: false,
        highestScrollTop: viewportRef.current?.scrollTop ?? 0,
      };
      clearSpacerMinHeight();
    }
  }, [clearSpacerMinHeight, turnAnchorId]);
  useLayoutEffect(() => {
    if (!needsTurnSpacer) clearSpacerMinHeight();
  }, [clearSpacerMinHeight, needsTurnSpacer]);
  const observedAnchorItemsRef = useRef(new Set(childItems.filter(wantsScrollAnchor).map(messageItemId)));
  const stabilizeAnchoredTurn = useCallback((options?: { readonly adjustSpacer?: boolean }) => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (
      !positionReady
      || modeRef.current !== 'anchored'
      || selectionPausedRef.current
      || !viewport
      || !content
      || viewport.clientHeight === 0
    ) {
      return;
    }
    const state = anchoredTurnStateRef.current;
    const anchor = activeScrollAnchor(content, state.anchorId);
    if (!anchor) return;
    const anchorRect = anchor.getBoundingClientRect();
    if (anchorRect.height === 0) return;

    const viewportTop = viewport.getBoundingClientRect().top;
    const contentStyle = getComputedStyle(content);
    const paddingStart = Number.parseFloat(contentStyle.paddingBlockStart) || 0;
    const paddingEnd = Number.parseFloat(contentStyle.paddingBlockEnd) || 0;
    const anchorOffset = anchorRect.top - viewportTop - paddingStart;
    const targetScrollTop = Math.max(0, viewport.scrollTop + anchorOffset);

    if (viewport.scrollTop > state.highestScrollTop) {
      state.highestScrollTop = viewport.scrollTop;
    }

    const spacer = content.querySelector<HTMLElement>('[data-message-scroller-spacer]');
    const spacerVisible = Boolean(
      needsTurnSpacerRef.current && spacer && !spacer.hidden && getComputedStyle(spacer).display !== 'none',
    );

    if (
      Math.abs(anchorOffset) <= 1.5
      || (spacerVisible && viewport.style.scrollBehavior !== 'smooth'
        && typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    ) {
      state.settled = true;
    }

    if (spacerVisible && spacer) {
      const primitiveHeight = Number.parseFloat(spacer.style.height) || 0;
      if (options?.adjustSpacer) {
        const contentHeight = measuredContentHeight(content, spacer, viewport, paddingStart, paddingEnd);
        const requiredSpacer = Math.max(0, Math.ceil(targetScrollTop + viewport.clientHeight - contentHeight));
        if (requiredSpacer > primitiveHeight) {
          spacer.style.minHeight = `${requiredSpacer}px`;
        } else if (spacer.style.minHeight) {
          spacer.style.minHeight = '';
        }
      } else if (spacer.style.minHeight && primitiveHeight >= (Number.parseFloat(spacer.style.minHeight) || 0)) {
        spacer.style.minHeight = '';
      }
    }

    const setInstantScrollTop = (top: number) => {
      const clamped = Math.max(0, top);
      if (typeof viewport.scrollTo === 'function') {
        viewport.scrollTo({ top: clamped, behavior: 'instant' });
      } else {
        viewport.scrollTop = clamped;
      }
    };

    if (state.settled) {
      // WebKit can synchronously clamp scrollTop backwards during React's
      // deletion-before-insertion commit when scrollTop sits at the exact
      // bottom of the turn spacer. Restore top-alignment before paint.
      if (Math.abs(viewport.scrollTop - targetScrollTop) > 0.5) {
        setInstantScrollTop(targetScrollTop);
        state.highestScrollTop = Math.max(state.highestScrollTop, viewport.scrollTop);
      }
      return;
    }

    // While the initial smooth scroll to the new turn is still in flight, do
    // not skip the animation — only undo a backward clamp and resume smoothly.
    if (viewport.scrollTop < state.highestScrollTop - 0.5 && state.highestScrollTop <= targetScrollTop + 0.5) {
      const resumeFrom = Math.min(state.highestScrollTop, targetScrollTop);
      setInstantScrollTop(resumeFrom);
      if (
        viewport.style.scrollBehavior === 'smooth'
        && targetScrollTop - resumeFrom > 0.5
        && typeof viewport.scrollTo === 'function'
      ) {
        viewport.scrollTo({ top: targetScrollTop, behavior: 'smooth' });
      }
    }
  }, [positionReady]);
  const followFilledTurn = useCallback(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (modeRef.current === 'following' || !activeTurnRef.current.generated || !positionReady || !viewport || !content) return;
    const anchor = content.querySelector<HTMLElement>('[data-scroll-anchor="true"]');
    const last = lastVisibleMessageItem(content);
    if (!anchor || !last) return;
    const anchorRect = anchor.getBoundingClientRect();
    if (anchorRect.height === 0) return;
    const style = getComputedStyle(content);
    const turnHeight = last.getBoundingClientRect().bottom - anchorRect.top
      + (Number.parseFloat(style.paddingBlockStart) || 0) + (Number.parseFloat(style.paddingBlockEnd) || 0);
    if (turnHeight < viewport.clientHeight - 1) return;
    if (modeRef.current === 'reading') {
      if (needsTurnSpacerRef.current) {
        setReleasedSpacer({ key: activeTurnRef.current.key, released: true });
      }
      return;
    }
    suppressProgrammaticFollowRef.current = false;
    setScrollMode('following');
    scrollToEnd({ behavior: 'instant' });
    onFollowLatest?.();
  }, [onFollowLatest, positionReady, scrollToEnd, setScrollMode]);
  const updateBottomVisibility = useCallback(() => {
    const viewport = viewportRef.current;
    if (viewport) setAtBottom(isNearBottom(viewport));
  }, []);

  useLayoutEffect(() => {
    updateBottomVisibility();
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    // The primitive also tracks virtual spacer/follow state. Button visibility
    // must reflect the actual scroll range, including composer/content resizes.
    let fillFrame: number | null = null;
    let disconnected = false;
    const observer = new ResizeObserver(() => {
      if (disconnected) return;
      if (viewport.clientHeight === 0) {
        wasHiddenRef.current = true;
        return;
      }
      const restoredFromHidden = wasHiddenRef.current;
      wasHiddenRef.current = false;
      if (
        followIntentRef.current
        && !suppressProgrammaticFollowRef.current
        && positionReady
        && !selectionPausedRef.current
        && !smoothFollowInFlightRef.current
        && distanceToBottom(viewport) > 0.5
      ) {
        // Compensate before paint instead of waiting for the primitive's
        // next-frame rAF so bottom-pinned content does not drop and snap back.
        scrollToEnd({ behavior: 'instant' });
      } else if (
        restoredFromHidden
        && positionReady
        && hiddenScrollTopRef.current !== null
        && hiddenScrollTopRef.current > 0
        && viewport.scrollTop === 0
      ) {
        // Browsers reset scrollTop to 0 when a retained panel is hidden via
        // display: none. Restore the reader's position once layout returns.
        viewport.scrollTop = Math.min(
          hiddenScrollTopRef.current,
          Math.max(0, viewport.scrollHeight - viewport.clientHeight),
        );
      }
      if (modeRef.current === 'anchored') {
        // Never mutate spacer dimensions inside ResizeObserver (observing
        // content), which would trigger a ResizeObserver loop error.
        stabilizeAnchoredTurn({ adjustSpacer: false });
      }
      hiddenScrollTopRef.current = viewport.scrollTop;
      updateBottomVisibility();
      if ((modeRef.current !== 'anchored' && !needsTurnSpacerRef.current) || fillFrame !== null) return;
      fillFrame = requestAnimationFrame(() => { fillFrame = null; followFilledTurn(); });
    });
    observer.observe(viewport);
    observer.observe(content);
    return () => {
      disconnected = true;
      observer.disconnect();
      if (fillFrame !== null) cancelAnimationFrame(fillFrame);
    };
  }, [followFilledTurn, positionReady, scrollToEnd, stabilizeAnchoredTurn, updateBottomVisibility]);
  const messageItems = childItems.map((child, index) => {
    const itemKey = React.isValidElement(child) && child.key !== null ? child.key : index;
    const messageId = messageItemId(child, index);
    return (
      <MessageScrollerItem key={itemKey} messageId={messageId} scrollAnchor={wantsScrollAnchor(child)}
        // History is already paged by AiConversation. Estimate-free row layout
        // keeps the scroll range stable while wheel/scrollbar gestures expose
        // long Markdown rows, including after the panel width changes.
        className={cn(messageItemClassName(child), '[content-visibility:visible] [contain-intrinsic-size:none]')}>
        {child}
      </MessageScrollerItem>
    );
  });

  const cancelRestore = useCallback(() => {
    if (restoreFrameRef.current !== null) cancelAnimationFrame(restoreFrameRef.current);
    restoreFrameRef.current = null;
  }, []);

  const interruptRestore = useCallback(() => {
    cancelRestore();
    setPositionReady(true);
  }, [cancelRestore]);

  const preserveHistoryPosition = useCallback(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    const viewportTop = viewport.getBoundingClientRect().top;
    const item = Array.from(content.children).find((row) => (
      row instanceof HTMLElement && row.dataset.messageId && row.getBoundingClientRect().bottom > viewportTop
    ));
    if (!(item instanceof HTMLElement) || !item.dataset.messageId) return;
    interruptRestore();
    setFollowIntent(false);
    suppressProgrammaticFollowRef.current = true;
    // Loading history is explicit reading intent, even when a short current
    // page fits the viewport. The public API also reserves the space needed
    // to keep that row in place when older rows arrive.
    const paddingTop = Number.parseFloat(getComputedStyle(content).paddingBlockStart) || 0;
    scrollToMessage(item.dataset.messageId, {
      align: 'start', behavior: 'instant',
      scrollMargin: item.getBoundingClientRect().top - viewportTop - paddingTop,
    });
  }, [interruptRestore, scrollToMessage, setFollowIntent]);

  const hasTranscriptSelection = useCallback(() => {
    const selection = window.getSelection();
    const content = contentRef.current;
    return Boolean(content && selection && !selection.isCollapsed
      && Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index))
        .some((range) => range.intersectsNode(content)));
  }, []);

  const pauseForSelection = useCallback(() => {
    if (navigationTurnRef.current.applied !== navigationTurnRef.current.current) return false;
    if (!hasTranscriptSelection()) {
      selectionPausedRef.current = false;
      return false;
    }
    if (!selectionPausedRef.current) {
      selectionPausedRef.current = true;
      // Use the primitive's anchored reading mode so its resize observer also
      // stops following. Clearing the selection alone must not jump the reader.
      preserveHistoryPosition();
    }
    return true;
  }, [hasTranscriptSelection, preserveHistoryPosition]);

  useLayoutEffect(() => {
    if (navigationTurnRef.current.applied === turnAnchorKey) return;
    if (hasTranscriptSelection()) window.getSelection()?.removeAllRanges();
    navigationTurnRef.current.applied = turnAnchorKey;
  }, [hasTranscriptSelection, turnAnchorKey]);

  useEffect(() => {
    document.addEventListener('selectionchange', pauseForSelection);
    return () => document.removeEventListener('selectionchange', pauseForSelection);
  }, [pauseForSelection]);

  const transitionToLatest = useCallback(() => {
    if (hasTranscriptSelection()) window.getSelection()?.removeAllRanges();
    selectionPausedRef.current = false;
    // Read intent before the new row's height changes are compensated. A
    // submission at the live edge must not enter detached jump mode.
    const wasFollowing = followIntentRef.current;
    interruptRestore();
    suppressProgrammaticFollowRef.current = false;
    pointerScrollStartRef.current = null;
    const lastMessageId = contentRef.current && lastVisibleMessageItem(contentRef.current)?.getAttribute('data-message-id');
    const smooth = !hasNewer && !wasFollowing && !!lastMessageId
      && !!viewportRef.current && !isNearBottom(viewportRef.current)
      && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setFollowIntent(true);
    smoothFollowInFlightRef.current = smooth;
    // Explicit navigation owns follow intent immediately. Keep the primitive
    // in bottom mode so streamed resizes retarget this same navigation rather
    // than competing with a detached scroll-to-message animation.
    scrollToEnd({ behavior: smooth ? 'smooth' : 'instant' });
    onFollowLatest?.();
  }, [hasNewer, hasTranscriptSelection, interruptRestore, onFollowLatest, scrollToEnd, setFollowIntent]);

  useLayoutEffect(() => {
    let requested = false;
    for (const key of scrollToBottomKeys ?? []) {
      if (observedBottomKeys.current.has(key)) continue;
      observedBottomKeys.current.add(key);
      requested = true;
    }
    if (!requested) return;
    // Bound navigation memory while retaining recent optimistic/committed IDs
    // so acknowledgement cannot pull a user who has since scrolled up.
    while (observedBottomKeys.current.size > 256) {
      observedBottomKeys.current.delete(observedBottomKeys.current.values().next().value!);
    }
    restoredAnchorRef.current = true;
    transitionToLatest();
  }, [scrollToBottomKeys, transitionToLatest]);

  const handlePointerDown = useCallback(() => {
    wheelScrollStartRef.current = null;
    smoothFollowInFlightRef.current = false;
    programmaticJumpUntilRef.current = 0;
    if (modeRef.current === 'anchored') setFollowIntent(false);
    interruptRestore();
    resumeFollowOnScrollRef.current = false;
    pointerScrollStartRef.current = viewportRef.current?.scrollTop ?? null;
  }, [interruptRestore, setFollowIntent]);

  const handleContentClickCapture = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!isExpandingDisclosureTrigger(event.target)) return;
    if (modeRef.current === 'reading') return;
    smoothFollowInFlightRef.current = false;
    setFollowIntent(false);
    interruptRestore();
  }, [interruptRestore, setFollowIntent]);

  useEffect(() => {
    const clearPointerIntent = () => { pointerScrollStartRef.current = null; };
    // Release may happen outside the transcript (including a native scrollbar).
    // A completed click must not turn a later layout correction into a drag.
    window.addEventListener('pointerup', clearPointerIntent, true);
    window.addEventListener('pointercancel', clearPointerIntent, true);
    window.addEventListener('blur', clearPointerIntent);
    return () => {
      window.removeEventListener('pointerup', clearPointerIntent, true);
      window.removeEventListener('pointercancel', clearPointerIntent, true);
      window.removeEventListener('blur', clearPointerIntent);
    };
  }, []);

  const handleScrollCapture = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    // Native capture also receives scrolls from code/output viewports. They
    // neither move this scrollport nor establish intent to resume following.
    if (event.target !== event.currentTarget) return;
    updateBottomVisibility();
    const viewport = viewportRef.current;
    if (viewport && viewport.clientHeight > 0) {
      hiddenScrollTopRef.current = viewport.scrollTop;
      if (modeRef.current === 'anchored' && contentRef.current) {
        const anchored = anchoredTurnStateRef.current;
        if (viewport.scrollTop > anchored.highestScrollTop) {
          anchored.highestScrollTop = viewport.scrollTop;
        }
        if (!anchored.settled) {
          const anchor = activeScrollAnchor(contentRef.current, anchored.anchorId);
          if (anchor) {
            const anchorRect = anchor.getBoundingClientRect();
            if (anchorRect.height > 0) {
              const paddingStart = Number.parseFloat(getComputedStyle(contentRef.current).paddingBlockStart) || 0;
              const offset = anchorRect.top - viewport.getBoundingClientRect().top - paddingStart;
              if (Math.abs(offset) <= 1.5) anchored.settled = true;
            }
          }
        }
      }
    }
    if (viewport && isNearBottom(viewport)) smoothFollowInFlightRef.current = false;
    if (pauseForSelection()) return;
    const wheelStart = wheelScrollStartRef.current;
    const previousScrollTop = lastScrollTopRef.current;
    lastScrollTopRef.current = viewport?.scrollTop ?? null;
    let autoLoaded = false;
    const inProgrammaticJump = performance.now() < programmaticJumpUntilRef.current;
    if (
      positionReady
      && viewport
      && viewport.clientHeight > 0
      && previousScrollTop !== null
      && !smoothFollowInFlightRef.current
      && !inProgrammaticJump
    ) {
      const now = performance.now();
      if (now - lastAutoLoadAtRef.current >= AUTO_LOAD_COOLDOWN_MS) {
        const content = contentRef.current;
        const focusInsideContent = Boolean(content && document.activeElement && content.contains(document.activeElement));
        if (
          hasOlder
          && !loadingOlder
          && onAutoLoadOlder
          && viewport.scrollTop < previousScrollTop - 0.5
          && viewport.scrollTop >= 0
          && viewport.scrollTop <= AUTO_LOAD_EDGE_PX
        ) {
          lastAutoLoadAtRef.current = now;
          preserveHistoryPosition();
          const allowTrimTail = !focusInsideContent && !hasTranscriptSelection()
            && distanceToBottom(viewport) > viewport.clientHeight * 2;
          onAutoLoadOlder({ allowTrimTail });
          autoLoaded = true;
        } else if (
          hasNewer
          && onAutoLoadNewer
          && viewport.scrollTop > previousScrollTop + 0.5
          && distanceToBottom(viewport) <= AUTO_LOAD_EDGE_PX
        ) {
          lastAutoLoadAtRef.current = now;
          preserveHistoryPosition();
          const allowTrimHead = !focusInsideContent && !hasTranscriptSelection()
            && viewport.scrollTop > viewport.clientHeight * 2;
          onAutoLoadNewer({ allowTrimHead });
          autoLoaded = true;
        }
      }
    }
    if (!autoLoaded && viewport && wheelStart !== null && viewport.scrollTop > wheelStart + 0.5) {
      const spacer = contentRef.current?.querySelector<HTMLElement>('[data-message-scroller-spacer]');
      // Resume only after native downward movement arrives at the actual end.
      // A resize, near-bottom threshold or turn spacer cannot opt into tailing.
      if (!hasNewer && Math.abs(distanceToBottom(viewport)) <= 1 && (!spacer || spacer.hidden || getComputedStyle(spacer).display === 'none')) {
        wheelScrollStartRef.current = null;
        suppressProgrammaticFollowRef.current = false;
        setFollowIntent(true);
        scrollToEnd({ behavior: 'instant' });
      }
    }
    // Keyboard scrolling happens after keydown's default action. Resume only
    // once that requested movement has actually reached the live edge.
    if (!autoLoaded && viewport && !hasNewer && resumeFollowOnScrollRef.current && isNearBottom(viewport)) {
      setFollowIntent(true);
      resumeFollowOnScrollRef.current = false;
    }
    const start = pointerScrollStartRef.current;
    if (!viewport || start === null || Math.abs(viewport.scrollTop - start) <= 0.5) return;
    pointerScrollStartRef.current = viewport.scrollTop;
    if (autoLoaded) return;
    suppressProgrammaticFollowRef.current = false;
    if (!hasNewer && viewport.scrollTop > start && isNearBottom(viewport)) {
      setFollowIntent(true);
      // A prior upward drag enters the primitive's settling-jump mode. Native
      // scrollbar movement emits no wheel/key event to release that mode.
      // Skip only while rubber-band overscroll sits past the bottom edge, where
      // re-clamping would cancel the native bounce-back.
      if (distanceToBottom(viewport) >= 0) scrollToEnd();
    } else if (viewport.scrollTop > start) {
      setFollowIntent(false);
    } else if (viewport.scrollTop < start) {
      setFollowIntent(false);
      // A scrollbar drag may overlap the primitive's programmatic-scroll grace
      // period. Its public jump API releases following without synthetic input.
      const top = viewport.getBoundingClientRect().top;
      const item = Array.from(contentRef.current?.children ?? []).find((row) => (
        row instanceof HTMLElement && row.dataset.messageId && row.getBoundingClientRect().bottom > top
      ));
      if (item instanceof HTMLElement && item.dataset.messageId) {
        const paddingTop = contentRef.current
          ? Number.parseFloat(getComputedStyle(contentRef.current).paddingBlockStart) || 0
          : 0;
        scrollToMessage(item.dataset.messageId, {
          align: 'start', scrollMargin: item.getBoundingClientRect().top - top - paddingTop,
        });
      }
    }
  }, [generating, hasNewer, hasOlder, hasTranscriptSelection, loadingOlder, onAutoLoadNewer, onAutoLoadOlder, pauseForSelection, positionReady, preserveHistoryPosition, scrollToEnd, scrollToMessage, setFollowIntent, updateBottomVisibility]);

  const handleWheelCapture = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    programmaticJumpUntilRef.current = 0;
    if (pauseForSelection()) return;
    const viewport = viewportRef.current;
    if (viewport && Math.abs(event.deltaX) > Math.abs(event.deltaY)
      && canNestedViewportScrollX(viewport, event.target, event.deltaX)) {
      return;
    }
    if (viewport && canNestedViewportScroll(viewport, event.target, event.deltaY)) {
      wheelScrollStartRef.current = null;
      resumeFollowOnScrollRef.current = false;
      setFollowIntent(false);
      suppressProgrammaticFollowRef.current = true;
      interruptRestore();
      // Let the nested viewport and the primitive receive native input. Do not
      // write the outer position; at a nested edge normal scroll chaining and
      // the outer wheel path below take over on the next wheel movement.
      return;
    }
    if (event.deltaY < 0) {
      wheelScrollStartRef.current = null;
      setFollowIntent(false);
      resumeFollowOnScrollRef.current = false;
      return;
    }
    if (event.deltaY > 0) {
      const wasFollowing = followIntentRef.current && !suppressProgrammaticFollowRef.current;
      if (!wasFollowing) {
        // Passive wheel handlers can run after the compositor has moved the
        // viewport. Compare against the last scroll event, not that new value.
        wheelScrollStartRef.current = lastScrollTopRef.current ?? viewport?.scrollTop ?? null;
        // Keep the primitive in reading mode too. Its free-scrolling mode can
        // resume following when a resize sees the content edge before the
        // native wheel movement, even while the turn spacer is still visible.
        if (!suppressProgrammaticFollowRef.current) preserveHistoryPosition();
        event.stopPropagation();
        return;
      }
      suppressProgrammaticFollowRef.current = false;
      // The primitive excludes the turn spacer and publishes its state on a
      // later frame. Its metadata may preserve existing follow intent during
      // a streamed resize, but cannot establish it while reading a turn.
      if (viewport && (isNearBottom(viewport) || (wasFollowing
        && !viewport.dataset.scrollable?.split(' ').includes('end')))) {
        setFollowIntent(true);
        interruptRestore();
        // macOS rubber-band scrolling reports scrollTop past the bottom edge;
        // writing scrollTop on those wheel events cancels the native bounce.
        // Only jump while real distance remains (e.g. streamed output grew).
        if (distanceToBottom(viewport) > 0.5) {
          scrollToEnd();
        }
        event.stopPropagation();
      }
    }
  }, [interruptRestore, pauseForSelection, preserveHistoryPosition, scrollToEnd, setFollowIntent]);

  useLayoutEffect(() => () => {
    cancelRestore();
    restoredAnchorRef.current = false;
  }, [cancelRestore]);

  const commitMessageLayout = useCallback(() => {
    if (pauseForSelection()) return;
    followFilledTurn();
    stabilizeAnchoredTurn({ adjustSpacer: true });
    // A throttled child can commit without changing children/followKey here.
    // Use the recorded user intent, not geometry after the text has grown.
    const viewport = viewportRef.current;
    if (positionReady && viewport && followIntentRef.current && !suppressProgrammaticFollowRef.current
      && distanceToBottom(viewport) > 0.5) {
      // Layout compensation must finish before paint, even while a submission
      // transition has temporarily enabled native smooth scrolling. Checking
      // geometry also makes child and parent commits share one correction.
      smoothFollowInFlightRef.current = false;
      scrollToEnd({ behavior: 'instant' });
    }
  }, [followFilledTurn, pauseForSelection, positionReady, scrollToEnd, stabilizeAnchoredTurn]);

  useLayoutEffect(() => {
    const currentAnchorIds = new Set<string>();
    for (const [index, child] of childItems.entries()) {
      if (!wantsScrollAnchor(child)) continue;
      const id = messageItemId(child, index);
      if (!observedAnchorItemsRef.current.has(id) && turnAnchorKey === undefined) setScrollMode('anchored');
      currentAnchorIds.add(id);
    }
    observedAnchorItemsRef.current = currentAnchorIds;
    // data-scrollable is published by the primitive on a later frame. It can
    // describe the previous layout during a burst of Markdown updates.
    commitMessageLayout();
  }, [children, followKey, commitMessageLayout, setScrollMode, turnAnchorKey]);

  const lastVisibleNodeRef = useRef<MessageScrollerVisibleNode | null>(null);
  const lastVisibleRowIndexRef = useRef(0);
  const visibleNodeFrameRef = useRef<number | null>(null);
  const reportVisibleNode = useCallback(() => {
    if (!onVisibleNodeChange) return;
    const scrollport = viewportRef.current;
    const content = contentRef.current;
    if (!scrollport || !content) return;
    const rows = content.children;
    if (rows.length === 0) return;
    const viewportRect = scrollport.getBoundingClientRect();
    const probeOffset = Math.min(48, Math.max(12, viewportRect.height * 0.1));
    const probeTop = viewportRect.top + probeOffset;
    let startIndex = Math.min(Math.max(0, lastVisibleRowIndexRef.current), rows.length - 1);
    while (startIndex > 0) {
      const candidate = rows[startIndex];
      if (!candidate.hasAttribute('data-message-id')) {
        startIndex -= 1;
        continue;
      }
      const rect = candidate.getBoundingClientRect();
      if (rect.height === 0 || rect.bottom > viewportRect.top) {
        startIndex -= 1;
      } else {
        break;
      }
    }
    let matchedKey: string | null = null;
    let matchedIndex = startIndex;
    let firstVisibleKey: string | null = null;
    let firstVisibleIndex = startIndex;
    for (let index = startIndex; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row.hasAttribute('data-message-id')) continue;
      const rect = row.getBoundingClientRect();
      if (rect.height === 0 || rect.bottom <= viewportRect.top) continue;
      const nodeKey = row.querySelector<HTMLElement>('[data-ai-node-key]')?.dataset.aiNodeKey;
      if (!nodeKey) continue;
      if (firstVisibleKey === null) {
        firstVisibleKey = nodeKey;
        firstVisibleIndex = index;
      }
      if (rect.bottom > probeTop) {
        matchedKey = nodeKey;
        matchedIndex = index;
        break;
      }
    }
    const nodeKey = matchedKey ?? firstVisibleKey;
    if (!nodeKey) return;
    lastVisibleRowIndexRef.current = matchedKey !== null ? matchedIndex : firstVisibleIndex;
    const next: MessageScrollerVisibleNode = {
      nodeKey,
      atBottom: isNearBottom(scrollport),
    };
    const previous = lastVisibleNodeRef.current;
    if (previous && previous.nodeKey === next.nodeKey && previous.atBottom === next.atBottom) {
      return;
    }
    lastVisibleNodeRef.current = next;
    onVisibleNodeChange(next);
  }, [onVisibleNodeChange]);

  const reportVisibleNodeRef = useRef(reportVisibleNode);
  useLayoutEffect(() => {
    reportVisibleNodeRef.current = reportVisibleNode;
  }, [reportVisibleNode]);

  const cancelVisibleNodeReport = useCallback(() => {
    if (visibleNodeFrameRef.current !== null) {
      cancelAnimationFrame(visibleNodeFrameRef.current);
      visibleNodeFrameRef.current = null;
    }
  }, []);

  const scheduleVisibleNodeReport = useCallback(() => {
    if (!onVisibleNodeChange) return;
    if (visibleNodeFrameRef.current !== null) return;
    visibleNodeFrameRef.current = requestAnimationFrame(() => {
      visibleNodeFrameRef.current = null;
      reportVisibleNodeRef.current();
    });
  }, [onVisibleNodeChange]);

  useEffect(() => cancelVisibleNodeReport, [cancelVisibleNodeReport]);

  useEffect(() => {
    if (!onVisibleNodeChange) {
      cancelVisibleNodeReport();
    }
  }, [cancelVisibleNodeReport, onVisibleNodeChange]);

  useImperativeHandle(scrollerRef, () => ({
    scrollToItem(itemId, options) {
      const content = contentRef.current;
      if (!content) return false;
      const targetRow = Array.from(content.children).find(
        (row): row is HTMLElement => row instanceof HTMLElement && row.dataset.messageId === itemId,
      );
      if (!targetRow) return false;
      if (hasTranscriptSelection()) window.getSelection()?.removeAllRanges();
      selectionPausedRef.current = false;
      interruptRestore();
      smoothFollowInFlightRef.current = false;
      wheelScrollStartRef.current = null;
      pointerScrollStartRef.current = null;
      resumeFollowOnScrollRef.current = false;
      setFollowIntent(false);
      suppressProgrammaticFollowRef.current = true;
      const prefersReduced = typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const behavior = prefersReduced ? 'instant' : (options?.behavior ?? 'smooth');
      programmaticJumpUntilRef.current = performance.now() + (behavior === 'smooth' ? 650 : 120);
      scrollToMessage(itemId, { align: 'start', behavior });
      return true;
    },
  }), [hasTranscriptSelection, interruptRestore, scrollToMessage, setFollowIntent]);

  const lastAnchorRowIndexRef = useRef(0);
  const readAnchor = useCallback(() => {
    scheduleVisibleNodeReport();
    const scrollport = viewportRef.current;
    if (!scrollport) return;
    const content = contentRef.current;
    if (!content || !onAnchorChange) return;
    const rows = content.children;
    if (rows.length === 0) return;
    const viewportTop = scrollport.getBoundingClientRect().top;
    // Collapsed rows have zero rectangles between visible rows, so their
    // boundaries cannot participate in a binary search by screen position.
    // Start near the last matched row to stay O(1) during smooth scrolling.
    let startIndex = Math.min(Math.max(0, lastAnchorRowIndexRef.current), rows.length - 1);
    while (startIndex > 0) {
      const candidate = rows[startIndex];
      if (!candidate.hasAttribute('data-message-id')) {
        startIndex -= 1;
        continue;
      }
      const rect = candidate.getBoundingClientRect();
      if (rect.height === 0 || rect.bottom > viewportTop) {
        startIndex -= 1;
      } else {
        break;
      }
    }
    for (let index = startIndex; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row.hasAttribute('data-message-id')) continue;
      const rect = row.getBoundingClientRect();
      if (rect.height === 0 || rect.bottom <= viewportTop) continue;
      const nodeKey = row.querySelector<HTMLElement>('[data-ai-node-key]')?.dataset.aiNodeKey;
      if (!nodeKey) continue;
      lastAnchorRowIndexRef.current = index;
      onAnchorChange({
        nodeKey, offset: rect.top - viewportTop, scrollTop: scrollport.scrollTop,
        atBottom: followIntentRef.current && !suppressProgrammaticFollowRef.current && isNearBottom(scrollport),
      });
      break;
    }
  }, [onAnchorChange, scheduleVisibleNodeReport]);

  useEffect(() => {
    if (!positionReady || !onVisibleNodeChange) return;
    scheduleVisibleNodeReport();
  }, [children, followKey, onVisibleNodeChange, positionReady, scheduleVisibleNodeReport]);

  useLayoutEffect(() => {
    const scrollport = viewportRef.current;
    const content = contentRef.current;
    if (restoredAnchorRef.current || !scrollport || !content) return;
    const nodes = content.querySelectorAll<HTMLElement>('[data-ai-node-key]');
    if (initialAnchor && !nodes.length) return;
    const node = initialAnchor
      ? [...nodes].find((candidate) => candidate.dataset.aiNodeKey === initialAnchor.nodeKey)
      : undefined;
    const item = node?.closest<HTMLElement>('[data-slot="message-scroller-item"]');
    let restoreAnchor: () => void;
    if (!initialAnchor) {
      // Let the primitive own the anchored-to-message mode and transition to
      // following-bottom as the response fills the viewport. scrollToMessage
      // would instead enter its detached, permanent jump mode.
      restoreAnchor = turnAnchorKey && !restoreToEnd
        ? () => {}
        : () => { scrollToEnd(); };
    } else if (item?.dataset.messageId) {
      const messageId = item.dataset.messageId;
      const paddingTop = Number.parseFloat(getComputedStyle(content).paddingBlockStart) || 0;
      const options = { align: 'start' as const, scrollMargin: initialAnchor.offset - paddingTop };
      restoreAnchor = () => {
        scrollToMessage(messageId, options);
        // A jump can add a spacer to align a message beyond the natural end.
        // Restoring a shorter/reflowed transcript must clamp to its real end.
        const spacer = content.querySelector<HTMLElement>('[data-message-scroller-spacer]');
        // Legacy anchors without atBottom may still represent a live edge.
        // An explicit false preserves a top-aligned turn when it is reopened.
        if (initialAnchor.atBottom !== false && ((spacer && !spacer.hidden) || isNearBottom(scrollport))) {
          scrollToEnd();
        }
      };
    } else {
      restoreAnchor = () => {
        scrollToStart();
        scrollport.scrollTop = initialAnchor.scrollTop;
      };
    }
    restoreAnchor();
    // Reveal after the primitive's initial layout and scroll position settle.
    restoreFrameRef.current = requestAnimationFrame(() => {
      restoreFrameRef.current = requestAnimationFrame(() => {
        restoreFrameRef.current = null;
        restoreAnchor();
        setPositionReady(true);
      });
    });
    // Saved positions are restored once on mount. Prepending and streaming
    // remain owned by MessageScroller, without replaying saved scroll events.
    restoredAnchorRef.current = true;
  }, [children, initialAnchor, restoreToEnd, scrollToEnd, scrollToMessage, scrollToStart, turnAnchorKey]);

  return (
    <ScrollAreaPrimitive.Root
      data-slot="scroll-area"
      className={cn(
        'group/scroll-area relative isolate flex size-full min-h-0 min-w-0 flex-col overflow-hidden',
        className,
      )}
    >
      <MessageScrollerPrimitive
        className={cn(
          'size-full min-h-0 flex-1 [@media(hover:hover)]:hover:[&>[data-slot=scroll-area-scrollbar]]:opacity-100 [@media(hover:hover)]:hover:[&>[data-slot=scroll-area-scrollbar]]:duration-200 [@media(hover:hover)]:hover:[&>[data-slot=scroll-area-scrollbar]]:delay-0 [@media(hover:hover)]:has-[>[data-message-scroller-viewport]:focus-visible]:[&>[data-slot=scroll-area-scrollbar]]:opacity-100 [@media(hover:hover)]:has-[>[data-message-scroller-viewport]:focus-visible]:[&>[data-slot=scroll-area-scrollbar]]:duration-200 [@media(hover:hover)]:has-[>[data-message-scroller-viewport]:focus-visible]:[&>[data-slot=scroll-area-scrollbar]]:delay-0',
          !positionReady && 'invisible',
        )}
        data-follow-key={followKey}
        data-following={following}
        data-scroll-mode={scrollMode}
        role="log"
        aria-label={ariaLabel}
        onPointerDownCapture={handlePointerDown}
      >
        {/* Overflow already clips the viewport. A second paint-containment clip
            can leave newly exposed WebKit scroll tiles unpainted after updates.
            Hide the native track with Base UI ScrollArea so the overlay
            scrollbar never consumes layout width or shifts transcript alignment. */}
        <ScrollAreaPrimitive.Viewport
          role="region"
          tabIndex={0}
          style={{ overflow: 'hidden scroll' }}
          render={
            <MessageScrollerViewport
              className="flex flex-col overscroll-none contain-none [overflow-anchor:none] [scrollbar-gutter:auto]"
              ref={viewportRef}
              onScrollCapture={handleScrollCapture}
              onScroll={readAnchor}
              onWheelCapture={handleWheelCapture}
              onWheel={interruptRestore}
              onTouchMove={() => {
                programmaticJumpUntilRef.current = 0;
                setFollowIntent(false);
                resumeFollowOnScrollRef.current = false;
                suppressProgrammaticFollowRef.current = false;
                interruptRestore();
              }}
              onKeyDown={(event) => {
                if (modeRef.current === 'anchored' && ['ArrowDown', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp', 'Enter', ' '].includes(event.key)) {
                  setFollowIntent(false);
                }
                if (event.target === event.currentTarget) {
                  const viewport = viewportRef.current;
                  if (['ArrowDown', 'End', 'PageDown', ' '].includes(event.key)) {
                    if (event.key === ' ' && event.shiftKey) {
                      setFollowIntent(false);
                      resumeFollowOnScrollRef.current = false;
                      interruptRestore();
                      return;
                    }
                    suppressProgrammaticFollowRef.current = false;
                    const spacer = contentRef.current?.querySelector<HTMLElement>('[data-message-scroller-spacer]');
                    resumeFollowOnScrollRef.current = !spacer || Boolean(spacer.hidden) || getComputedStyle(spacer).display === 'none';
                    if (event.key === 'End' || (viewport && isNearBottom(viewport) && resumeFollowOnScrollRef.current)) {
                      setFollowIntent(true);
                      resumeFollowOnScrollRef.current = false;
                      scrollToEnd();
                    }
                  } else if (['ArrowUp', 'Home', 'PageUp'].includes(event.key)) {
                    setFollowIntent(false);
                    resumeFollowOnScrollRef.current = false;
                  }
                }
                interruptRestore();
              }}
            />
          }
        >
          {/* The primitive detects prepends from its first content child. Keep
              history controls in the viewport, outside the message sequence. */}
          {header && <div className="shrink-0 pt-5" onClickCapture={preserveHistoryPosition}>{header}</div>}
          <ScrollAreaPrimitive.Content
            role="log"
            style={{ minWidth: 0 }}
            render={
              <MessageScrollerContent
                ref={contentRef}
                spacerClassName={needsTurnSpacer ? undefined : 'hidden'}
                onClickCapture={handleContentClickCapture}
                className={cn('min-h-0 grow shrink-0 gap-4 px-3 py-4', contentClassName)}
              />
            }
          >
            <MessageLayoutContext.Provider value={commitMessageLayout}>
              {messageItems}
            </MessageLayoutContext.Provider>
          </ScrollAreaPrimitive.Content>
        </ScrollAreaPrimitive.Viewport>
        <ScrollBar size="default" className={longTranscriptScrollbarClassName} />
        <Tooltip>
          <TooltipTrigger render={<MessageScrollerButton
            className={cn(
              'group/latest-message',
              !hasNewer && 'data-[active=false]:hidden',
              !hasNewer && atBottom && 'hidden',
              hasNewer && 'pointer-events-auto scale-100 opacity-100 translate-y-0',
            )}
            aria-label={t('ai.scrollToLatest')}
            onClick={(event) => {
              event.preventDefault();
              event.currentTarget.blur();
              transitionToLatest();
            }}
          />}>
            {generating ? (
              <span className="ai-scroll-loading inline-flex size-5 items-center justify-center gap-[3px] group-hover/latest-message:hidden" aria-hidden="true">
                <span /><span /><span />
              </span>
            ) : null}
            <ArrowDownIcon className={generating ? 'hidden group-hover/latest-message:block' : undefined} />
          </TooltipTrigger>
          <TooltipContent>{t('ai.scrollToLatest')}</TooltipContent>
        </Tooltip>
      </MessageScrollerPrimitive>
    </ScrollAreaPrimitive.Root>
  );
};

export const Message: React.FC<{
  role: 'user' | 'assistant';
  children: React.ReactNode;
}> = ({ role, children }) => {
  const { t } = useI18n();
  return (
    <MessagePrimitive
      align={role === 'user' ? 'end' : 'start'}
      className={cn('ai-message flex w-full min-w-0 max-w-full', `ai-message-${role}`)}
      role="article"
      aria-label={role === 'user' ? t('ai.message.user') : t('ai.message.assistant')}
    >
      <MessageContent className={cn('ai-message-content min-w-0 max-w-full gap-1.5', role === 'user' && 'items-end')}>
        {children}
      </MessageContent>
    </MessagePrimitive>
  );
};

export const Bubble: React.FC<{
  role: 'user' | 'assistant';
  children: React.ReactNode;
  className?: string;
}> = ({ role, children, className }) => (
  <BubblePrimitive
    align={role === 'user' ? 'end' : 'start'}
    variant={role === 'user' ? 'secondary' : 'ghost'}
    className={cn(
        'ai-message-bubble min-w-0 max-w-full',
      `ai-message-bubble-${role}`,
      role === 'user'
        ? 'max-w-[82%]'
        : 'w-full max-w-full',
      className,
    )}
  >
    <BubbleContent
      className={cn(
        'ai-message-bubble-content min-w-0 max-w-full',
        role === 'user'
          ? 'max-w-full overflow-visible px-4 py-2.5 whitespace-pre-wrap [overflow-wrap:anywhere]'
          : 'block w-full overflow-visible p-0',
      )}
    >
      {children}
    </BubbleContent>
  </BubblePrimitive>
);

export const Marker: React.FC<{
  children: React.ReactNode;
  variant?: React.ComponentProps<typeof MarkerPrimitive>['variant'];
}> = ({ children, variant = 'default' }) => (
  <MarkerPrimitive variant={variant}>
    <MarkerContent className={cn('ai-flow-marker min-w-0 [overflow-wrap:anywhere]', variant === 'default' && 'w-full')}>
      {children}
    </MarkerContent>
  </MarkerPrimitive>
);

const messageTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function formatMessageTime(timestamp: string, locale: string): string | null {
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return null;
  let formatter = messageTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale || undefined, { hour: '2-digit', minute: '2-digit' });
    messageTimeFormatters.set(locale, formatter);
  }
  return formatter.format(parsed);
}

export const MessageActions: React.FC<{
  text: string;
  align: 'start' | 'end';
  timestamp?: string;
  className?: string;
  actionClassName?: string;
  children?: React.ReactNode;
  reveal?: 'hover' | 'always';
}> = ({ text, align, timestamp, className, actionClassName, children, reveal = 'hover' }) => {
  const { locale, t } = useI18n();
  const { copied, copy } = useCopyFeedback();

  const time = timestamp === undefined ? null : formatMessageTime(timestamp, locale);

  return (
    <div
      className={cn(
        'ai-message-actions isolate flex h-6 items-center gap-1',
        align === 'end' && 'justify-end',
        className,
      )}
      data-align={align}
      data-actions-reveal={reveal}
    >
      {align === 'end' && time && <time className="mr-1 whitespace-nowrap px-0.5" dateTime={timestamp}>{time}</time>}
      {text && <Tooltip>
        <TooltipTrigger
          render={(
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={cn('ai-message-action grid size-6 place-items-center p-0', actionClassName)}
              aria-label={copied ? t('common.copied') : t('common.copy')}
              onClick={() => { void copy(text); }}
            />
          )}
        >
          {copied ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
        </TooltipTrigger>
        <TooltipContent>{copied ? t('common.copied') : t('common.copy')}</TooltipContent>
      </Tooltip>}
      {children}
      {align === 'start' && time && <time className="ml-1 whitespace-nowrap px-0.5" dateTime={timestamp}>{time}</time>}
      <span className="sr-only" aria-live="polite">
        {copied ? t('common.copied') : ''}
      </span>
    </div>
  );
};
