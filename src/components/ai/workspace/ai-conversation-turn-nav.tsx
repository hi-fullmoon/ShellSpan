import { Fragment, memo, useCallback, useEffect, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { useDismissOnSurfaceHide, useSurfaceVisible } from '@/components/ui/surface-visibility';
import { useI18n } from '@/hooks/useI18n';
import type { AiConversationTurnSummary } from '@/lib/ai/conversation-turns';
import { cn } from '@/lib/utils';

export interface AiConversationTurnNavProps {
  readonly turns: readonly AiConversationTurnSummary[];
  readonly activeTurnIndex: number;
  readonly onSelectTurn: (turn: AiConversationTurnSummary) => void;
}

const PREVIEW_CLOSE_DELAY_MS = 120;

const turnTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function formatTurnTime(timestamp: string, locale: string): string | null {
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return null;
  let formatter = turnTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale || undefined, {
      hour: '2-digit',
      minute: '2-digit',
    });
    turnTimeFormatters.set(locale, formatter);
  }
  return formatter.format(parsed);
}

function isSeparatorBreakableChar(char: string): boolean {
  return char !== '' && !/\s/.test(char) && char !== '/' && char !== '\\';
}

function renderWrappablePreviewText(text: string): React.ReactNode {
  if (!text.includes('/') && !text.includes('\\')) return text;
  const segments: string[] = [];
  let start = 0;
  for (let index = 1; index < text.length - 1; index += 1) {
    const ch = text[index];
    if (
      (ch === '/' || ch === '\\')
      && isSeparatorBreakableChar(text[index - 1])
      && isSeparatorBreakableChar(text[index + 1])
    ) {
      segments.push(text.slice(start, index + 1));
      start = index + 1;
    }
  }
  if (segments.length === 0) return text;
  segments.push(text.slice(start));
  return segments.map((segment, index) => (
    <Fragment key={index}>
      {index > 0 && <wbr />}
      {segment}
    </Fragment>
  ));
}

interface PreviewTarget {
  readonly nodeKey: string;
  readonly anchor: HTMLButtonElement;
}

