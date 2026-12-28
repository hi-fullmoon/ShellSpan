import React, { useEffect, useMemo, useRef, useState, type WheelEvent as ReactWheelEvent } from 'react';
import {
  DndContext,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
  KeyboardSensor,
  type Modifier,
  closestCenter,
  useSensor,
  useSensors,
  DragOverlay,
} from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import { useTabBarEmptySpaceDoubleClick } from '@/hooks/useTabBarEmptySpaceDoubleClick';
import { getShortcutKeys } from '@/lib/shortcuts';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { CircleDotIcon, Link2Icon, LockIcon, Minimize2Icon, PinIcon, PlusIcon, RadioTowerIcon, XIcon } from 'lucide-react';
import { TrackpadSafePointerSensor } from '@/lib/trackpad-safe-pointer-sensor';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import type { TerminalSplitDirection } from './terminal-split';
import type { SessionStatus } from '@/types';
import '@/components/ui/session-tab-bar.css';
import { resolveTerminalTheme } from './registry/terminal-registry';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { isManagedSandboxSession } from '@/lib/terminal/sandbox-terminal';
import {
  DRAG_OVERLAY_CURSOR_GAP,
  escapeSessionTabAttr,
  ExitingSandboxTab,
  resolveTabSessionById,
  SandboxPopoverMenu,
  SandboxTabIcon,
  SandboxTabTooltipContent,
  syncAiPanelToSandboxSession,
  TerminalTabActionsMenu,
  TerminalTabCloseDialog,
  useExitingSandboxByKey,
  useSandboxTabPresentation,
  useTerminalTabCloseController,
  useTerminalTabDragEffects,
  useTerminalTabIndicators,
  useTerminalTabPointerFallback,
  type ActiveSandboxEntry,
  type TerminalPaneZoomState,
} from './tab-bar-shared';
import { RemotePortsPopoverMenu, useSessionHasRemotePorts } from './remote-ports-popover';

export type { TerminalPaneZoomState };
export const escapeAttrValue = escapeSessionTabAttr;

interface TerminalTabBarProps {
  sessions?: TerminalSession[];
  activeSessionId?: string | null;
  forceVisible?: boolean;
  hiddenInFocus?: boolean;
  activeGroup?: boolean;
  paneZoom?: TerminalPaneZoomState;
  onNewTabClick?: () => void;
  onSwitchTab?: () => void;
  onConfigureBroadcast?: () => void;
  canSplitTab?: (direction: TerminalSplitDirection) => boolean;
  onSplitTab?: (sessionId: string, direction: TerminalSplitDirection) => void;
  onArrangePanes?: (action: 'terminalZoomPane' | 'terminalEqualizePanes' | 'terminalSwapPane') => void;
  onUnsplit?: () => void;
  onTabContextMenu?: (session: TerminalSession, x: number, y: number) => void;
  onTabActivate?: (sessionId: string) => void;
  onTabDragMove?: (sessionId: string, x: number, y: number) => void;
  onTabDragEnd?: (sessionId: string, x: number, y: number) => boolean;
  onTabDragCancel?: () => void;
  onTabReorder?: (sessionId: string, insertIndex: number) => void;
  externalInsertIndex?: number | null;
}

export const sessionStatusDotClass = (status: SessionStatus): string => {
  switch (status) {
    case 'connected':
      return 'bg-app-success';
    case 'connecting':
      return 'bg-app-warning';
    case 'error':
      return 'bg-app-error';
    case 'disconnected':
    default:
      return 'bg-app-text-soft';
  }
};

interface TerminalAgentActiveIndicatorProps {
  label: string;
  className?: string;
}

export const TerminalAgentActiveIndicator: React.FC<TerminalAgentActiveIndicatorProps> = ({
  label,
  className,
}) => {
  const gradientId = React.useId();
  return (
    <span
      role="img"
      data-terminal-agent-active
      aria-label={label}
      className={cn(
        'flex size-4 shrink-0 items-center justify-center text-(--terminal-agent-glow)',
        className,
      )}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="none"
        className="size-3.5 shrink-0"
      >
        <defs>
          <linearGradient id={gradientId} x1="2" y1="2" x2="14" y2="14" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--terminal-agent-glow)" />
            <stop offset="100%" stopColor="var(--terminal-agent-glow-secondary)" />
          </linearGradient>
        </defs>
        <circle
          cx="8"
          cy="8"
          r="6.25"
          stroke="currentColor"
          strokeOpacity="0.2"
          strokeWidth="1.25"
        />
        <circle
          cx="8"
          cy="8"
          r="6.25"
          pathLength={100}
          stroke={`url(#${gradientId})`}
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeDasharray="34 66"
          className="terminal-agent-tab-orbit"
        />
        <path
          d="M8 4.2C8.45 6.8 9.2 7.55 11.8 8C9.2 8.45 8.45 9.2 8 11.8C7.55 9.2 6.8 8.45 4.2 8C6.8 7.55 7.55 6.8 8 4.2Z"
          fill={`url(#${gradientId})`}
          className="terminal-agent-tab-spark"
        />
      </svg>
    </span>
  );
};

