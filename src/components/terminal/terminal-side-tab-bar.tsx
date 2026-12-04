import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
  type Modifier,
} from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { createPortal } from 'react-dom';
import {
  ChevronsLeftIcon,
  ChevronsRightIcon,
  CircleDotIcon,
  EllipsisIcon,
  Link2Icon,
  LockIcon,
  Minimize2Icon,
  PinIcon,
  PlusIcon,
  RadioTowerIcon,
  ShieldCheckIcon,
  TerminalIcon,
  XIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useI18n } from '@/hooks/useI18n';
import { useCloseTerminal } from '@/hooks/useCloseTerminal';
import { cancelSshConnection } from '@/lib/terminal/ssh-connection-attempt';
import { TrackpadSafePointerSensor } from '@/lib/trackpad-safe-pointer-sensor';
import {
  DEFAULT_TERMINAL_SIDE_TAB_WIDTH,
  MAX_TERMINAL_SIDE_TAB_WIDTH,
  MIN_TERMINAL_SIDE_TAB_WIDTH,
  useAppStore,
} from '@/stores/appStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import { canReceiveTerminalBroadcast, useTerminalBroadcastStore } from '@/stores/terminalBroadcastStore';
import { useFocusStore } from '@/stores/focusStore';
import { Button } from '@/components/ui/button';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Kbd } from '@/components/ui/kbd';
import { RESIZABLE_HANDLE_CLASS_NAME } from '@/components/ui/resizable';
import { ScrollArea } from '@/components/ui/scroll-area';
import { splitPaneDividerClassName } from '@/components/ui/split-pane';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import type { TerminalTabPosition } from '@/types';
import { agentTerminalLeaseState } from './agent-terminal-lease-state';
import { TerminalCloseDetails } from './terminal-close-details';
import { terminalInputReadiness } from './terminal-input-readiness';
import type { TerminalGroupSlot, TerminalSplitDirection } from './terminal-split';
import {
  TerminalAgentActiveIndicator,
  sessionStatusDotClass,
  type TerminalPaneZoomState,
} from './terminal-tab-bar';

const DRAG_OVERLAY_CURSOR_GAP = 2;

export function getCollapsedTabMonogram(session: Pick<TerminalSession, 'title' | 'host'>): string {
  const raw = session.title.trim();
  const atIndex = raw.indexOf('@');
  const candidate = (atIndex >= 0 && atIndex < raw.length - 1 ? raw.slice(atIndex + 1) : raw).trim()
    || session.host.trim();
  if (!candidate) return '?';

  const ipv4Match = /^(\d{1,3}\.){3}(\d{1,3})(?::\d+)?$/.exec(candidate);
  if (ipv4Match) {
    return ipv4Match[2].slice(-2);
  }

  const firstChar = Array.from(candidate)[0] ?? '';
  if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(firstChar)) {
    return firstChar;
  }

  const parts = candidate.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }
  return Array.from(candidate).slice(0, 2).join('').toUpperCase();
}

export interface TerminalSideTabGroup {
  id: TerminalGroupSlot;
  index: number;
  sessions: TerminalSession[];
  activeSessionId: string | null;
  focused: boolean;
  zoomed: boolean;
}

export interface TerminalSideTabBarProps {
  position: 'left' | 'right';
  sessions: TerminalSession[];
  activeSessionId: string | null;
  groups: TerminalSideTabGroup[] | null;
  paneZoom?: TerminalPaneZoomState;
  onNewTabClick: (slot?: TerminalGroupSlot) => void;
  onSwitchTab?: () => void;
  onConfigureBroadcast?: () => void;
  canSplitTab?: (direction: TerminalSplitDirection) => boolean;
  onSplitTab?: (sessionId: string, direction: TerminalSplitDirection) => void;
  onArrangePanes?: (action: 'terminalZoomPane' | 'terminalEqualizePanes' | 'terminalSwapPane') => void;
  onUnsplit?: () => void;
  onFocusGroup?: (slot: TerminalGroupSlot) => void;
  onTabContextMenu?: (session: TerminalSession, x: number, y: number, slot: TerminalGroupSlot | null) => void;
  onTabActivate: (slot: TerminalGroupSlot | null, sessionId: string) => void;
  onTabReorder: (slot: TerminalGroupSlot | null, sessionId: string, insertIndex: number) => void;
  onTabMoveToGroup?: (
    sessionId: string,
    sourceSlot: TerminalGroupSlot,
    targetSlot: TerminalGroupSlot,
    insertIndex: number,
  ) => boolean;
  onTabDragMove?: (sessionId: string, sourceSlot: TerminalGroupSlot | null, x: number, y: number) => void;
  onTabDragEnd?: (sessionId: string, sourceSlot: TerminalGroupSlot | null, x: number, y: number) => boolean;
  onTabDragCancel?: () => void;
}

interface SideSessionTabProps {
  session: TerminalSession;
  active: boolean;
  paneActive?: boolean;
  dragging?: boolean;
  dragPreview?: boolean;
  showDropIndicatorTop?: boolean;
  showDropIndicatorBottom?: boolean;
  onActivate: (sessionId: string) => void;
  onContextMenu: (session: TerminalSession, x: number, y: number) => void;
  onClose: (sessionId: string) => void;
  onTogglePin?: (sessionId: string) => void;
}