export const AiConversationTurnNav = memo(function AiConversationTurnNav({
  turns,
  activeTurnIndex,
  onSelectTurn,
}: AiConversationTurnNavProps): React.ReactNode {
  const { t, locale } = useI18n();
  const surfaceVisible = useSurfaceVisible();
  const railRef = useRef<HTMLElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const dotRefs = useRef(new Map<string, HTMLButtonElement>());
  const isPointerInRailRef = useRef(false);
  const isPointerInPopoverRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  const [canScrollUp, setCanScrollUp] = useState(false);
  const [canScrollDown, setCanScrollDown] = useState(false);

  const cancelScheduledClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const hasInteractiveFocus = useCallback((): boolean => {
    const active = document.activeElement;
    if (!active) return false;
    return Boolean(railRef.current?.contains(active) || popoverRef.current?.contains(active));
  }, []);

  const closePreviewNow = useCallback(() => {
    cancelScheduledClose();
    isPointerInPopoverRef.current = false;
    setPreview(null);
  }, [cancelScheduledClose]);

  const scheduleClose = useCallback(() => {
    cancelScheduledClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (isPointerInRailRef.current || isPointerInPopoverRef.current || hasInteractiveFocus()) {
        return;
      }
      setPreview(null);
    }, PREVIEW_CLOSE_DELAY_MS);
  }, [cancelScheduledClose, hasInteractiveFocus]);

  useEffect(() => () => {
    cancelScheduledClose();
  }, [cancelScheduledClose]);

  const hasEnoughTurns = turns.length >= 2;

  const previewTurn = hasEnoughTurns && preview
    ? turns.find((turn) => turn.nodeKey === preview.nodeKey) ?? null
    : null;

  // Reset controlled Popover open state before unmounting or when the target disappears.
  if (preview && (!hasEnoughTurns || !surfaceVisible || !previewTurn)) {
    setPreview(null);
  }

  // Dismiss the preview card if the rail becomes hidden by the narrow container query.
  useEffect(() => {
    const rail = railRef.current;
    if (!rail || typeof ResizeObserver === 'undefined') return;
    const updateScrollFades = (): void => {
      if (rail.clientWidth === 0 || rail.clientHeight === 0) {
        isPointerInRailRef.current = false;
        closePreviewNow();
        setCanScrollUp(false);
        setCanScrollDown(false);
        return;
      }
      const overflow = rail.scrollHeight - rail.clientHeight > 2;
      setCanScrollUp(overflow && rail.scrollTop > 2);
      setCanScrollDown(overflow && rail.scrollTop + rail.clientHeight < rail.scrollHeight - 2);
    };
    updateScrollFades();
    const observer = new ResizeObserver(updateScrollFades);
    observer.observe(rail);
    rail.addEventListener('scroll', updateScrollFades, { passive: true });
    return () => {
      observer.disconnect();
      rail.removeEventListener('scroll', updateScrollFades);
    };
  }, [turns.length, closePreviewNow]);

  const clampedActiveIndex = hasEnoughTurns ? Math.max(0, Math.min(activeTurnIndex, turns.length - 1)) : 0;
  const activeTurnNodeKey = hasEnoughTurns ? turns[clampedActiveIndex]?.nodeKey ?? null : null;

  // Keep the active dot visible when long conversations overflow the rail's max height.
  useEffect(() => {
    if (!activeTurnNodeKey) return;
    const rail = railRef.current;
    const button = dotRefs.current.get(activeTurnNodeKey);
    if (!rail || !button || button.offsetParent === null) return;
    const buttonTop = button.offsetTop;
    const buttonBottom = buttonTop + button.offsetHeight;
    if (buttonTop < rail.scrollTop) {
      rail.scrollTop = Math.max(0, buttonTop - 4);
    } else if (buttonBottom > rail.scrollTop + rail.clientHeight) {
      rail.scrollTop = buttonBottom - rail.clientHeight + 4;
    }
  }, [activeTurnNodeKey]);

  const handleOpenChange = useCallback((
    nextOpen: boolean,
    eventDetails?: { readonly reason?: string; readonly event?: Event; readonly cancel?: () => void },
  ) => {
    if (!nextOpen) {
      const target = eventDetails?.event?.target;
      if (
        eventDetails?.reason === 'outside-press'
        && target instanceof Node
        && railRef.current?.contains(target)
      ) {
        eventDetails.cancel?.();
        return;
      }
      closePreviewNow();
    }
  }, [closePreviewNow]);

  const isPopoverOpen = Boolean(surfaceVisible && hasEnoughTurns && previewTurn && preview?.anchor);
  const dismissProps = useDismissOnSurfaceHide({
    open: isPopoverOpen,
    onOpenChange: handleOpenChange,
  });

  useEffect(() => {
    if (!surfaceVisible || !hasEnoughTurns) {
      isPointerInRailRef.current = false;
    }
    if (!isPopoverOpen) {
      cancelScheduledClose();
      isPointerInPopoverRef.current = false;
    }
  }, [surfaceVisible, hasEnoughTurns, isPopoverOpen, cancelScheduledClose]);

  if (!hasEnoughTurns) return null;

  const resolvePromptLabel = (turn: AiConversationTurnSummary): string => {
    if (turn.promptText) return turn.promptText;
    if (turn.imageCount > 0) {
      return t('ai.workspace.turnNav.imagePrompt', { count: turn.imageCount });
    }
    return t('ai.workspace.turnNav.untitledPrompt', { index: turn.index + 1 });
  };

  const resolveReplySnippet = (turn: AiConversationTurnSummary): string => {
    if (turn.replyPreview) return turn.replyPreview;
    if (turn.status === 'streaming') return t('ai.workspace.turnNav.replyStreaming');
    if (turn.status === 'failed') return turn.errorText || t('ai.workspace.turnNav.replyFailed');
    if (turn.status === 'cancelled') return t('ai.workspace.turnNav.replyCancelled');
    return t('ai.workspace.turnNav.replyPending');
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowDown') {
      nextIndex = Math.min(turns.length - 1, index + 1);
    } else if (event.key === 'ArrowUp') {
      nextIndex = Math.max(0, index - 1);
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = turns.length - 1;
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closePreviewNow();
      return;
    }
    if (nextIndex === null || nextIndex === index) return;
    event.preventDefault();
    const nextTurn = turns[nextIndex];
    const nextButton = nextTurn ? dotRefs.current.get(nextTurn.nodeKey) : undefined;
    if (nextTurn && nextButton) {
      cancelScheduledClose();
      nextButton.focus();
      setPreview({ nodeKey: nextTurn.nodeKey, anchor: nextButton });
    }
  };

  const previewTime = previewTurn ? formatTurnTime(previewTurn.timestamp, locale) : null;
  const previewPromptLabel = previewTurn ? resolvePromptLabel(previewTurn) : null;

  return (
    <>
      <nav
        ref={railRef}
        data-slot="ai-turn-nav"
        data-fade-top={canScrollUp || undefined}
        data-fade-bottom={canScrollDown || undefined}
        aria-label={t('ai.workspace.turnNav.label')}
        className={cn(
          'ai-turn-nav pointer-events-auto absolute left-2.5 top-1/2 z-10 hidden max-h-[min(60%,360px)] -translate-y-1/2 flex-col items-center gap-0.5 overflow-y-auto py-1',
          '@min-[720px]/ai-conversation:flex',
        )}
        onPointerEnter={() => {
          isPointerInRailRef.current = true;
          cancelScheduledClose();
        }}
        onPointerLeave={() => {
          isPointerInRailRef.current = false;
          if (!hasInteractiveFocus() && !isPointerInPopoverRef.current) {
            scheduleClose();
          }
        }}
        onBlur={(event) => {
          const nextTarget = event.relatedTarget;
          if (
            nextTarget instanceof Node
            && (event.currentTarget.contains(nextTarget) || popoverRef.current?.contains(nextTarget))
          ) {
            return;
          }
          if (isPointerInRailRef.current || isPointerInPopoverRef.current) {
            return;
          }
          closePreviewNow();
        }}
      >
        {turns.map((turn, index) => {
          const isActive = index === clampedActiveIndex;
          const isPreviewed = previewTurn?.nodeKey === turn.nodeKey;
          const promptLabel = resolvePromptLabel(turn);
          return (
            <button
              key={turn.nodeKey}
              ref={(element) => {
                if (element) {
                  dotRefs.current.set(turn.nodeKey, element);
                } else {
                  dotRefs.current.delete(turn.nodeKey);
                }
              }}
              type="button"
              data-slot="ai-turn-nav-dot"
              data-turn-index={index}
              data-active={isActive || undefined}
              data-previewed={isPreviewed || undefined}
              aria-current={isActive ? 'location' : undefined}
              aria-label={t('ai.workspace.turnNav.itemLabel', {
                current: index + 1,
                total: turns.length,
                prompt: promptLabel,
              })}
              className="group/turn-dot relative flex h-3.5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onPointerEnter={(event) => {
                isPointerInRailRef.current = true;
                cancelScheduledClose();
                setPreview({ nodeKey: turn.nodeKey, anchor: event.currentTarget });
              }}
              onFocus={(event) => {
                cancelScheduledClose();
                setPreview({ nodeKey: turn.nodeKey, anchor: event.currentTarget });
              }}
              onKeyDown={(event) => handleKeyDown(event, index)}
              onClick={(event) => {
                // Release pointer-triggered focus so moving the mouse off the rail
                // dismisses the preview card instead of keeping it pinned.
                if (event.detail > 0) {
                  event.currentTarget.blur();
                }
                onSelectTurn(turn);
              }}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'ai-turn-nav-indicator block rounded-full transition-[background-color,transform] duration-150',
                  isActive
                    ? 'size-1.5 scale-110 bg-foreground'
                    : isPreviewed
                      ? 'size-1.5 bg-foreground/70'
                      : 'size-1.5 bg-muted-foreground/35 group-hover/turn-dot:bg-foreground/70',
                )}
              />
            </button>
          );
        })}
      </nav>

      <Popover.Root open={isPopoverOpen} {...dismissProps} modal={false}>
        {surfaceVisible && previewTurn && preview?.anchor && previewPromptLabel && (
          <Popover.Portal>
            <Popover.Positioner
              anchor={preview.anchor}
              side="right"
              align="center"
              sideOffset={10}
              collisionPadding={12}
              className="z-50"
            >
              <Popover.Popup
                ref={popoverRef}
                data-slot="ai-turn-nav-popover"
                initialFocus={false}
                finalFocus={false}
                className="ai-turn-nav-popover w-[264px] max-w-[calc(100vw-48px)] rounded-xl border border-border/80 bg-popover p-1 text-left text-popover-foreground outline-none"
                onPointerEnter={() => {
                  isPointerInPopoverRef.current = true;
                  cancelScheduledClose();
                }}
                onPointerLeave={() => {
                  isPointerInPopoverRef.current = false;
                  if (!hasInteractiveFocus() && !isPointerInRailRef.current) {
                    scheduleClose();
                  }
                }}
                onBlur={(event) => {
                  const nextTarget = event.relatedTarget;
                  if (
                    nextTarget instanceof Node
                    && (event.currentTarget.contains(nextTarget) || railRef.current?.contains(nextTarget))
                  ) {
                    return;
                  }
                  if (isPointerInRailRef.current || isPointerInPopoverRef.current) {
                    return;
                  }
                  closePreviewNow();
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    closePreviewNow();
                  }
                }}
              >
                <button
                  type="button"
                  tabIndex={-1}
                  data-slot="ai-turn-nav-card"
                  aria-label={t('ai.workspace.turnNav.itemLabel', {
                    current: previewTurn.index + 1,
                    total: turns.length,
                    prompt: previewPromptLabel,
                  })}
                  className="block w-full cursor-pointer rounded-md px-2.5 py-1.5 text-left transition-colors duration-150 hover:bg-accent active:bg-foreground/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    closePreviewNow();
                    onSelectTurn(previewTurn);
                  }}
                >
                  <div
                    data-slot="ai-turn-nav-prompt"
                    className="line-clamp-2 text-[13px] font-semibold leading-[18px] text-foreground [overflow-wrap:anywhere]"
                  >
                    {renderWrappablePreviewText(previewPromptLabel)}
                  </div>
                  <p
                    data-slot="ai-turn-nav-reply"
                    className="mt-1 mb-0 line-clamp-3 text-xs leading-[18px] text-muted-foreground [overflow-wrap:anywhere]"
                  >
                    {renderWrappablePreviewText(resolveReplySnippet(previewTurn))}
                  </p>
                  <div className="mt-2 flex items-center justify-between gap-2 text-[11px] leading-4 text-muted-foreground tabular-nums">
                    <span data-slot="ai-turn-nav-position">
                      {t('ai.workspace.turnNav.position', {
                        current: previewTurn.index + 1,
                        total: turns.length,
                      })}
                    </span>
                    {previewTime && (
                      <time data-slot="ai-turn-nav-time" dateTime={previewTurn.timestamp}>
                        {previewTime}
                      </time>
                    )}
                  </div>
                </button>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        )}
      </Popover.Root>
    </>
  );
});