interface SessionTabProps {
  session: TerminalSession;
  active: boolean;
  dragging?: boolean;
  dragPreview?: boolean;
  showDropIndicatorLeft?: boolean;
  showDropIndicatorRight?: boolean;
  onActivate: (sessionId: string) => void;
  onContextMenu: (session: TerminalSession, x: number, y: number) => void;
  onClose: (sessionId: string) => void;
  onTogglePin?: (sessionId: string) => void;
}

const SessionTab: React.FC<SessionTabProps> = ({
  session,
  active,
  dragging = false,
  dragPreview = false,
  showDropIndicatorLeft = false,
  showDropIndicatorRight = false,
  onActivate,
  onContextMenu,
  onClose,
  onTogglePin,
}) => {
  const { t } = useI18n();
  const colorScheme = useAppStore((state) => state.terminalColorScheme);
  const colorOverrides = useAppStore((state) => state.terminalColorOverrides);
  const sandboxPresentation = useSandboxTabPresentation(session);
  const {
    canCancel,
    hasAction,
    canUnpin,
    agentActiveInBackground,
    agentWaitingForUser,
    broadcastTarget,
  } = useTerminalTabIndicators(session, active);
  const linkedIndicator = sandboxPresentation.linkedToActiveAi;
  const terminalTheme = colorScheme === 'app' ? colorOverrides : resolveTerminalTheme(colorScheme, colorOverrides);
  const tab = (
    <div
      role="tab"
      tabIndex={0}
      aria-selected={active}
      aria-busy={session.pendingConnection || undefined}
      aria-label={session.readOnly ? `${session.title} · ${t('terminal.inputLock.label')}` : session.title}
      data-session-tab={session.sessionId}
      // Activate on pointerdown (like browser tabs) instead of click: dnd-kit
      // swallows the click after any drag, so a trackpad tap that jitters past
      // the sensor threshold would otherwise both start a drag and lose the
      // activation.
      onPointerDown={(e) => {
        if (e.button === 0) onActivate(session.sessionId);
      }}
      onMouseDown={(e) => {
        // Keep DOM focus on the active terminal textarea so clicking a tab
        // does not trigger an xterm blur -> rAF -> focus repaint cycle.
        if (e.button === 0) e.preventDefault();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        if (session.pendingConnection) return;
        onContextMenu(session, e.clientX, e.clientY);
      }}
      onKeyDown={(e) => {
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          e.preventDefault();
          if (!session.pendingConnection) {
            const rect = e.currentTarget.getBoundingClientRect();
            onContextMenu(session, rect.left, rect.bottom);
          }
          return;
        }
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onActivate(session.sessionId);
        }
      }}
      className={cn(
        'session-tab relative flex h-8 min-w-28 max-w-60 shrink-0 cursor-default items-center gap-1 rounded-t-md border-x border-transparent px-1.5 text-left text-xs outline-none transition-[background-color,color,opacity] select-none',
        dragPreview && 'session-tab-drag-preview',
        !dragPreview && (active
          ? 'border-(--terminal-tab-border) bg-app-surface text-app-text'
          : 'border-transparent bg-transparent text-app-text-soft hover:bg-accent hover:text-app-text'),
        dragging && !dragPreview && 'opacity-80',
      )}
      style={session.color ? {
        backgroundColor: `color-mix(in srgb, ${session.color} ${active ? 25 : 8}%, var(${active ? '--app-bg' : '--app-surface-muted'}))`,
      } : active && terminalTheme ? {
        backgroundColor: terminalTheme.background,
        color: terminalTheme.foreground,
      } : undefined}
    >
      {showDropIndicatorLeft && (
        <div
          data-drop-indicator="left"
          className="pointer-events-none absolute left-0 top-1/2 z-10 h-6 w-0.5 -translate-y-1/2 rounded-full bg-app-primary"
        />
      )}
      {showDropIndicatorRight && (
        <div
          data-drop-indicator="right"
          className="pointer-events-none absolute right-0 top-1/2 z-10 h-6 w-0.5 -translate-y-1/2 rounded-full bg-app-primary"
        />
      )}
      <div
        className={cn(
          'flex min-w-0 flex-1 items-center gap-1',
          hasAction && 'mr-6',
          sandboxPresentation.isSandbox && sandboxPresentation.visualState === 'disconnected' && 'opacity-65',
        )}
      >
        {session.pendingConnection ? (
          <Spinner className="size-3 shrink-0 text-app-warning" />
        ) : sandboxPresentation.isSandbox ? (
          <SandboxTabIcon visualState={sandboxPresentation.visualState} />
        ) : (
          <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full ring-1 ring-app-bg/60', sessionStatusDotClass(session.status))} />
        )}
        <span className="block flex-1 truncate text-left text-xs leading-none font-normal">{session.title}</span>
        {agentActiveInBackground && (session.pinned || session.pendingConnection) && (
          <TerminalAgentActiveIndicator label={t('terminal.agentLease.turnRunning')} />
        )}
        {agentWaitingForUser && (
          <span
            data-slot="terminal-agent-handoff-indicator"
            role="img"
            aria-label={t('terminal.agentLease.waitingForUserAction')}
            className="size-2 shrink-0 rounded-full bg-app-warning motion-safe:animate-pulse"
          />
        )}
        {session.readOnly && <span data-terminal-input-lock className="inline-flex shrink-0 items-center">
          <LockIcon aria-hidden="true" className="size-3" />
        </span>}
        {broadcastTarget && <span role="img" aria-label={t('terminal.broadcast.target')} className="inline-flex shrink-0 items-center text-app-warning">
          <RadioTowerIcon aria-hidden="true" className="size-3" />
        </span>}
        {session.recording?.active && <span role="img" aria-label={t('terminal.recording.active')} className="inline-flex shrink-0 items-center text-app-error motion-safe:animate-pulse">
          <CircleDotIcon aria-hidden="true" className="size-3" />
        </span>}
        {session.unreadCommand && <span role="img"
          aria-label={t(session.unreadCommand === 'failed' ? 'terminal.commandBlock.failed' : 'terminal.commandBlock.completed')}
          className={cn('size-2 shrink-0 rounded-full', session.unreadCommand === 'failed' ? 'bg-destructive' : 'bg-app-success')} />}
        {linkedIndicator && (session.pinned || session.pendingConnection) && (
          <span
            data-slot="sandbox-tab-linked"
            role="img"
            aria-label={t('terminal.sandbox.linkedToActiveAi')}
            className="flex size-4 shrink-0 items-center justify-center text-app-success"
          >
            <Link2Icon aria-hidden="true" className="size-3" />
          </span>
        )}
      </div>
    </div>
  );

  const renderedTab = sandboxPresentation.isSandbox && !dragPreview ? (
    <Tooltip disabled={dragging}>
      <TooltipTrigger render={tab} />
      <TooltipContent side="bottom" className="py-1.5">
        <SandboxTabTooltipContent title={session.title} presentation={sandboxPresentation} />
      </TooltipContent>
    </Tooltip>
  ) : tab;

  return (
    <>
      {renderedTab}
      {hasAction && (
        <button
          type="button"
          data-slot="session-tab-action"
          data-shortcut-action={active && !canUnpin ? 'closeTerminalTab' : undefined}
          aria-label={canCancel ? t('terminal.tab.cancelConnection') : t(canUnpin ? 'sessionTab.unpin' : 'sessionTab.close', { title: session.title })}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            if (canUnpin) onTogglePin?.(session.sessionId);
            else onClose(session.sessionId);
          }}
          className={cn(
            'session-tab-action group/close',
            !canUnpin && !canCancel && !linkedIndicator && !agentActiveInBackground && (dragging || !active)
              && 'invisible group-hover/session-tab-slot:visible group-focus-within/session-tab-slot:visible',
          )}
        >
          {canUnpin ? <PinIcon aria-hidden="true" className="size-3" strokeWidth={1.5} /> : (
            <>
              {agentActiveInBackground && !canCancel ? (
                <TerminalAgentActiveIndicator
                  label={t('terminal.agentLease.turnRunning')}
                  className="group-hover/close:hidden group-focus-visible/close:hidden"
                />
              ) : linkedIndicator && !canCancel && (
                <span
                  data-slot="sandbox-tab-linked"
                  role="img"
                  aria-label={t('terminal.sandbox.linkedToActiveAi')}
                  className="flex size-4 items-center justify-center text-app-success group-hover/close:hidden group-focus-visible/close:hidden"
                >
                  <Link2Icon aria-hidden="true" className="size-3" />
                </span>
              )}
              <XIcon aria-hidden="true" className={cn('size-3', (agentActiveInBackground || linkedIndicator) && !canCancel && 'hidden group-hover/close:block group-focus-visible/close:block')} strokeWidth={1.5} />
            </>
          )}
        </button>
      )}
    </>
  );
};