const SideSessionTab: React.FC<SideSessionTabProps> = ({
  session,
  active,
  paneActive = false,
  dragging = false,
  dragPreview = false,
  showDropIndicatorTop = false,
  showDropIndicatorBottom = false,
  onActivate,
  onContextMenu,
  onClose,
  onTogglePin,
}) => {
  const { t } = useI18n();
  const canCancel = Boolean(session.profileId && (session.pendingConnection || session.reconnecting));
  const hasAction = !session.pendingConnection || canCancel;
  const canUnpin = session.pinned && !canCancel;
  const agentTarget = useFocusStore((state) => state.enabled && state.targetSessionId === session.sessionId);
  const inBroadcast = useTerminalBroadcastStore((state) => state.sessionIds.has(session.sessionId));
  const broadcastPreparing = useSyncExternalStore(
    terminalInputReadiness.subscribe,
    () => inBroadcast && terminalInputReadiness.isPreparing(session.sessionId),
  );
  const activeLease = useSyncExternalStore(
    agentTerminalLeaseState.subscribe,
    () => agentTerminalLeaseState.get(session.sessionId),
  );
  const broadcastLeased = inBroadcast && Boolean(activeLease);
  const agentActiveInBackground = !active && Boolean(activeLease && !activeLease.waitingForUserAction);
  const broadcastTarget = inBroadcast && !broadcastPreparing && !broadcastLeased && canReceiveTerminalBroadcast(session);
  const showTrailingIndicatorInActionSlot = !canUnpin && !canCancel
    && (agentActiveInBackground || agentTarget || Boolean(session.unreadCommand));

  const tab = (
    <div
      role="tab"
      tabIndex={0}
      aria-selected={active}
      aria-busy={session.pendingConnection || undefined}
      aria-label={session.readOnly ? `${session.title} · ${t('terminal.inputLock.label')}` : session.title}
      title={session.title}
      data-session-tab={session.sessionId}
      data-pane-active={paneActive ? 'true' : undefined}
      onPointerDown={(e) => {
        if (e.button === 0) onActivate(session.sessionId);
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
        'relative flex h-7 w-full cursor-default items-center gap-1 rounded-md px-2 text-left text-xs outline-none transition-colors select-none',
        dragPreview && 'session-tab-drag-preview max-w-44',
        !dragPreview && (active
          ? 'bg-app-tab-active font-medium text-foreground'
          : paneActive
            ? 'bg-accent/55 font-normal text-foreground'
            : 'bg-transparent font-normal text-muted-foreground group-hover/session-tab-slot:bg-accent/65 group-hover/session-tab-slot:text-foreground'),
        dragging && !dragPreview && 'opacity-50',
      )}
      style={session.color ? {
        backgroundColor: `color-mix(in srgb, ${session.color} ${active ? 16 : paneActive ? 11 : 7}%, transparent)`,
      } : undefined}
    >
      {showDropIndicatorTop && (
        <div
          data-drop-indicator="top"
          className="pointer-events-none absolute inset-x-1.5 -top-px z-10 h-0.5 rounded-full bg-app-primary"
        />
      )}
      {showDropIndicatorBottom && (
        <div
          data-drop-indicator="bottom"
          className="pointer-events-none absolute inset-x-1.5 -bottom-px z-10 h-0.5 rounded-full bg-app-primary"
        />
      )}
      <div className={cn('flex min-w-0 flex-1 items-center gap-1', hasAction && !dragPreview && 'pr-5')}>
        {session.pendingConnection ? (
          <Spinner className="size-3 shrink-0 text-app-warning" />
        ) : session.ptyInfo?.sandboxBinding ? (
          <ShieldCheckIcon
            aria-hidden="true"
            data-terminal-sandbox-tab-icon
            className="size-3 shrink-0 text-app-success"
          />
        ) : (
          <span
            aria-hidden="true"
            className={cn('size-1.5 shrink-0 rounded-full', sessionStatusDotClass(session.status))}
          />
        )}
        <span className="block min-w-0 flex-1 truncate text-left text-xs leading-none">
          {session.title}
        </span>
        {agentActiveInBackground && (session.pinned || session.pendingConnection) && (
          <TerminalAgentActiveIndicator label={t('terminal.agentLease.turnRunning')} />
        )}
        {session.readOnly && (
          <span title={t('terminal.inputLock.label')} data-terminal-input-lock className="inline-flex shrink-0 items-center text-muted-foreground">
            <LockIcon aria-hidden="true" className="size-3" />
          </span>
        )}
        {broadcastTarget && (
          <span
            role="img"
            aria-label={t('terminal.broadcast.target')}
            title={t('terminal.broadcast.target')}
            className="inline-flex shrink-0 items-center text-app-warning"
          >
            <RadioTowerIcon aria-hidden="true" className="size-3" />
          </span>
        )}
        {session.recording?.active && (
          <span
            role="img"
            aria-label={t('terminal.recording.active')}
            title={t('terminal.recording.active')}
            className="inline-flex shrink-0 items-center text-app-error motion-safe:animate-pulse"
          >
            <CircleDotIcon aria-hidden="true" className="size-3" />
          </span>
        )}
        {session.unreadCommand && (session.pinned || session.pendingConnection) && (
          <span
            role="img"
            aria-label={t(session.unreadCommand === 'failed' ? 'terminal.commandBlock.failed' : 'terminal.commandBlock.completed')}
            title={t(session.unreadCommand === 'failed' ? 'terminal.commandBlock.failed' : 'terminal.commandBlock.completed')}
            className={cn('size-1.5 shrink-0 rounded-full', session.unreadCommand === 'failed' ? 'bg-destructive' : 'bg-app-success')}
          />
        )}
        {agentTarget && (session.pinned || session.pendingConnection) && (
          <span
            data-slot="focus-tab-target"
            role="img"
            aria-label={t('focus.agentTarget')}
            className="flex size-4 shrink-0 items-center justify-center text-app-success"
          >
            <Link2Icon aria-hidden="true" className="size-3" />
          </span>
        )}
      </div>
    </div>
  );

  return (
    <>
      {tab}
      {hasAction && !dragPreview && (
        <button
          type="button"
          data-slot="session-tab-action"
          aria-label={canCancel ? t('terminal.tab.cancelConnection') : t(canUnpin ? 'sessionTab.unpin' : 'sessionTab.close', { title: session.title })}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            if (canUnpin) onTogglePin?.(session.sessionId);
            else onClose(session.sessionId);
          }}
          className={cn(
            'session-tab-action group/close right-1 rounded-md text-muted-foreground/80 hover:bg-background/70 hover:text-foreground',
            !canUnpin && !canCancel && !showTrailingIndicatorInActionSlot && (dragging || !active)
              && 'invisible group-hover/session-tab-slot:visible group-focus-within/session-tab-slot:visible',
          )}
        >
          {canUnpin ? <PinIcon aria-hidden="true" className="size-3" strokeWidth={1.5} /> : (
            <>
              {agentActiveInBackground && !canCancel ? (
                <TerminalAgentActiveIndicator
                  label={t('terminal.agentLease.turnRunning')}
                  className="group-hover/session-tab-slot:hidden group-focus-within/session-tab-slot:hidden"
                />
              ) : agentTarget && !canCancel ? (
                <span
                  data-slot="focus-tab-target"
                  role="img"
                  aria-label={t('focus.agentTarget')}
                  className="flex size-4 items-center justify-center text-app-success group-hover/session-tab-slot:hidden group-focus-within/session-tab-slot:hidden"
                >
                  <Link2Icon aria-hidden="true" className="size-3" />
                </span>
              ) : session.unreadCommand && !canCancel ? (
                <span
                  role="img"
                  aria-label={t(session.unreadCommand === 'failed' ? 'terminal.commandBlock.failed' : 'terminal.commandBlock.completed')}
                  title={t(session.unreadCommand === 'failed' ? 'terminal.commandBlock.failed' : 'terminal.commandBlock.completed')}
                  className={cn(
                    'size-1.5 rounded-full group-hover/session-tab-slot:hidden group-focus-within/session-tab-slot:hidden',
                    session.unreadCommand === 'failed' ? 'bg-destructive' : 'bg-app-success',
                  )}
                />
              ) : null}
              <XIcon
                aria-hidden="true"
                className={cn(
                  'size-3',
                  showTrailingIndicatorInActionSlot && 'hidden group-hover/session-tab-slot:block group-focus-within/session-tab-slot:block',
                )}
                strokeWidth={1.5}
              />
            </>
          )}
        </button>
      )}
    </>
  );
};