interface SortableTabProps {
  session: TerminalSession;
  active: boolean;
  onActivate: (sessionId: string) => void;
  onContextMenu: (session: TerminalSession, x: number, y: number) => void;
  onClose: (sessionId: string) => void;
  onTogglePin: (sessionId: string) => void;
  showDropIndicatorLeft?: boolean;
  showDropIndicatorRight?: boolean;
}

const SortableTab: React.FC<SortableTabProps> = ({
  session,
  active,
  onActivate,
  onContextMenu,
  onClose,
  onTogglePin,
  showDropIndicatorLeft,
  showDropIndicatorRight,
}) => {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: session.sessionId,
    disabled: session.pendingConnection,
    attributes: { role: 'group' },
  });
  const setSortableRef = React.useCallback((element: HTMLDivElement | null) => {
    setNodeRef(element);
    setActivatorNodeRef(element);
  }, [setNodeRef, setActivatorNodeRef]);

  return (
    <div
      ref={setSortableRef}
      className="session-tab-slot group/session-tab-slot relative h-8 shrink-0"
      {...attributes}
      {...listeners}
      aria-label={session.title}
      aria-disabled={undefined}
      tabIndex={session.pendingConnection ? undefined : attributes.tabIndex}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        zIndex: isDragging ? 20 : undefined,
      }}
    >
      <SessionTab
        session={session}
        active={active}
        dragging={isDragging}
        showDropIndicatorLeft={showDropIndicatorLeft}
        showDropIndicatorRight={showDropIndicatorRight}
        onActivate={onActivate}
        onContextMenu={onContextMenu}
        onClose={onClose}
        onTogglePin={onTogglePin}
      />
    </div>
  );
};

export const TerminalTabBar: React.FC<TerminalTabBarProps> = ({
  sessions: controlledSessions,
  activeSessionId: controlledActiveSessionId,
  forceVisible = false,
  hiddenInFocus = false,
  activeGroup = true,
  paneZoom,
  onNewTabClick,
  onSwitchTab,
  onConfigureBroadcast,
  canSplitTab,
  onSplitTab,
  onArrangePanes,
  onUnsplit,
  onTabContextMenu,
  onTabActivate,
  onTabDragMove,
  onTabDragEnd,
  onTabDragCancel,
  onTabReorder,
  externalInsertIndex = null,
}) => {
  const { t } = useI18n();
  const platform = usePlatform();
  const terminalHideSingleTabBar = useAppStore((state) => state.terminalHideSingleTabBar);
  const newTerminalBinding = useAppStore(
    (state) => state.shortcuts.newTerminalTab ?? DEFAULT_SHORTCUTS.newTerminalTab,
  );
  const newTerminalShortcut = newTerminalBinding ? getShortcutKeys(newTerminalBinding, platform).join(' ') : '';
  const storeSessions = useTerminalStore((state) => state.sessions);
  const storeActiveSessionId = useTerminalStore((state) => state.activeSessionId);
  const sessions = controlledSessions ?? storeSessions;
  const activeSessionId = controlledActiveSessionId === undefined ? storeActiveSessionId : controlledActiveSessionId;
  const setActiveSession = useTerminalStore((state) => state.setActiveSession);
  const reorderSessions = useTerminalStore((state) => state.reorderSessions);
  const togglePin = useTerminalStore((state) => state.togglePin);

  const lastPointerDownTabRef = useRef<string | null>(null);
  const tabBarSessionsRef = useRef(sessions);
  tabBarSessionsRef.current = sessions;

  const scrollRef = useRef<HTMLDivElement>(null);
  const tabBarRef = useRef<HTMLDivElement>(null);
  const dragStartPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragPointerStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragOverlayOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const keyboardDragRef = useRef(false);
  const autoScrollSpeedRef = useRef(0);
  const dragStartScrollLeftRef = useRef(0);

  const [draggingSessionId, setDraggingSessionId] = useState<string | null>(null);
  const [insertIndex, setInsertIndex] = useState<number | null>(null);

  const {
    closingSession,
    setClosingSessionId,
    handleCloseSession,
    cleanupExitedSandboxes,
    confirmCloseSession,
  } = useTerminalTabCloseController({ sessions, activeSessionId, activeGroup });

  const regularSessions = useMemo(
    () => sessions.filter((session) => !isManagedSandboxSession(session)),
    [sessions],
  );
  const sandboxSessions = useMemo(
    () => sessions.filter((session) => isManagedSandboxSession(session)),
    [sessions],
  );
  const activeSandboxSession = useMemo(
    () => sandboxSessions.find((session) => session.sessionId === activeSessionId) ?? null,
    [activeSessionId, sandboxSessions],
  );
  const displayedSessions = useMemo(
    () => (activeSandboxSession ? [...regularSessions, activeSandboxSession] : regularSessions),
    [activeSandboxSession, regularSessions],
  );
  const activeSandboxEntries = useMemo<ActiveSandboxEntry[]>(
    () => [{ key: 'single', session: activeSandboxSession }],
    [activeSandboxSession],
  );
  const exitingSandboxByKey = useExitingSandboxByKey(activeSandboxEntries);
  const exitingSandbox = exitingSandboxByKey.single ?? null;

  const handleActivateSession = React.useCallback((sessionId: string) => {
    (onTabActivate ?? setActiveSession)(sessionId);
    const target = tabBarSessionsRef.current.find((session) => session.sessionId === sessionId);
    syncAiPanelToSandboxSession(target);
  }, [onTabActivate, setActiveSession]);

  const sensors = useSensors(
    useSensor(TrackpadSafePointerSensor, {
      // 10px dead zone: trackpad taps (tap-to-click) often jitter a few px;
      // a low threshold misreads them as drags.
      activationConstraint: { distance: 10 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const snapOverlayTopLeftToCursor = React.useCallback<Modifier>(({ transform }) => {
    const offset = dragOverlayOffsetRef.current;
    return {
      ...transform,
      x: transform.x + offset.x,
      y: transform.y + offset.y,
    };
  }, []);

  useEffect(() => {
    const container = scrollRef.current;
    if (!container || !activeSessionId) {
      return;
    }
    const target = container.querySelector<HTMLElement>(`[data-session-tab="${escapeAttrValue(activeSessionId)}"]`);
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
        inline: 'nearest',
      });
    }
  }, [activeSessionId, sessions.length]);

  useTerminalTabDragEffects({
    draggingSessionId,
    scrollRef,
    autoScrollSpeedRef,
    axis: 'horizontal',
  });

  useTerminalTabPointerFallback({
    sessionsRef: tabBarSessionsRef,
    lastPointerDownTabRef,
    onFallbackActivate: handleActivateSession,
  });

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>): void => {
    const container = scrollRef.current;
    if (!container) {
      return;
    }
    const hasHorizontalOverflow = container.scrollWidth > container.clientWidth + 4;
    if (!hasHorizontalOverflow || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
      return;
    }
    container.scrollBy({ left: event.deltaY, behavior: 'auto' });
    event.preventDefault();
  };

  const finishDrag = (): void => {
    setDraggingSessionId(null);
    setInsertIndex(null);
    keyboardDragRef.current = false;
    autoScrollSpeedRef.current = 0;
  };

  const handleDragStart = (event: DragStartEvent): void => {
    const nextId = String(event.active.id);
    setDraggingSessionId(nextId);
    const isKeyboardDrag = typeof KeyboardEvent !== 'undefined' && event.activatorEvent instanceof KeyboardEvent;
    keyboardDragRef.current = isKeyboardDrag;
    const activatorEvent = event.activatorEvent as PointerEvent;
    dragPointerStartRef.current = {
      x: activatorEvent.clientX ?? 0,
      y: activatorEvent.clientY ?? 0,
    };

    const container = scrollRef.current;
    if (container) {
      dragStartScrollLeftRef.current = container.scrollLeft;
      const tab = container.querySelector<HTMLElement>(`[data-session-tab="${escapeAttrValue(nextId)}"]`);
      if (tab) {
        const rect = tab.getBoundingClientRect();
        dragStartPosRef.current = {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };
        // Keyboard drags have no pointer to follow; keep the overlay anchored
        // to the tab itself.
        dragOverlayOffsetRef.current = isKeyboardDrag
          ? { x: 0, y: 0 }
          : {
              // Keep the overlay 2px down and right from the pointer hotspot so
              // the cursor remains visibly separate from the dragged tab.
              x: dragPointerStartRef.current.x - rect.left + DRAG_OVERLAY_CURSOR_GAP,
              y: dragPointerStartRef.current.y - rect.top + DRAG_OVERLAY_CURSOR_GAP,
            };
      }
    }
  };

  const resolveDraggedSessionId = (id: string): string | null =>
    resolveTabSessionById(tabBarSessionsRef.current, id)?.sessionId ?? null;

  const handleDragMove = (event: DragMoveEvent): void => {
    if (!draggingSessionId) {
      return;
    }
    const activeId = resolveDraggedSessionId(draggingSessionId);
    if (!activeId) {
      onTabDragCancel?.();
      setInsertIndex(null);
      return;
    }

    const isKeyboardDrag = keyboardDragRef.current;
    const container = scrollRef.current;
    // dnd-kit's event.delta is scroll-adjusted: it includes the tab bar's
    // scrollLeft change since drag start. Tab rects read below live in screen
    // space, so subtract that scroll delta to compare in the same space —
    // otherwise the insert indicator drifts while the bar auto-scrolls.
    const scrollDeltaX = container ? container.scrollLeft - dragStartScrollLeftRef.current : 0;
    const currentX = dragStartPosRef.current.x + event.delta.x - scrollDeltaX;
    const pointerX = dragPointerStartRef.current.x + event.delta.x - scrollDeltaX;
    const pointerY = dragPointerStartRef.current.y + event.delta.y;

    if (isKeyboardDrag) {
      autoScrollSpeedRef.current = 0;
    } else {
      onTabDragMove?.(activeId, pointerX, pointerY);
      if (container) {
        const containerRect = container.getBoundingClientRect();
        const edgeSize = 48;
        if (pointerX < containerRect.left + edgeSize) {
          autoScrollSpeedRef.current = -Math.max(2, Math.ceil((containerRect.left + edgeSize - pointerX) / 4));
        } else if (pointerX > containerRect.right - edgeSize) {
          autoScrollSpeedRef.current = Math.max(2, Math.ceil((pointerX - (containerRect.right - edgeSize)) / 4));
        } else {
          autoScrollSpeedRef.current = 0;
        }
      }
    }

    const tabBarRect = tabBarRef.current?.getBoundingClientRect();
    const tabs = container ? Array.from(container.querySelectorAll<HTMLElement>('[data-session-tab]')) : [];
    const tabRects = tabs.map((tab) => tab.getBoundingClientRect());
    const isInsideTabBar = isKeyboardDrag
      ? true
      : tabBarRect && tabBarRect.width > 0 && tabBarRect.height > 0
        ? pointerX >= tabBarRect.left && pointerX <= tabBarRect.right && pointerY >= tabBarRect.top && pointerY <= tabBarRect.bottom
        : tabRects.some((rect) => pointerX >= rect.left && pointerX <= rect.right && pointerY >= rect.top && pointerY <= rect.bottom);
    if (!container || !isInsideTabBar) {
      setInsertIndex(null);
      return;
    }

    const draggedSession = sessions.find((s) => s.sessionId === activeId);
    if (sandboxSessions.length > 0 && isManagedSandboxSession(draggedSession)) {
      setInsertIndex(null);
      return;
    }

    const reorderableIds = new Set(regularSessions.map((s) => s.sessionId));
    const visibleTabs = tabs.filter((tab) => (
      tab.dataset.sessionTab !== activeId
      && (sandboxSessions.length === 0 || reorderableIds.has(tab.dataset.sessionTab ?? ''))
    ));

    let newInsertIndex = 0;
    for (let i = 0; i < visibleTabs.length; i++) {
      const rect = visibleTabs[i].getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      if (currentX > centerX) {
        newInsertIndex = i + 1;
      }
    }

    const lastVisibleTab = visibleTabs[visibleTabs.length - 1];
    if (lastVisibleTab) {
      const lastRect = lastVisibleTab.getBoundingClientRect();
      if (currentX > lastRect.right) {
        newInsertIndex = visibleTabs.length;
      }
    }

    const pinnedCount = (sandboxSessions.length > 0 ? regularSessions : sessions).filter((s) => s.pinned).length;
    const minInsertIndex = draggedSession?.pinned ? 0 : pinnedCount;
    setInsertIndex(Math.max(minInsertIndex, newInsertIndex));
  };

  const handleDragEnd = (event: DragEndEvent): void => {
    const activeId = resolveDraggedSessionId(String(event.active.id));
    if (!activeId) {
      onTabDragCancel?.();
      finishDrag();
      return;
    }
    // Keyboard drags only reorder within this tab bar; pointer coordinates are
    // meaningless there, so split/cross-group handling is skipped.
    // Same scroll compensation as handleDragMove: drop coordinates must be in
    // screen space for split/cross-group hit-testing.
    const scrollDeltaX = (scrollRef.current?.scrollLeft ?? dragStartScrollLeftRef.current) - dragStartScrollLeftRef.current;
    const splitHandled = keyboardDragRef.current
      ? false
      : (onTabDragEnd?.(activeId, dragPointerStartRef.current.x + event.delta.x - scrollDeltaX, dragPointerStartRef.current.y + event.delta.y) ??
        false);
    if (!splitHandled && insertIndex !== null) {
      const draggedSession = sessions.find((s) => s.sessionId === activeId);
      const reorderPool = sandboxSessions.length > 0 ? regularSessions : sessions;
      const pinnedCount = reorderPool.filter((s) => s.pinned).length;
      // A pinned tab dropped into the unpinned region loses its pin.
      if (draggedSession?.pinned && insertIndex >= pinnedCount) {
        togglePin(activeId);
      }
      let targetGlobalIndex = insertIndex;
      if (sandboxSessions.length > 0) {
        const remainingGlobal = sessions.filter((s) => s.sessionId !== activeId);
        const remainingRegular = regularSessions.filter((s) => s.sessionId !== activeId);
        if (insertIndex < remainingRegular.length) {
          const anchor = remainingRegular[insertIndex];
          const anchorIdx = remainingGlobal.findIndex((s) => s.sessionId === anchor.sessionId);
          targetGlobalIndex = anchorIdx >= 0 ? anchorIdx : remainingGlobal.length;
        } else if (remainingRegular.length > 0) {
          const lastRegular = remainingRegular[remainingRegular.length - 1];
          const lastIdx = remainingGlobal.findIndex((s) => s.sessionId === lastRegular.sessionId);
          targetGlobalIndex = lastIdx >= 0 ? lastIdx + 1 : remainingGlobal.length;
        } else {
          targetGlobalIndex = 0;
        }
      }
      if (onTabReorder) {
        onTabReorder(activeId, targetGlobalIndex);
      } else {
        reorderSessions(activeId, targetGlobalIndex);
      }
    }
    finishDrag();
  };

  const handleDragCancel = (): void => {
    onTabDragCancel?.();
    finishDrag();
  };

  const draggingSession = draggingSessionId ? resolveTabSessionById(sessions, draggingSessionId) : null;
  const effectiveDraggingSessionId = draggingSession?.sessionId ?? draggingSessionId;

  const reorderableVisibleSessions = sandboxSessions.length > 0 ? regularSessions : displayedSessions;
  const draggedOriginalIndex = effectiveDraggingSessionId
    ? reorderableVisibleSessions.findIndex((s) => s.sessionId === effectiveDraggingSessionId)
    : -1;
  const visibleTabCount = reorderableVisibleSessions.length - (draggedOriginalIndex >= 0 ? 1 : 0);
  const displayedInsertIndex = externalInsertIndex !== null
    ? Math.min(externalInsertIndex, visibleTabCount)
    : draggingSessionId
      ? insertIndex
      : null;
  // Dropping back into the dragged tab's own slot is a no-op, so suppress the
  // indicator that would otherwise sit between the dragged tab and its right
  // neighbor.
  const effectiveInsertIndex = displayedInsertIndex !== null && displayedInsertIndex === draggedOriginalIndex ? null : displayedInsertIndex;

  const agentWorkspaceEnabled = useAgentWorkspaceStore(state => state.enabled);
  const shouldHide = !forceVisible
    && !agentWorkspaceEnabled
    && sessions.length === 1
    && sandboxSessions.length === 0
    && terminalHideSingleTabBar
    && !sessions[0]?.pendingConnection;
  const activeTab = sessions.find((session) => session.sessionId === activeSessionId);
  const hasRemotePorts = useSessionHasRemotePorts(activeTab);
  const canCloseCurrent = Boolean(activeTab && !activeTab.pendingConnection && !activeTab.reconnecting);
  const splitTarget = activeTab && !activeTab.pendingConnection ? activeTab.sessionId : null;
  const hasNewTabAction = !shouldHide && Boolean(onNewTabClick);
  const hasTabActions = !shouldHide && (
    (paneZoom?.zoomed && Boolean(onArrangePanes))
    || sandboxSessions.length > 0
    || hasRemotePorts
    || Boolean(onNewTabClick)
  );
  const emptySpaceDoubleClickHandlers = useTabBarEmptySpaceDoubleClick({
    enabled: Boolean(onNewTabClick),
    excludedSelector: '[data-session-tab], [role="tablist"], [data-slot="scroll-area-scrollbar"], button',
    onDoubleClick: onNewTabClick,
  });

  if (hiddenInFocus) {
    return (
      <TerminalTabCloseDialog
        closingSession={closingSession}
        onCancel={() => setClosingSessionId(null)}
        onConfirm={confirmCloseSession}
      />
    );
  }

  return (
    <div
      ref={tabBarRef}
      data-terminal-tab-bar
      // Double-clicking empty tab bar space opens a new tab; ignore events
      // coming from tabs, tablist ancestors, scrollbars, or action buttons.
      {...emptySpaceDoubleClickHandlers}
      className={cn(
        'group/tabbar relative my-0 flex h-8 items-start bg-app-surface-muted py-0',
        shouldHide && 'h-0 overflow-hidden',
      )}
    >
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        autoScroll={false}
        onDragStart={handleDragStart}
        onDragMove={handleDragMove}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        <TooltipProvider delay={300}>
          <SortableContext items={displayedSessions.map((s) => s.sessionId)} strategy={() => null}>
            <ScrollArea
              viewportRef={scrollRef}
              horizontal
              vertical={false}
              size="thin"
              onWheel={handleWheel}
              className={cn(
                'h-8 min-w-0 [&>[data-slot=scroll-area-scrollbar]]:top-0 [&>[data-slot=scroll-area-scrollbar]]:z-30',
                hasNewTabAction ? 'flex-initial' : 'flex-1',
              )}
            >
              <div role="tablist" className="flex h-8 min-w-full items-center gap-0 p-0">
                {displayedSessions.map((session, index) => {
                  const isSandboxSlot = sandboxSessions.length > 0 && isManagedSandboxSession(session);
                  const isDragging = effectiveDraggingSessionId === session.sessionId;
                  const visibleIndex = isSandboxSlot || isDragging
                    ? -1
                    : index - (draggedOriginalIndex >= 0 && draggedOriginalIndex < index ? 1 : 0);
                  const isLastVisible = !isSandboxSlot && visibleIndex === visibleTabCount - 1;
                  const isActive = activeSessionId === session.sessionId;

                  return (
                    <SortableTab
                      key={session.sessionId}
                      session={session}
                      active={isActive}
                      onActivate={handleActivateSession}
                      onContextMenu={(s, x, y) => onTabContextMenu?.(s, x, y)}
                      onClose={handleCloseSession}
                      onTogglePin={togglePin}
                      showDropIndicatorLeft={!isSandboxSlot && effectiveInsertIndex !== null && visibleIndex >= 0 && effectiveInsertIndex === visibleIndex}
                      showDropIndicatorRight={!isSandboxSlot && effectiveInsertIndex !== null && isLastVisible && effectiveInsertIndex === visibleTabCount}
                    />
                  );
                })}
                {displayedSessions.length > 0 && exitingSandbox && (
                  <ExitingSandboxTab key={exitingSandbox.sessionId} session={exitingSandbox} layout="top" />
                )}
              </div>
            </ScrollArea>
          </SortableContext>
        </TooltipProvider>
        {typeof document === 'undefined'
          ? null
          : createPortal(
              <DragOverlay dropAnimation={null} modifiers={[snapOverlayTopLeftToCursor]}>
                {draggingSession && (
                  <div className="group/session-tab-slot relative" inert>
                    <SessionTab
                      session={draggingSession}
                      active={activeSessionId === draggingSession.sessionId}
                      dragging
                      dragPreview
                      onActivate={() => {}}
                      onContextMenu={() => {}}
                      onClose={() => {}}
                    />
                  </div>
                )}
              </DragOverlay>,
              document.body,
            )}
      </DndContext>
      {hasTabActions && (
        <div
          data-terminal-tab-actions
          className={cn(
            'relative flex h-8 shrink-0 items-center gap-1 px-1',
            hasNewTabAction && 'grow',
          )}
        >
          {onNewTabClick && (
            <TooltipProvider>
              <Tooltip disabled={Boolean(draggingSessionId)}>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t('terminal.newSession.title')}
                      data-shortcut-action={activeGroup ? 'newTerminalTab' : undefined}
                      onPointerDown={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => event.stopPropagation()}
                      onClick={onNewTabClick}
                      className="mr-auto shrink-0 text-app-text-soft hover:text-app-text-soft"
                    />
                  }
                >
                  <PlusIcon aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  <span>{t('terminal.newSession.title')}</span>
                  {newTerminalShortcut && (
                    <Kbd className="in-data-[slot=tooltip-content]:bg-muted in-data-[slot=tooltip-content]:text-muted-foreground">
                      {newTerminalShortcut}
                    </Kbd>
                  )}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          {paneZoom?.zoomed && onArrangePanes && (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="plain"
                      size="xs"
                      data-slot="terminal-pane-zoom"
                      data-zoomed="true"
                      aria-pressed
                      aria-label={t('terminal.tab.restoreZoom')}
                      onPointerDown={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => event.stopPropagation()}
                      onClick={() => onArrangePanes('terminalZoomPane')}
                      className="shrink-0 bg-app-primary/12 text-app-primary hover:bg-app-primary/20 @max-[280px]/tabbar:w-6 @max-[280px]/tabbar:px-0"
                    />
                  )}
                >
                  <Minimize2Icon aria-hidden="true" />
                  <span className="hidden @min-[420px]/tabbar:inline">{t('terminal.tab.paneMaximized')}</span>
                  <span aria-hidden="true" className="hidden text-app-primary/60 @min-[420px]/tabbar:inline">·</span>
                  <span className="hidden tabular-nums @min-[280px]/tabbar:inline">{paneZoom.paneIndex}/{paneZoom.paneCount}</span>
                  {paneZoom.hiddenActivity && (
                    <span
                      data-slot="terminal-pane-zoom-activity"
                      aria-hidden="true"
                      className={cn(
                        'size-1.5 shrink-0 rounded-full',
                        paneZoom.hiddenActivity === 'error' ? 'bg-destructive' : 'bg-app-success',
                      )}
                    />
                  )}
                </TooltipTrigger>
                <TooltipContent align="end">
                  <span>
                    {t('terminal.tab.restoreZoomTooltip', { count: Math.max(1, paneZoom.paneCount - 1) })}
                  </span>
                  {paneZoom.hiddenActivity && (
                    <span className="text-muted-foreground">
                      · {t(paneZoom.hiddenActivity === 'error' ? 'terminal.tab.hiddenPaneError' : 'terminal.tab.hiddenPaneUnread')}
                    </span>
                  )}
                  {paneZoom.shortcut && (
                    <Kbd className="in-data-[slot=tooltip-content]:bg-muted in-data-[slot=tooltip-content]:text-muted-foreground">
                      {paneZoom.shortcut}
                    </Kbd>
                  )}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          <RemotePortsPopoverMenu session={activeTab} layout="top" />
          <SandboxPopoverMenu
            sandboxSessions={sandboxSessions}
            activeSessionId={activeSessionId}
            onSelect={handleActivateSession}
            onClose={handleCloseSession}
            onCleanupExited={() => cleanupExitedSandboxes(sandboxSessions)}
          />
          {onNewTabClick && (
            <TerminalTabActionsMenu
              align="end"
              splitTarget={splitTarget}
              canCloseCurrent={canCloseCurrent}
              activeTabSessionId={activeTab?.sessionId ?? null}
              paneZoom={paneZoom}
              showPaneArrangeItems={Boolean(onArrangePanes)}
              showUnsplitItem={Boolean(onUnsplit)}
              onNewTabClick={onNewTabClick}
              onSwitchTab={onSwitchTab}
              onConfigureBroadcast={onConfigureBroadcast}
              canSplitTab={canSplitTab}
              onSplitTab={onSplitTab}
              onArrangePanes={onArrangePanes}
              onUnsplit={onUnsplit}
              onCloseCurrent={handleCloseSession}
            />
          )}
        </div>
      )}
      <TerminalTabCloseDialog
        closingSession={closingSession}
        onCancel={() => setClosingSessionId(null)}
        onConfirm={confirmCloseSession}
      />
    </div>
  );
};