interface SideSortableTabProps {
  session: TerminalSession;
  active: boolean;
  paneActive?: boolean;
  showDropIndicatorTop?: boolean;
  showDropIndicatorBottom?: boolean;
  onActivate: (sessionId: string) => void;
  onContextMenu: (session: TerminalSession, x: number, y: number) => void;
  onClose: (sessionId: string) => void;
  onTogglePin: (sessionId: string) => void;
}

const SideSortableTab: React.FC<SideSortableTabProps> = ({
  session,
  active,
  paneActive,
  showDropIndicatorTop,
  showDropIndicatorBottom,
  onActivate,
  onContextMenu,
  onClose,
  onTogglePin,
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
      className="group/session-tab-slot relative w-full shrink-0"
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
      <SideSessionTab
        session={session}
        active={active}
        paneActive={paneActive}
        dragging={isDragging}
        showDropIndicatorTop={showDropIndicatorTop}
        showDropIndicatorBottom={showDropIndicatorBottom}
        onActivate={onActivate}
        onContextMenu={onContextMenu}
        onClose={onClose}
        onTogglePin={onTogglePin}
      />
    </div>
  );
};

interface SideDropTarget {
  slot: TerminalGroupSlot | null;
  insertIndex: number;
}

export const TerminalSideTabBar: React.FC<TerminalSideTabBarProps> = ({
  position,
  sessions,
  activeSessionId,
  groups,
  paneZoom,
  onNewTabClick,
  onSwitchTab,
  onConfigureBroadcast,
  canSplitTab,
  onSplitTab,
  onArrangePanes,
  onUnsplit,
  onFocusGroup,
  onTabContextMenu,
  onTabActivate,
  onTabReorder,
  onTabMoveToGroup,
  onTabDragMove,
  onTabDragEnd,
  onTabDragCancel,
}) => {
  const { t } = useI18n();
  const closeTerminal = useCloseTerminal();
  const togglePin = useTerminalStore((state) => state.togglePin);
  const focusEnabled = useFocusStore((state) => state.enabled);
  const terminalHideSingleTabBar = useAppStore((state) => state.terminalHideSingleTabBar);
  const terminalTabPosition = useAppStore((state) => state.terminalTabPosition);
  const setTerminalTabPosition = useAppStore((state) => state.setTerminalTabPosition);
  const sideWidth = useAppStore((state) => state.terminalSideTabWidth);
  const setSideWidth = useAppStore((state) => state.setTerminalSideTabWidth);
  const collapsed = useAppStore((state) => state.terminalSideTabCollapsed);
  const setCollapsed = useAppStore((state) => state.setTerminalSideTabCollapsed);

  const sidebarRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const dragStartPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragPointerStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragOverlayOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragStartScrollTopRef = useRef(0);
  const keyboardDragRef = useRef(false);
  const autoScrollSpeedRef = useRef(0);
  const dragSourceSlotRef = useRef<TerminalGroupSlot | null>(null);
  const resizeDragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);

  const [draggingSessionId, setDraggingSessionId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<SideDropTarget | null>(null);
  const [closingSessionId, setClosingSessionId] = useState<string | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [separatorState, setSeparatorState] = useState<'hover' | 'active'>();

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const onTabActivateRef = useRef(onTabActivate);
  onTabActivateRef.current = onTabActivate;
  const lastPointerDownTabRef = useRef<string | null>(null);

  const sensors = useSensors(
    useSensor(TrackpadSafePointerSensor, {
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

  const allSortableIds = useMemo(() => (
    groups
      ? groups.flatMap((group) => group.sessions.map((session) => session.sessionId))
      : sessions.map((session) => session.sessionId)
  ), [groups, sessions]);

  const findSlotForSession = (sessionId: string): TerminalGroupSlot | null => {
    const currentGroups = groupsRef.current;
    if (!currentGroups) return null;
    return currentGroups.find((group) => group.sessions.some((s) => s.sessionId === sessionId))?.id ?? null;
  };

  useEffect(() => {
    const container = scrollRef.current;
    if (!container || !activeSessionId) return;
    const target = container.querySelector<HTMLElement>(`[data-session-tab="${activeSessionId}"]`);
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
  }, [activeSessionId, sessions.length, collapsed]);

  useEffect(() => {
    const handleCloseTabRequest = (e: Event): void => {
      const detail = (e as CustomEvent<{ sessionId: string }>).detail;
      const requestedId = detail?.sessionId;
      const currentSessions = sessionsRef.current;
      if (requestedId && !currentSessions.some((session) => session.sessionId === requestedId)) return;
      const closeId = requestedId ?? activeSessionId;
      const pending = currentSessions.find((session) => session.sessionId === closeId && session.pendingConnection);
      if (pending) {
        if (pending.profileId) void closeTerminal(pending.sessionId);
        return;
      }
      if (closeId) setClosingSessionId(closeId);
    };
    document.addEventListener('shellspan:close-terminal-tab', handleCloseTabRequest);
    return () => document.removeEventListener('shellspan:close-terminal-tab', handleCloseTabRequest);
  }, [activeSessionId, closeTerminal]);

  useEffect(() => {
    if (!draggingSessionId) return;
    const timer = window.setInterval(() => {
      const container = scrollRef.current;
      const speed = autoScrollSpeedRef.current;
      if (container && speed !== 0) {
        container.scrollTop += speed;
      }
    }, 16);
    return () => window.clearInterval(timer);
  }, [draggingSessionId]);

  useEffect(() => {
    if (!draggingSessionId) return;
    document.body.classList.add('tab-dragging');
    return () => document.body.classList.remove('tab-dragging');
  }, [draggingSessionId]);

  useEffect(() => () => {
    resizeDragRef.current = null;
  }, []);

  // Fallback tab activation for a WKWebView dropped pointerdown.
  useEffect(() => {
    const getElement = (target: EventTarget | null): Element | null => (target instanceof Element ? target : null);
    const isInteractiveControl = (target: EventTarget | null): boolean =>
      Boolean(getElement(target)?.closest('button, a[href], input, select, textarea'));
    const getTabId = (target: EventTarget | null): string | null =>
      getElement(target)?.closest('[data-session-tab]')?.getAttribute('data-session-tab') ?? null;

    let outsidePointerOrigin: { x: number; y: number } | null = null;
    let externalDragActive = false;
    const handlePointerDown = (event: PointerEvent): void => {
      const tabId = getTabId(event.target);
      lastPointerDownTabRef.current = tabId;
      outsidePointerOrigin = tabId === null ? { x: event.clientX, y: event.clientY } : null;
      externalDragActive = false;
    };
    const handlePointerMove = (event: PointerEvent): void => {
      if (!outsidePointerOrigin || externalDragActive) return;
      if ((event.buttons & 1) === 0) {
        outsidePointerOrigin = null;
        return;
      }
      if (Math.hypot(event.clientX - outsidePointerOrigin.x, event.clientY - outsidePointerOrigin.y) >= 4) {
        externalDragActive = true;
      }
    };
    const handlePointerCancel = (): void => {
      outsidePointerOrigin = null;
      externalDragActive = false;
    };
    const handlePointerUp = (event: PointerEvent): void => {
      const wasExternalDrag = externalDragActive;
      outsidePointerOrigin = null;
      externalDragActive = false;
      if (event.button !== 0) return;
      if (wasExternalDrag || document.body.classList.contains('tab-dragging')) return;
      if (isInteractiveControl(event.target)) return;
      const tabId = getTabId(event.target);
      if (!tabId) return;
      if (!sessionsRef.current.some((session) => session.sessionId === tabId)) return;
      if (lastPointerDownTabRef.current === tabId) return;
      onTabActivateRef.current(findSlotForSession(tabId), tabId);
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('pointermove', handlePointerMove, true);
    document.addEventListener('pointerup', handlePointerUp, true);
    document.addEventListener('pointercancel', handlePointerCancel, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('pointermove', handlePointerMove, true);
      document.removeEventListener('pointerup', handlePointerUp, true);
      document.removeEventListener('pointercancel', handlePointerCancel, true);
    };
  }, []);

  const handleCloseSession = (sessionId: string): void => {
    const session = sessions.find((item) => item.sessionId === sessionId);
    if (session?.pendingConnection) {
      if (session.profileId) void closeTerminal(sessionId);
      return;
    }
    if (session?.profileId && session.reconnecting) {
      cancelSshConnection(sessionId);
      return;
    }
    setClosingSessionId(sessionId);
  };

  const confirmCloseSession = (): void => {
    if (closingSessionId) void closeTerminal(closingSessionId);
    setClosingSessionId(null);
  };

  const finishDrag = (): void => {
    setDraggingSessionId(null);
    setDropTarget(null);
    dragSourceSlotRef.current = null;
    keyboardDragRef.current = false;
    autoScrollSpeedRef.current = 0;
  };

  const resolveDraggedSessionId = (id: string): string | null => {
    const currentSessions = sessionsRef.current;
    if (currentSessions.some((session) => session.sessionId === id)) return id;
    const replacement = currentSessions.find(
      (session) => session.replacesSessionId === id || session.replacedSessionIds?.includes(id),
    );
    return replacement?.sessionId ?? null;
  };

  const handleDragStart = (event: DragStartEvent): void => {
    const nextId = String(event.active.id);
    setDraggingSessionId(nextId);
    dragSourceSlotRef.current = findSlotForSession(nextId);
    const isKeyboardDrag = typeof KeyboardEvent !== 'undefined' && event.activatorEvent instanceof KeyboardEvent;
    keyboardDragRef.current = isKeyboardDrag;
    const activatorEvent = event.activatorEvent as PointerEvent;
    dragPointerStartRef.current = {
      x: activatorEvent.clientX ?? 0,
      y: activatorEvent.clientY ?? 0,
    };

    const container = scrollRef.current;
    if (container) {
      dragStartScrollTopRef.current = container.scrollTop;
      const tab = container.querySelector<HTMLElement>(`[data-session-tab="${nextId}"]`);
      if (tab) {
        const rect = tab.getBoundingClientRect();
        dragStartPosRef.current = {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };
        dragOverlayOffsetRef.current = isKeyboardDrag
          ? { x: 0, y: 0 }
          : {
              x: dragPointerStartRef.current.x - rect.left + DRAG_OVERLAY_CURSOR_GAP,
              y: dragPointerStartRef.current.y - rect.top + DRAG_OVERLAY_CURSOR_GAP,
            };
      }
    }
  };

  const computeVerticalInsertIndex = (
    tabElements: HTMLElement[],
    activeId: string,
    targetSessions: TerminalSession[],
    pointerY: number,
    crossGroup: boolean,
  ): number => {
    const visibleTabs = crossGroup
      ? tabElements
      : tabElements.filter((tab) => tab.dataset.sessionTab !== activeId);

    let newInsertIndex = 0;
    for (let i = 0; i < visibleTabs.length; i += 1) {
      const rect = visibleTabs[i].getBoundingClientRect();
      if (pointerY > rect.top + rect.height / 2) {
        newInsertIndex = i + 1;
      }
    }
    const draggedSession = sessions.find((s) => s.sessionId === activeId);
    const pinnedCount = targetSessions.filter((s) => s.pinned).length;
    if (crossGroup) {
      return draggedSession?.pinned
        ? Math.min(newInsertIndex, pinnedCount)
        : Math.max(newInsertIndex, pinnedCount);
    }
    const minInsertIndex = draggedSession?.pinned ? 0 : pinnedCount;
    return Math.max(minInsertIndex, newInsertIndex);
  };

  const handleDragMove = (event: DragMoveEvent): void => {
    if (!draggingSessionId) return;
    const activeId = resolveDraggedSessionId(draggingSessionId);
    if (!activeId) {
      onTabDragCancel?.();
      setDropTarget(null);
      return;
    }

    const isKeyboardDrag = keyboardDragRef.current;
    const container = scrollRef.current;
    const scrollDeltaY = container ? container.scrollTop - dragStartScrollTopRef.current : 0;
    const currentY = dragStartPosRef.current.y + event.delta.y - scrollDeltaY;
    const pointerX = dragPointerStartRef.current.x + event.delta.x;
    const pointerY = dragPointerStartRef.current.y + event.delta.y - scrollDeltaY;
    const sourceSlot = dragSourceSlotRef.current;

    if (isKeyboardDrag) {
      autoScrollSpeedRef.current = 0;
    } else {
      onTabDragMove?.(activeId, sourceSlot, pointerX, pointerY);
      if (container) {
        const containerRect = container.getBoundingClientRect();
        const edgeSize = 36;
        if (pointerX >= containerRect.left && pointerX <= containerRect.right) {
          if (pointerY < containerRect.top + edgeSize) {
            autoScrollSpeedRef.current = -Math.max(2, Math.ceil((containerRect.top + edgeSize - pointerY) / 4));
          } else if (pointerY > containerRect.bottom - edgeSize) {
            autoScrollSpeedRef.current = Math.max(2, Math.ceil((pointerY - (containerRect.bottom - edgeSize)) / 4));
          } else {
            autoScrollSpeedRef.current = 0;
          }
        } else {
          autoScrollSpeedRef.current = 0;
        }
      }
    }

    const sidebarRect = sidebarRef.current?.getBoundingClientRect();
    const isInsideSidebar = isKeyboardDrag
      ? true
      : Boolean(
          sidebarRect
          && sidebarRect.width > 0
          && sidebarRect.height > 0
          && pointerX >= sidebarRect.left
          && pointerX <= sidebarRect.right
          && pointerY >= sidebarRect.top
          && pointerY <= sidebarRect.bottom,
        );

    if (!container || !isInsideSidebar) {
      setDropTarget(null);
      return;
    }

    const compareY = isKeyboardDrag ? currentY : pointerY;
    if (groups) {
      const groupNodes = Array.from(container.querySelectorAll<HTMLElement>('[data-terminal-side-group]'));
      let matchedNode: HTMLElement | null = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const node of groupNodes) {
        const rect = node.getBoundingClientRect();
        if (compareY >= rect.top && compareY <= rect.bottom) {
          matchedNode = node;
          break;
        }
        const distance = compareY < rect.top ? rect.top - compareY : compareY - rect.bottom;
        if (distance < bestDistance) {
          bestDistance = distance;
          matchedNode = node;
        }
      }
      const targetSlot = matchedNode?.dataset.terminalSideGroup ?? null;
      const targetGroup = targetSlot ? groups.find((g) => g.id === targetSlot) : null;
      if (!matchedNode || !targetSlot || !targetGroup) {
        setDropTarget(null);
        return;
      }
      const tabs = Array.from(matchedNode.querySelectorAll<HTMLElement>('[data-session-tab]'));
      const crossGroup = sourceSlot !== null && sourceSlot !== targetSlot;
      const nextIndex = computeVerticalInsertIndex(tabs, activeId, targetGroup.sessions, compareY, crossGroup);
      setDropTarget({ slot: targetSlot, insertIndex: nextIndex });
      return;
    }

    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[data-session-tab]'));
    const nextIndex = computeVerticalInsertIndex(tabs, activeId, sessions, compareY, false);
    setDropTarget({ slot: null, insertIndex: nextIndex });
  };

  const handleDragEnd = (event: DragEndEvent): void => {
    const activeId = resolveDraggedSessionId(String(event.active.id));
    if (!activeId) {
      onTabDragCancel?.();
      finishDrag();
      return;
    }

    const sourceSlot = dragSourceSlotRef.current;
    const scrollDeltaY = (scrollRef.current?.scrollTop ?? dragStartScrollTopRef.current) - dragStartScrollTopRef.current;
    const pointerX = dragPointerStartRef.current.x + event.delta.x;
    const pointerY = dragPointerStartRef.current.y + event.delta.y - scrollDeltaY;
    const splitHandled = keyboardDragRef.current
      ? false
      : (onTabDragEnd?.(activeId, sourceSlot, pointerX, pointerY) ?? false);

    if (!splitHandled && dropTarget) {
      if (groups && sourceSlot && dropTarget.slot && dropTarget.slot !== sourceSlot) {
        onTabMoveToGroup?.(activeId, sourceSlot, dropTarget.slot, dropTarget.insertIndex);
      } else {
        const targetSessions = groups && dropTarget.slot
          ? (groups.find((g) => g.id === dropTarget.slot)?.sessions ?? sessions)
          : sessions;
        const draggedSession = targetSessions.find((s) => s.sessionId === activeId);
        const pinnedCount = targetSessions.filter((s) => s.pinned).length;
        if (draggedSession?.pinned && dropTarget.insertIndex >= pinnedCount) {
          togglePin(activeId);
        }
        onTabReorder(sourceSlot, activeId, dropTarget.insertIndex);
      }
    }
    finishDrag();
  };

  const handleDragCancel = (): void => {
    onTabDragCancel?.();
    finishDrag();
  };

  const draggingSession = draggingSessionId
    ? (sessions.find((s) => s.sessionId === draggingSessionId)
      ?? sessions.find((s) => s.replacesSessionId === draggingSessionId || s.replacedSessionIds?.includes(draggingSessionId))
      ?? null)
    : null;
  const effectiveDraggingSessionId = draggingSession?.sessionId ?? draggingSessionId;

  const closingSession = closingSessionId
    ? (sessions.find((s) => s.sessionId === closingSessionId) ?? null)
    : null;

  useEffect(() => {
    if (closingSessionId && !closingSession) {
      setClosingSessionId(null);
    }
  }, [closingSession, closingSessionId]);

  const shouldHide = !groups && !focusEnabled && sessions.length === 1 && terminalHideSingleTabBar && !sessions[0]?.pendingConnection;
  if (shouldHide) return null;

  const activeTab = sessions.find((session) => session.sessionId === activeSessionId);
  const canCloseCurrent = Boolean(activeTab && !activeTab.pendingConnection && !activeTab.reconnecting);
  const splitTarget = activeTab && !activeTab.pendingConnection ? activeTab.sessionId : null;
  const actionsLabel = t('terminal.tab.moreActions');

  const renderActionsMenu = (): React.ReactNode => (
    <DropdownMenu onOpenChange={setActionsOpen}>
      <DropdownMenuTrigger
        render={(
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="shrink-0 aria-expanded:bg-accent"
          />
        )}
        aria-label={actionsLabel}
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <EllipsisIcon aria-hidden="true" className="text-app-text-soft" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={position === 'left' ? 'start' : 'end'}
        className="w-max max-w-[calc(100vw-16px)]"
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <DropdownMenuGroup>
          <DropdownMenuItem size="sm" onClick={() => onNewTabClick()}>{t('terminal.newSession.title')}</DropdownMenuItem>
          {onSwitchTab && <DropdownMenuItem size="sm" onClick={onSwitchTab}>{t('terminal.tabSwitcher.title')}</DropdownMenuItem>}
          {onConfigureBroadcast && (
            <DropdownMenuItem size="sm" onClick={onConfigureBroadcast}>
              {t('terminal.broadcast.configure')}
            </DropdownMenuItem>
          )}
        </DropdownMenuGroup>
        {onSplitTab && (
          <>
            <DropdownMenuSeparator inset />
            <DropdownMenuGroup>
              <DropdownMenuItem
                size="sm"
                disabled={!splitTarget || (actionsOpen && !canSplitTab?.('right'))}
                onClick={() => { if (splitTarget) onSplitTab(splitTarget, 'right'); }}
              >
                {t('terminal.tab.splitRight')}
              </DropdownMenuItem>
              <DropdownMenuItem
                size="sm"
                disabled={!splitTarget || (actionsOpen && !canSplitTab?.('bottom'))}
                onClick={() => { if (splitTarget) onSplitTab(splitTarget, 'bottom'); }}
              >
                {t('terminal.tab.splitDown')}
              </DropdownMenuItem>
              {groups && onArrangePanes && (
                <>
                  <DropdownMenuItem size="sm" onClick={() => onArrangePanes('terminalZoomPane')}>
                    {t(paneZoom?.zoomed ? 'terminal.tab.restoreZoom' : 'terminal.tab.maximizePane')}
                    {paneZoom?.shortcut && <DropdownMenuShortcut>{paneZoom.shortcut}</DropdownMenuShortcut>}
                  </DropdownMenuItem>
                  <DropdownMenuItem size="sm" disabled={paneZoom?.zoomed} onClick={() => onArrangePanes('terminalEqualizePanes')}>
                    {t('settings.shortcuts.terminalEqualizePanes')}
                  </DropdownMenuItem>
                  <DropdownMenuItem size="sm" disabled={paneZoom?.zoomed} onClick={() => onArrangePanes('terminalSwapPane')}>
                    {t('settings.shortcuts.terminalSwapPane')}
                  </DropdownMenuItem>
                </>
              )}
              {groups && onUnsplit && (
                <DropdownMenuItem size="sm" onClick={onUnsplit}>{t('terminal.tab.unsplit')}</DropdownMenuItem>
              )}
            </DropdownMenuGroup>
          </>
        )}
        <DropdownMenuSeparator inset />
        <DropdownMenuGroup>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className="px-2.5 py-1.5 text-xs leading-4">
              {t('terminal.tab.position')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent side={position === 'right' ? 'left' : 'right'}>
              <DropdownMenuRadioGroup
                value={terminalTabPosition}
                onValueChange={(value) => setTerminalTabPosition(value as TerminalTabPosition)}
              >
                {(['top', 'left', 'right'] as const).map((nextPosition) => (
                  <DropdownMenuRadioItem key={nextPosition} value={nextPosition} className="px-2.5 py-1.5 pr-8 text-xs leading-4">
                    {t(`terminal.tab.position.${nextPosition}`)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuGroup>
        <DropdownMenuSeparator inset />
        <DropdownMenuGroup>
          <DropdownMenuItem
            size="sm"
            disabled={!canCloseCurrent}
            onClick={() => { if (canCloseCurrent && activeTab) handleCloseSession(activeTab.sessionId); }}
          >
            {t('terminal.tab.closeCurrent')}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const renderSessionList = (
    listSessions: TerminalSession[],
    slot: TerminalGroupSlot | null,
    groupActiveSessionId: string | null,
    groupFocused: boolean,
  ): React.ReactNode => {
    const sourceSlot = dragSourceSlotRef.current;
    const isTargetList = dropTarget !== null && dropTarget.slot === slot;
    const isSourceList = effectiveDraggingSessionId !== null && sourceSlot === slot;
    const draggedOriginalIndex = isSourceList && effectiveDraggingSessionId
      ? listSessions.findIndex((s) => s.sessionId === effectiveDraggingSessionId)
      : -1;
    const visibleTabCount = listSessions.length - (draggedOriginalIndex >= 0 ? 1 : 0);
    const effectiveInsertIndex = isTargetList
      && !(isSourceList && dropTarget.insertIndex === draggedOriginalIndex)
      ? dropTarget.insertIndex
      : null;

    return (
      <div
        role="tablist"
        aria-orientation="vertical"
        className="flex flex-col gap-0.5"
      >
        {listSessions.map((session, index) => {
          const isDragging = effectiveDraggingSessionId === session.sessionId;
          const visibleIndex = isDragging
            ? -1
            : index - (draggedOriginalIndex >= 0 && draggedOriginalIndex < index ? 1 : 0);
          const isLastVisible = visibleIndex === visibleTabCount - 1;
          const isFocusedActive = slot === null
            ? activeSessionId === session.sessionId
            : groupFocused && groupActiveSessionId === session.sessionId;
          const isPaneActive = slot !== null && !groupFocused && groupActiveSessionId === session.sessionId;

          return (
            <SideSortableTab
              key={session.sessionId}
              session={session}
              active={isFocusedActive}
              paneActive={isPaneActive}
              onActivate={(sessionId) => onTabActivate(slot, sessionId)}
              onContextMenu={(s, x, y) => onTabContextMenu?.(s, x, y, slot)}
              onClose={handleCloseSession}
              onTogglePin={togglePin}
              showDropIndicatorTop={effectiveInsertIndex !== null && visibleIndex >= 0 && effectiveInsertIndex === visibleIndex}
              showDropIndicatorBottom={effectiveInsertIndex !== null && isLastVisible && effectiveInsertIndex === visibleTabCount}
            />
          );
        })}
      </div>
    );
  };

  const ExpandIcon = position === 'right' ? ChevronsLeftIcon : ChevronsRightIcon;
  const CollapseIcon = position === 'right' ? ChevronsRightIcon : ChevronsLeftIcon;

  const confirmDialog = (
    <ConfirmationDialog
      open={Boolean(closingSession)}
      onOpenChange={(open) => {
        if (!open) setClosingSessionId(null);
      }}
      title={t('terminal.tab.closeConfirmTitle')}
      description={closingSession ? t('terminal.tab.closeConfirmMessage', { title: closingSession.title }) : ''}
      confirmLabel={t('common.close')}
      confirmVariant="destructive"
      onConfirm={confirmCloseSession}
    >
      {closingSession && <TerminalCloseDetails sessions={[closingSession]} />}
    </ConfirmationDialog>
  );

  if (collapsed) {
    return (
      <aside
        ref={sidebarRef}
        data-terminal-side-tab-bar={position}
        data-collapsed="true"
        className={cn(
          'flex h-full w-9 shrink-0 flex-col items-center bg-muted/35',
          position === 'left' ? 'border-r-[0.5px] border-border/50' : 'border-l-[0.5px] border-border/50',
        )}
      >
        <TooltipProvider>
          <div
            data-terminal-side-tab-header
            className="flex h-8 w-full shrink-0 items-center justify-center border-b-[0.5px] border-border/50"
          >
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t('terminal.tab.expandSidebar')}
                    onClick={() => setCollapsed(false)}
                  />
                )}
              >
                <ExpandIcon aria-hidden="true" className="text-muted-foreground" />
              </TooltipTrigger>
              <TooltipContent side={position === 'left' ? 'right' : 'left'}>
                {t('terminal.tab.expandSidebar')}
              </TooltipContent>
            </Tooltip>
          </div>
          <div className="flex shrink-0 flex-col items-center pt-1">
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t('terminal.newSession.title')}
                    onClick={() => onNewTabClick()}
                  />
                )}
              >
                <PlusIcon aria-hidden="true" className="text-muted-foreground" />
              </TooltipTrigger>
              <TooltipContent side={position === 'left' ? 'right' : 'left'}>
                {t('terminal.newSession.title')}
              </TooltipContent>
            </Tooltip>
          </div>
          <ScrollArea viewportRef={scrollRef} vertical horizontal={false} size="thin" className="min-h-0 w-full flex-1">
            <div role="tablist" aria-orientation="vertical" className="flex flex-col items-center gap-1 px-1 py-1">
              {(groups ?? [{ id: null, index: 0, sessions, activeSessionId, focused: true, zoomed: false }]).map((entry, entryIdx) => (
                <React.Fragment key={entry.id ?? 'single'}>
                  {entryIdx > 0 && <div className="my-0.5 h-[0.5px] w-4 bg-border/50" />}
                  {entry.sessions.map((session) => {
                    const isSelected = entry.id === null
                      ? activeSessionId === session.sessionId
                      : entry.focused && entry.activeSessionId === session.sessionId;
                    const isPaneVisible = entry.id !== null && !entry.focused && entry.activeSessionId === session.sessionId;
                    const isLocal = session.host === 'local' && session.port === 0;
                    const badgeClass = session.status === 'error' || session.unreadCommand === 'failed'
                      ? 'bg-destructive'
                      : session.status === 'disconnected'
                        ? 'bg-muted-foreground/60'
                        : session.status === 'connecting' && !session.pendingConnection
                          ? 'bg-app-warning'
                          : session.unreadCommand === 'completed'
                            ? 'bg-app-success'
                            : null;
                    return (
                      <Tooltip key={session.sessionId}>
                        <TooltipTrigger
                          render={(
                            <button
                              type="button"
                              role="tab"
                              aria-selected={isSelected}
                              aria-label={session.title}
                              data-session-tab={session.sessionId}
                              onClick={() => onTabActivate(entry.id, session.sessionId)}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                if (!session.pendingConnection) {
                                  onTabContextMenu?.(session, e.clientX, e.clientY, entry.id);
                                }
                              }}
                              className={cn(
                                'relative flex size-6.5 items-center justify-center rounded-md text-[10px] font-medium leading-none tracking-tight transition-colors',
                                isSelected
                                  ? 'bg-app-tab-active font-semibold text-foreground'
                                  : isPaneVisible
                                    ? 'bg-accent/60 text-foreground'
                                    : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground',
                              )}
                              style={session.color ? {
                                backgroundColor: `color-mix(in srgb, ${session.color} ${isSelected ? 18 : isPaneVisible ? 13 : 9}%, transparent)`,
                              } : undefined}
                            />
                          )}
                        >
                          {session.pendingConnection ? (
                            <Spinner className="size-3 text-app-warning" />
                          ) : session.ptyInfo?.sandboxBinding ? (
                            <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-app-success" />
                          ) : isLocal ? (
                            <TerminalIcon aria-hidden="true" className="size-3.5" />
                          ) : (
                            <span aria-hidden="true" className="tabular-nums">
                              {getCollapsedTabMonogram(session)}
                            </span>
                          )}
                          {badgeClass && (
                            <span
                              aria-hidden="true"
                              data-slot="collapsed-tab-badge"
                              className={cn(
                                'absolute top-0.5 right-0.5 size-1.5 rounded-full',
                                badgeClass,
                              )}
                            />
                          )}
                        </TooltipTrigger>
                        <TooltipContent side={position === 'left' ? 'right' : 'left'}>
                          {entry.id !== null ? `${t('terminal.tab.paneGroup', { index: entry.index })} · ${session.title}` : session.title}
                        </TooltipContent>
                      </Tooltip>
                    );
                  })}
                </React.Fragment>
              ))}
            </div>
          </ScrollArea>
          <div className="flex shrink-0 flex-col items-center gap-1 pb-1.5 pt-1">
            {paneZoom?.zoomed && onArrangePanes && (
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="plain"
                      size="icon-xs"
                      data-slot="terminal-pane-zoom"
                      data-zoomed="true"
                      aria-pressed
                      aria-label={t('terminal.tab.restoreZoom')}
                      onClick={() => onArrangePanes('terminalZoomPane')}
                      className="bg-app-primary/12 text-app-primary hover:bg-app-primary/20"
                    />
                  )}
                >
                  <Minimize2Icon aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent side={position === 'left' ? 'right' : 'left'}>
                  {t('terminal.tab.restoreZoomTooltip', { count: Math.max(1, paneZoom.paneCount - 1) })}
                </TooltipContent>
              </Tooltip>
            )}
            {renderActionsMenu()}
          </div>
        </TooltipProvider>
        {confirmDialog}
      </aside>
    );
  }

  const resizeHandle = (
    <div
      data-slot="terminal-side-tab-divider"
      role="separator"
      tabIndex={0}
      aria-label={t('terminal.tab.resizeSidebar')}
      aria-orientation="vertical"
      aria-valuemin={MIN_TERMINAL_SIDE_TAB_WIDTH}
      aria-valuemax={MAX_TERMINAL_SIDE_TAB_WIDTH}
      aria-valuenow={sideWidth}
      data-separator={separatorState}
      className={cn(
        RESIZABLE_HANDLE_CLASS_NAME,
        splitPaneDividerClassName('horizontal', 'default'),
        'relative w-[0.5px] shrink-0 cursor-col-resize touch-none before:absolute before:inset-y-0 before:left-1/2 before:w-2 before:-translate-x-1/2',
      )}
      onPointerEnter={() => { if (!resizeDragRef.current) setSeparatorState('hover'); }}
      onPointerLeave={() => { if (!resizeDragRef.current) setSeparatorState(undefined); }}
      onDoubleClick={() => setSideWidth(DEFAULT_TERMINAL_SIDE_TAB_WIDTH)}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        resizeDragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: sideWidth };
        setSeparatorState('active');
      }}
      onPointerMove={(e) => {
        if (resizeDragRef.current?.pointerId !== e.pointerId) return;
        const delta = e.clientX - resizeDragRef.current.startX;
        const nextWidth = position === 'left'
          ? resizeDragRef.current.startWidth + delta
          : resizeDragRef.current.startWidth - delta;
        setSideWidth(nextWidth);
      }}
      onPointerUp={(e) => {
        if (resizeDragRef.current?.pointerId !== e.pointerId) return;
        resizeDragRef.current = null;
        setSeparatorState(e.currentTarget.matches(':hover') ? 'hover' : undefined);
        if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
      }}
      onLostPointerCapture={() => {
        if (resizeDragRef.current) {
          resizeDragRef.current = null;
          setSeparatorState(undefined);
        }
      }}
      onPointerCancel={() => {
        resizeDragRef.current = null;
        setSeparatorState(undefined);
      }}
      onKeyDown={(e) => {
        const delta = e.key === 'ArrowRight' ? 12 : e.key === 'ArrowLeft' ? -12 : 0;
        if (delta !== 0) {
          e.preventDefault();
          setSideWidth(sideWidth + (position === 'left' ? delta : -delta));
        } else if (e.key === 'Home') {
          e.preventDefault();
          setSideWidth(MIN_TERMINAL_SIDE_TAB_WIDTH);
        } else if (e.key === 'End') {
          e.preventDefault();
          setSideWidth(MAX_TERMINAL_SIDE_TAB_WIDTH);
        }
      }}
    />
  );

  return (
    <>
      <aside
        ref={sidebarRef}
        data-terminal-side-tab-bar={position}
        data-collapsed="false"
        style={{ width: sideWidth }}
        className="flex h-full shrink-0 flex-col bg-muted/35 select-none"
      >
        <div
          data-terminal-side-tab-header
          className="flex h-8 shrink-0 items-center justify-between gap-1 border-b-[0.5px] border-border/50 pl-2 pr-1"
        >
          <div className="flex min-w-0 items-center gap-1">
            <span className="truncate text-xs font-medium text-muted-foreground">
              {t('section.terminal')}
            </span>
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/70">
              {sessions.length}
            </span>
          </div>
          <TooltipProvider>
            <div className="flex shrink-0 items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t('terminal.newSession.title')}
                      onClick={() => onNewTabClick()}
                    />
                  )}
                >
                  <PlusIcon aria-hidden="true" className="text-muted-foreground" />
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('terminal.newSession.title')}</TooltipContent>
              </Tooltip>
              {renderActionsMenu()}
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t('terminal.tab.collapseSidebar')}
                      onClick={() => setCollapsed(true)}
                    />
                  )}
                >
                  <CollapseIcon aria-hidden="true" className="text-muted-foreground" />
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('terminal.tab.collapseSidebar')}</TooltipContent>
              </Tooltip>
            </div>
          </TooltipProvider>
        </div>

        {paneZoom?.zoomed && onArrangePanes && (
          <div className="shrink-0 border-b-[0.5px] border-border/50 px-1 py-1">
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
                      onClick={() => onArrangePanes('terminalZoomPane')}
                      className="w-full justify-start bg-app-primary/12 text-app-primary hover:bg-app-primary/20"
                    />
                  )}
                >
                  <Minimize2Icon aria-hidden="true" />
                  <span className="truncate">{t('terminal.tab.paneMaximized')}</span>
                  <span className="ml-auto shrink-0 tabular-nums">{paneZoom.paneIndex}/{paneZoom.paneCount}</span>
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
                <TooltipContent side={position === 'left' ? 'right' : 'left'}>
                  <span>
                    {t('terminal.tab.restoreZoomTooltip', { count: Math.max(1, paneZoom.paneCount - 1) })}
                  </span>
                  {paneZoom.shortcut && (
                    <Kbd className="in-data-[slot=tooltip-content]:bg-muted in-data-[slot=tooltip-content]:text-muted-foreground">
                      {paneZoom.shortcut}
                    </Kbd>
                  )}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
        )}

        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          autoScroll={false}
          onDragStart={handleDragStart}
          onDragMove={handleDragMove}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          <SortableContext items={allSortableIds} strategy={() => null}>
            <ScrollArea
              viewportRef={scrollRef}
              vertical
              horizontal={false}
              size="thin"
              className="min-h-0 flex-1"
            >
              <div
                className="flex min-h-full flex-col gap-1 p-1"
                onDoubleClick={(e) => {
                  if ((e.target as HTMLElement).closest('[data-session-tab], [data-terminal-side-group-header], button')) return;
                  onNewTabClick();
                }}
              >
                {groups ? (
                  groups.map((group) => (
                    <div
                      key={group.id}
                      data-terminal-side-group={group.id}
                      data-focused={group.focused ? 'true' : undefined}
                      className={cn(
                        'flex flex-col gap-0.5 rounded-md transition-colors',
                        dropTarget?.slot === group.id && dragSourceSlotRef.current !== group.id && 'bg-app-primary/8',
                      )}
                    >
                      <div
                        data-terminal-side-group-header={group.id}
                        className="group/side-group flex h-5 items-center justify-between gap-1 px-1"
                      >
                        <button
                          type="button"
                          onClick={() => onFocusGroup?.(group.id)}
                          className={cn(
                            'flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-0.5 text-left text-[11px] font-medium transition-colors',
                            group.focused
                              ? 'text-foreground'
                              : 'text-muted-foreground/80 hover:text-foreground',
                          )}
                        >
                          <span className="truncate">{t('terminal.tab.paneGroup', { index: group.index })}</span>
                          <span className="shrink-0 tabular-nums text-muted-foreground/60">({group.sessions.length})</span>
                        </button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t('terminal.newSession.title')}
                          onClick={() => onNewTabClick(group.id)}
                          className="size-5 opacity-0 transition-opacity group-focus-within/side-group:opacity-100 group-hover/side-group:opacity-100"
                        >
                          <PlusIcon aria-hidden="true" className="size-3 text-muted-foreground" />
                        </Button>
                      </div>
                      {renderSessionList(group.sessions, group.id, group.activeSessionId, group.focused)}
                    </div>
                  ))
                ) : (
                  renderSessionList(sessions, null, activeSessionId, true)
                )}
              </div>
            </ScrollArea>
          </SortableContext>
          {typeof document === 'undefined'
            ? null
            : createPortal(
                <DragOverlay dropAnimation={null} modifiers={[snapOverlayTopLeftToCursor]}>
                  {draggingSession && (
                    <div className="group/session-tab-slot relative w-full" inert>
                      <SideSessionTab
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
        {confirmDialog}
      </aside>
      {resizeHandle}
    </>
  );
};
