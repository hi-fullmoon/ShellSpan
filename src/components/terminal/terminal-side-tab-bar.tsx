import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  Link2Icon,
  LockIcon,
  PinIcon,
  PlusIcon,
  RadioTowerIcon,
  ServerIcon,
  TerminalIcon,
  XIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import { useTabBarEmptySpaceDoubleClick } from '@/hooks/useTabBarEmptySpaceDoubleClick';
import { getShortcutKeys } from '@/lib/shortcuts';
import { TrackpadSafePointerSensor } from '@/lib/trackpad-safe-pointer-sensor';
import {
  DEFAULT_SHORTCUTS,
  DEFAULT_TERMINAL_SIDE_TAB_WIDTH,
  MAX_TERMINAL_SIDE_TAB_WIDTH,
  MIN_TERMINAL_SIDE_TAB_WIDTH,
  useAppStore,
} from '@/stores/appStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { RESIZABLE_HANDLE_CLASS_NAME } from '@/components/ui/resizable';
import { ScrollArea } from '@/components/ui/scroll-area';
import { splitPaneDividerClassName } from '@/components/ui/split-pane';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { terminalRegistry } from './registry/terminal-registry';
import type { TerminalGroupSlot, TerminalSplitDirection } from './terminal-split';
import {
  TerminalAgentActiveIndicator,
  sessionStatusDotClass,
} from './terminal-tab-bar';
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

function isLocalSession(session: Pick<TerminalSession, 'host' | 'port'>): boolean {
  return session.host === 'local' && session.port === 0;
}

interface CollapsedSessionIconProps {
  session: TerminalSession;
  className?: string;
}

const CollapsedSessionIcon: React.FC<CollapsedSessionIconProps> = ({ session, className }) => {
  const disconnected = session.status === 'disconnected' && !session.pendingConnection;
  const sandboxPresentation = useSandboxTabPresentation(session);
  if (session.pendingConnection) {
    return <Spinner className={cn('size-3.5 shrink-0 text-app-warning', className)} />;
  }
  if (sandboxPresentation.isSandbox) {
    return (
      <SandboxTabIcon
        visualState={sandboxPresentation.visualState}
        collapsed
        className={className}
      />
    );
  }
  const colorStyle = session.color
    ? { color: `color-mix(in srgb, ${session.color} 78%, currentColor)` }
    : undefined;
  if (isLocalSession(session)) {
    return (
      <TerminalIcon
        aria-hidden="true"
        data-collapsed-tab-icon="local"
        className={cn('size-3.5 shrink-0', disconnected && 'opacity-55', className)}
        style={colorStyle}
      />
    );
  }
  return (
    <ServerIcon
      aria-hidden="true"
      data-collapsed-tab-icon="remote"
      className={cn('size-3.5 shrink-0', disconnected && 'opacity-55', className)}
      style={colorStyle}
    />
  );
};

export interface TerminalSideTabGroup {
  id: TerminalGroupSlot;
  index: number;
  sessions: TerminalSession[];
  activeSessionId: string | null;
  focused: boolean;
  zoomed: boolean;
}

export interface TerminalSideTabBarProps {
  hiddenInFocus?: boolean;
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
  const showTrailingIndicatorInActionSlot = !canUnpin && !canCancel
    && (agentActiveInBackground || linkedIndicator || Boolean(session.unreadCommand));

  const tab = (
    <div
      role="tab"
      tabIndex={0}
      aria-selected={active}
      aria-busy={session.pendingConnection || undefined}
      aria-label={session.readOnly ? `${session.title} · ${t('terminal.inputLock.label')}` : session.title}
      data-session-tab={session.sessionId}
      data-pane-active={paneActive ? 'true' : undefined}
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
        'relative flex h-7 w-full cursor-default items-center gap-1 rounded-md px-1.5 text-left text-xs outline-none transition-colors select-none',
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
      <div
        className={cn(
          'flex min-w-0 flex-1 items-center gap-1',
          hasAction && !dragPreview && 'pr-5',
          sandboxPresentation.isSandbox && sandboxPresentation.visualState === 'disconnected' && 'opacity-65',
        )}
      >
        {session.pendingConnection ? (
          <Spinner className="size-3 shrink-0 text-app-warning" />
        ) : sandboxPresentation.isSandbox ? (
          <SandboxTabIcon visualState={sandboxPresentation.visualState} />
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
        {agentWaitingForUser && (
          <span
            data-slot="terminal-agent-handoff-indicator"
            role="img"
            aria-label={t('terminal.agentLease.waitingForUserAction')}
            className="size-2 shrink-0 rounded-full bg-app-warning motion-safe:animate-pulse"
          />
        )}
        {session.readOnly && (
          <span data-terminal-input-lock className="inline-flex shrink-0 items-center text-muted-foreground">
            <LockIcon aria-hidden="true" className="size-3" />
          </span>
        )}
        {broadcastTarget && (
          <span
            role="img"
            aria-label={t('terminal.broadcast.target')}
            className="inline-flex shrink-0 items-center text-app-warning"
          >
            <RadioTowerIcon aria-hidden="true" className="size-3" />
          </span>
        )}
        {session.recording?.active && (
          <span
            role="img"
            aria-label={t('terminal.recording.active')}
            className="inline-flex shrink-0 items-center text-app-error motion-safe:animate-pulse"
          >
            <CircleDotIcon aria-hidden="true" className="size-3" />
          </span>
        )}
        {session.unreadCommand && (session.pinned || session.pendingConnection) && (
          <span
            role="img"
            aria-label={t(session.unreadCommand === 'failed' ? 'terminal.commandBlock.failed' : 'terminal.commandBlock.completed')}
            className={cn('size-1.5 shrink-0 rounded-full', session.unreadCommand === 'failed' ? 'bg-destructive' : 'bg-app-success')}
          />
        )}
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
      <TooltipContent side="right" className="py-1.5">
        <SandboxTabTooltipContent title={session.title} presentation={sandboxPresentation} />
      </TooltipContent>
    </Tooltip>
  ) : tab;

  return (
    <>
      {renderedTab}
      {hasAction && !dragPreview && (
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
            'session-tab-action group/close right-1! rounded-md text-muted-foreground/80 hover:bg-background/70 hover:text-foreground',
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
              ) : linkedIndicator && !canCancel ? (
                <span
                  data-slot="sandbox-tab-linked"
                  role="img"
                  aria-label={t('terminal.sandbox.linkedToActiveAi')}
                  className="flex size-4 items-center justify-center text-app-success group-hover/session-tab-slot:hidden group-focus-within/session-tab-slot:hidden"
                >
                  <Link2Icon aria-hidden="true" className="size-3" />
                </span>
              ) : session.unreadCommand && !canCancel ? (
                <span
                  role="img"
                  aria-label={t(session.unreadCommand === 'failed' ? 'terminal.commandBlock.failed' : 'terminal.commandBlock.completed')}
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

interface CollapsedSortableTabProps {
  session: TerminalSession;
  paneIndex: number | null;
  active: boolean;
  paneActive?: boolean;
  anyDragging: boolean;
  showDropIndicatorTop?: boolean;
  showDropIndicatorBottom?: boolean;
  onActivate: (sessionId: string) => void;
  onContextMenu: (session: TerminalSession, x: number, y: number) => void;
}

const CollapsedSortableTab: React.FC<CollapsedSortableTabProps> = ({
  session,
  paneIndex,
  active,
  paneActive = false,
  anyDragging,
  showDropIndicatorTop = false,
  showDropIndicatorBottom = false,
  onActivate,
  onContextMenu,
}) => {
  const { t } = useI18n();
  const sandboxPresentation = useSandboxTabPresentation(session);
  const {
    agentActiveInBackground,
    agentWaitingForUser,
    broadcastTarget,
  } = useTerminalTabIndicators(session, active);

  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: session.sessionId,
    disabled: session.pendingConnection,
    attributes: { role: 'group' },
  });
  const setSortableRef = React.useCallback((element: HTMLDivElement | null) => {
    setNodeRef(element);
    setActivatorNodeRef(element);
  }, [setNodeRef, setActivatorNodeRef]);

  const statusBadge = session.recording?.active
    ? { kind: 'recording', className: 'bg-app-error motion-safe:animate-pulse' }
    : agentActiveInBackground
      ? { kind: 'agent', className: 'bg-(--terminal-agent-glow) motion-safe:animate-pulse' }
      : session.status === 'error' || session.unreadCommand === 'failed'
        ? { kind: 'error', className: 'bg-destructive' }
        : session.status === 'connecting' && !session.pendingConnection
          ? { kind: 'connecting', className: 'bg-app-warning' }
          : session.unreadCommand === 'completed'
            ? { kind: 'unread', className: 'bg-app-success' }
            : session.status === 'disconnected'
              ? { kind: 'disconnected', className: 'bg-muted-foreground/65' }
              : null;

  const metaKind = broadcastTarget
    ? 'broadcast'
    : session.readOnly
      ? 'readonly'
      : sandboxPresentation.linkedToActiveAi
        ? 'focus'
        : session.pinned
          ? 'pinned'
          : null;

  const isLocal = isLocalSession(session);
  const endpoint = !isLocal && session.host
    ? (session.username ? `${session.username}@${session.host}` : session.host)
    : null;
  const tooltipMetaParts: string[] = [];
  if (paneIndex !== null) {
    tooltipMetaParts.push(t('terminal.tab.paneGroup', { index: paneIndex }));
  }
  if (endpoint && endpoint !== session.title) {
    tooltipMetaParts.push(endpoint);
  }
  if (session.status !== 'connected') {
    tooltipMetaParts.push(t(`terminal.status.${session.status}`));
  }
  if (session.recording?.active) {
    tooltipMetaParts.push(t('terminal.recording.active'));
  }
  if (agentActiveInBackground) {
    tooltipMetaParts.push(t('terminal.agentLease.turnRunning'));
  }
  if (broadcastTarget) {
    tooltipMetaParts.push(t('terminal.broadcast.target'));
  }
  if (session.readOnly) {
    tooltipMetaParts.push(t('terminal.inputLock.label'));
  }
  if (session.unreadCommand) {
    tooltipMetaParts.push(
      t(session.unreadCommand === 'failed' ? 'terminal.commandBlock.failed' : 'terminal.commandBlock.completed'),
    );
  }
  const tooltipMeta = tooltipMetaParts.join(' · ');

  const buttonStyle = session.color
    ? {
        backgroundColor: `color-mix(in srgb, ${session.color} ${active ? 18 : paneActive ? 8 : 5}%, transparent)`,
      }
    : undefined;

  return (
    <div
      ref={setSortableRef}
      className="group/session-tab-slot relative flex w-full shrink-0 justify-center"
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
      {showDropIndicatorTop && (
        <div
          data-drop-indicator="top"
          className="pointer-events-none absolute inset-x-0.5 -top-[3px] z-10 h-0.5 rounded-full bg-app-primary"
        />
      )}
      {showDropIndicatorBottom && (
        <div
          data-drop-indicator="bottom"
          className="pointer-events-none absolute inset-x-0.5 -bottom-[3px] z-10 h-0.5 rounded-full bg-app-primary"
        />
      )}
      <Tooltip disabled={anyDragging}>
        <TooltipTrigger
          render={(
            <button
              type="button"
              role="tab"
              aria-selected={active}
              aria-busy={session.pendingConnection || undefined}
              aria-label={session.readOnly ? `${session.title} · ${t('terminal.inputLock.label')}` : session.title}
              data-session-tab={session.sessionId}
              data-pane-active={paneActive ? 'true' : undefined}
              onPointerDown={(e) => {
                if (e.button === 0) onActivate(session.sessionId);
              }}
              onMouseDown={(e) => {
                if (e.button === 0) e.preventDefault();
              }}
              onClick={(e) => {
                if (e.detail === 0) onActivate(session.sessionId);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                if (!session.pendingConnection) {
                  onContextMenu(session, e.clientX, e.clientY);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
                  e.preventDefault();
                  if (!session.pendingConnection) {
                    const rect = e.currentTarget.getBoundingClientRect();
                    onContextMenu(session, rect.left, rect.bottom);
                  }
                }
              }}
              className={cn(
                'relative flex size-6.5 shrink-0 cursor-default items-center justify-center rounded-md outline-none transition-colors select-none',
                active
                  ? 'bg-app-tab-active text-foreground'
                  : paneActive
                    ? 'bg-accent/55 text-foreground/85'
                    : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground',
                isDragging && 'opacity-50',
              )}
              style={buttonStyle}
            />
          )}
        >
          <CollapsedSessionIcon session={session} />
          {statusBadge && (
            <span
              aria-hidden="true"
              data-slot="collapsed-tab-badge"
              data-badge-kind={statusBadge.kind}
              className={cn(
                'pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full ring-[1.5px] ring-background',
                statusBadge.className,
              )}
            />
          )}
          {metaKind && (
            <span
              aria-hidden="true"
              data-slot="collapsed-tab-meta"
              data-meta-kind={metaKind}
              className="pointer-events-none absolute right-0 bottom-0 flex size-3 items-center justify-center rounded-sm bg-background/85"
            >
              {metaKind === 'broadcast' && <RadioTowerIcon className="size-2 text-app-warning" />}
              {metaKind === 'readonly' && <LockIcon className="size-2 text-muted-foreground" />}
              {metaKind === 'focus' && <Link2Icon className="size-2 text-app-success" />}
              {metaKind === 'pinned' && <PinIcon className="size-2 text-muted-foreground/85" />}
            </span>
          )}
        </TooltipTrigger>
        <TooltipContent
          side="right"
          className="flex-col items-start gap-0.5 py-1.5"
        >
          {sandboxPresentation.isSandbox ? (
            <SandboxTabTooltipContent title={session.title} presentation={sandboxPresentation} />
          ) : (
            <>
              <div className="flex max-w-56 items-center gap-1">
                <span
                  aria-hidden="true"
                  className={cn('size-1.5 shrink-0 rounded-full', sessionStatusDotClass(session.status))}
                />
                <span className="truncate font-medium">{session.title}</span>
                {session.pinned && (
                  <PinIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
                )}
              </div>
              {tooltipMeta && (
                <div className="max-w-56 truncate text-[11px] text-muted-foreground">
                  {tooltipMeta}
                </div>
              )}
            </>
          )}
        </TooltipContent>
      </Tooltip>
    </div>
  );
};

interface SideDropTarget {
  slot: TerminalGroupSlot | null;
  insertIndex: number;
}

function displayedPaneSessions(
  paneSessions: TerminalSession[],
  paneActiveSessionId: string | null,
): TerminalSession[] {
  const regular = paneSessions.filter((session) => !isManagedSandboxSession(session));
  const activeSandbox = paneSessions.find(
    (session) => session.sessionId === paneActiveSessionId && isManagedSandboxSession(session),
  );
  return activeSandbox ? [...regular, activeSandbox] : regular;
}

export const TerminalSideTabBar: React.FC<TerminalSideTabBarProps> = ({
  hiddenInFocus = false,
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
  const platform = usePlatform();
  const newTerminalBinding = useAppStore(
    (state) => state.shortcuts.newTerminalTab ?? DEFAULT_SHORTCUTS.newTerminalTab,
  );
  const newTerminalShortcut = newTerminalBinding ? getShortcutKeys(newTerminalBinding, platform).join(' ') : '';
  const togglePin = useTerminalStore((state) => state.togglePin);
  const agentWorkspaceEnabled = useAgentWorkspaceStore((state) => state.enabled);
  const terminalHideSingleTabBar = useAppStore((state) => state.terminalHideSingleTabBar);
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
  const resizeDragRef = useRef<{ pointerId: number; startX: number; startWidth: number; currentWidth: number } | null>(null);
  const ptyResizeDeferRef = useRef<(() => void) | null>(null);
  const releasePtyResizeDefer = (): void => {
    ptyResizeDeferRef.current?.();
    ptyResizeDeferRef.current = null;
  };

  const [draggingSessionId, setDraggingSessionId] = useState<string | null>(null);
  const [dropTarget, setDropTargetState] = useState<SideDropTarget | null>(null);
  const setDropTarget = React.useCallback((next: SideDropTarget | null) => {
    setDropTargetState((prev) => (
      prev === next || (prev && next && prev.slot === next.slot && prev.insertIndex === next.insertIndex)
        ? prev
        : next
    ));
  }, []);
  const [previewSideWidth, setPreviewSideWidth] = useState<number | null>(null);
  const [separatorState, setSeparatorState] = useState<'hover' | 'active'>();

  const {
    closingSession,
    setClosingSessionId,
    handleCloseSession,
    cleanupExitedSandboxes,
    confirmCloseSession,
  } = useTerminalTabCloseController({ sessions, activeSessionId });
  const emptySpaceDoubleClickHandlers = useTabBarEmptySpaceDoubleClick({
    enabled: true,
    excludedSelector: '[data-session-tab], [role="tablist"], [data-terminal-side-group], [data-terminal-side-group-header], button',
    onDoubleClick: () => onNewTabClick(),
  });

  const regularSessions = useMemo(
    () => sessions.filter((session) => !isManagedSandboxSession(session)),
    [sessions],
  );
  const sandboxSessions = useMemo(
    () => sessions.filter((session) => isManagedSandboxSession(session)),
    [sessions],
  );
  const displayedUnsplitSessions = useMemo(
    () => displayedPaneSessions(sessions, activeSessionId),
    [activeSessionId, sessions],
  );
  const activeSandboxEntries = useMemo<ActiveSandboxEntry[]>(() => {
    if (groups) {
      return groups.map((group) => ({
        key: group.id,
        session:
          group.sessions.find(
            (session) => session.sessionId === group.activeSessionId && isManagedSandboxSession(session),
          ) ?? null,
      }));
    }
    return [
      {
        key: 'single',
        session:
          sessions.find(
            (session) => session.sessionId === activeSessionId && isManagedSandboxSession(session),
          ) ?? null,
      },
    ];
  }, [activeSessionId, groups, sessions]);
  const exitingSandboxByKey = useExitingSandboxByKey(activeSandboxEntries);
  const paneLabelBySessionId = useMemo<Readonly<Record<string, string>> | undefined>(() => {
    if (!groups) return undefined;
    const labels: Record<string, string> = {};
    for (const group of groups) {
      const label = t('terminal.tab.paneGroup', { index: group.index });
      for (const session of group.sessions) {
        if (isManagedSandboxSession(session)) {
          labels[session.sessionId] = label;
        }
      }
    }
    return labels;
  }, [groups, t]);

  const handleActivateTab = React.useCallback((slot: TerminalGroupSlot | null, sessionId: string) => {
    onTabActivate(slot, sessionId);
    const target = sessionsRef.current.find((session) => session.sessionId === sessionId);
    syncAiPanelToSandboxSession(target);
  }, [onTabActivate]);

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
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
      ? groups.flatMap((group) => (
          displayedPaneSessions(group.sessions, group.activeSessionId).map((session) => session.sessionId)
        ))
      : displayedUnsplitSessions.map((session) => session.sessionId)
  ), [displayedUnsplitSessions, groups]);

  const findSlotForSession = (sessionId: string): TerminalGroupSlot | null => {
    const currentGroups = groupsRef.current;
    if (!currentGroups) return null;
    return currentGroups.find((group) => group.sessions.some((s) => s.sessionId === sessionId))?.id ?? null;
  };

  const handleSelectSandboxFromPopover = React.useCallback((sessionId: string) => {
    handleActivateTab(findSlotForSession(sessionId), sessionId);
  }, [handleActivateTab]);

  useEffect(() => {
    const container = scrollRef.current;
    if (!container || !activeSessionId) return;
    const target = container.querySelector<HTMLElement>(`[data-session-tab="${escapeSessionTabAttr(activeSessionId)}"]`);
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
  }, [activeSessionId, sessions.length, collapsed]);

  useTerminalTabDragEffects({
    draggingSessionId,
    scrollRef,
    autoScrollSpeedRef,
    axis: 'vertical',
  });

  useEffect(() => {
    if (collapsed) {
      resizeDragRef.current = null;
      releasePtyResizeDefer();
    }
  }, [collapsed]);

  useEffect(() => () => {
    resizeDragRef.current = null;
    releasePtyResizeDefer();
  }, []);

  useTerminalTabPointerFallback({
    sessionsRef,
    lastPointerDownTabRef,
    onFallbackActivate: (tabId) => {
      handleActivateTab(findSlotForSession(tabId), tabId);
    },
  });

  const finishDrag = (): void => {
    setDraggingSessionId(null);
    setDropTarget(null);
    dragSourceSlotRef.current = null;
    keyboardDragRef.current = false;
    autoScrollSpeedRef.current = 0;
  };

  const resolveDraggedSessionId = (id: string): string | null =>
    resolveTabSessionById(sessionsRef.current, id)?.sessionId ?? null;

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
      const tab = container.querySelector<HTMLElement>(`[data-session-tab="${escapeSessionTabAttr(nextId)}"]`);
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
      const crossGroup = sourceSlot !== null && sourceSlot !== targetSlot;
      const draggedSession = sessions.find((s) => s.sessionId === activeId);
      const targetRegular = targetGroup.sessions.filter((s) => !isManagedSandboxSession(s));
      const targetHasSandboxes = targetRegular.length !== targetGroup.sessions.length;
      if (!crossGroup && targetHasSandboxes && isManagedSandboxSession(draggedSession)) {
        setDropTarget(null);
        return;
      }
      const reorderPool = targetHasSandboxes ? targetRegular : targetGroup.sessions;
      const reorderIds = new Set(reorderPool.map((s) => s.sessionId));
      const tabs = Array.from(matchedNode.querySelectorAll<HTMLElement>('[data-session-tab]'))
        .filter((tab) => !targetHasSandboxes || reorderIds.has(tab.dataset.sessionTab ?? ''));
      const nextIndex = computeVerticalInsertIndex(tabs, activeId, reorderPool, compareY, crossGroup);
      setDropTarget({ slot: targetSlot, insertIndex: nextIndex });
      return;
    }

    const draggedSession = sessions.find((s) => s.sessionId === activeId);
    if (sandboxSessions.length > 0 && isManagedSandboxSession(draggedSession)) {
      setDropTarget(null);
      return;
    }

    const reorderPool = sandboxSessions.length > 0 ? regularSessions : sessions;
    const reorderIds = new Set(reorderPool.map((s) => s.sessionId));
    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[data-session-tab]'))
      .filter((tab) => sandboxSessions.length === 0 || reorderIds.has(tab.dataset.sessionTab ?? ''));
    const nextIndex = computeVerticalInsertIndex(tabs, activeId, reorderPool, compareY, false);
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
        const targetGroup = groups.find((g) => g.id === dropTarget.slot);
        let mappedCrossIndex = dropTarget.insertIndex;
        if (targetGroup) {
          const draggedSession = sessions.find((s) => s.sessionId === activeId);
          const targetRegular = targetGroup.sessions.filter((s) => !isManagedSandboxSession(s));
          const targetHasSandboxes = targetRegular.length !== targetGroup.sessions.length;
          if (targetHasSandboxes) {
            if (isManagedSandboxSession(draggedSession)) {
              mappedCrossIndex = targetGroup.sessions.length;
            } else if (dropTarget.insertIndex < targetRegular.length) {
              const anchor = targetRegular[dropTarget.insertIndex];
              const anchorIdx = targetGroup.sessions.findIndex((s) => s.sessionId === anchor.sessionId);
              mappedCrossIndex = anchorIdx >= 0 ? anchorIdx : targetGroup.sessions.length;
            } else if (targetRegular.length > 0) {
              const lastRegular = targetRegular[targetRegular.length - 1];
              const lastIdx = targetGroup.sessions.findIndex((s) => s.sessionId === lastRegular.sessionId);
              mappedCrossIndex = lastIdx >= 0 ? lastIdx + 1 : targetGroup.sessions.length;
            } else {
              mappedCrossIndex = 0;
            }
          }
        }
        onTabMoveToGroup?.(activeId, sourceSlot, dropTarget.slot, mappedCrossIndex);
      } else {
        const scopeSessions = groups && dropTarget.slot
          ? (groups.find((g) => g.id === dropTarget.slot)?.sessions ?? sessions)
          : sessions;
        const scopeRegular = scopeSessions.filter((s) => !isManagedSandboxSession(s));
        const hasScopeSandboxes = scopeRegular.length !== scopeSessions.length;
        const reorderPool = hasScopeSandboxes ? scopeRegular : scopeSessions;
        const draggedSession = reorderPool.find((s) => s.sessionId === activeId);
        const pinnedCount = reorderPool.filter((s) => s.pinned).length;
        if (draggedSession?.pinned && dropTarget.insertIndex >= pinnedCount) {
          togglePin(activeId);
        }
        let mappedInsertIndex = dropTarget.insertIndex;
        if (hasScopeSandboxes) {
          const remainingScope = scopeSessions.filter((s) => s.sessionId !== activeId);
          const remainingRegular = scopeRegular.filter((s) => s.sessionId !== activeId);
          if (dropTarget.insertIndex < remainingRegular.length) {
            const anchor = remainingRegular[dropTarget.insertIndex];
            const anchorIdx = remainingScope.findIndex((s) => s.sessionId === anchor.sessionId);
            mappedInsertIndex = anchorIdx >= 0 ? anchorIdx : remainingScope.length;
          } else if (remainingRegular.length > 0) {
            const lastRegular = remainingRegular[remainingRegular.length - 1];
            const lastIdx = remainingScope.findIndex((s) => s.sessionId === lastRegular.sessionId);
            mappedInsertIndex = lastIdx >= 0 ? lastIdx + 1 : remainingScope.length;
          } else {
            mappedInsertIndex = 0;
          }
        }
        onTabReorder(sourceSlot, activeId, mappedInsertIndex);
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

  const confirmDialog = (
    <TerminalTabCloseDialog
      closingSession={closingSession}
      onCancel={() => setClosingSessionId(null)}
      onConfirm={confirmCloseSession}
    />
  );

  const activeTab = sessions.find((session) => session.sessionId === activeSessionId);
  const hasRemotePorts = useSessionHasRemotePorts(activeTab);

  const shouldHide = hiddenInFocus || (
    !groups
    && !agentWorkspaceEnabled
    && sessions.length === 1
    && sandboxSessions.length === 0
    && terminalHideSingleTabBar
    && !sessions[0]?.pendingConnection
  );
  if (shouldHide) return confirmDialog;

  const canCloseCurrent = Boolean(activeTab && !activeTab.pendingConnection && !activeTab.reconnecting);
  const splitTarget = activeTab && !activeTab.pendingConnection ? activeTab.sessionId : null;

  const renderActionsMenu = (): React.ReactNode => (
    <TerminalTabActionsMenu
      align="start"
      splitTarget={splitTarget}
      canCloseCurrent={canCloseCurrent}
      activeTabSessionId={activeTab?.sessionId ?? null}
      paneZoom={paneZoom}
      showPaneArrangeItems={Boolean(groups && onArrangePanes)}
      showUnsplitItem={Boolean(groups && onUnsplit)}
      onNewTabClick={() => onNewTabClick()}
      onSwitchTab={onSwitchTab}
      onConfigureBroadcast={onConfigureBroadcast}
      canSplitTab={canSplitTab}
      onSplitTab={onSplitTab}
      onArrangePanes={onArrangePanes}
      onUnsplit={onUnsplit}
      onCloseCurrent={handleCloseSession}
    />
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
    const regularList = listSessions.filter((s) => !isManagedSandboxSession(s));
    const hasSandboxItem = regularList.length !== listSessions.length;
    const reorderPool = hasSandboxItem ? regularList : listSessions;
    const draggedOriginalIndex = isSourceList && effectiveDraggingSessionId
      ? reorderPool.findIndex((s) => s.sessionId === effectiveDraggingSessionId)
      : -1;
    const visibleTabCount = reorderPool.length - (draggedOriginalIndex >= 0 ? 1 : 0);
    const effectiveInsertIndex = isTargetList
      && !(isSourceList && draggedOriginalIndex >= 0 && dropTarget.insertIndex === draggedOriginalIndex)
      ? dropTarget.insertIndex
      : null;

    const exitingSandbox = exitingSandboxByKey[slot ?? 'single'] ?? null;

    return (
      <div
        role="tablist"
        aria-orientation="vertical"
        className="flex flex-col gap-0.5"
      >
        {listSessions.map((session, index) => {
          const isSandboxSlot = hasSandboxItem && isManagedSandboxSession(session);
          const isDragging = effectiveDraggingSessionId === session.sessionId;
          const visibleIndex = isSandboxSlot || isDragging
            ? -1
            : index - (draggedOriginalIndex >= 0 && draggedOriginalIndex < index ? 1 : 0);
          const isLastVisible = !isSandboxSlot && visibleIndex === visibleTabCount - 1;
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
              onActivate={(sessionId) => handleActivateTab(slot, sessionId)}
              onContextMenu={(s, x, y) => onTabContextMenu?.(s, x, y, slot)}
              onClose={handleCloseSession}
              onTogglePin={togglePin}
              showDropIndicatorTop={!isSandboxSlot && effectiveInsertIndex !== null && visibleIndex >= 0 && effectiveInsertIndex === visibleIndex}
              showDropIndicatorBottom={!isSandboxSlot && effectiveInsertIndex !== null && isLastVisible && effectiveInsertIndex === visibleTabCount}
            />
          );
        })}
        {listSessions.length > 0 && exitingSandbox && (
          <ExitingSandboxTab key={exitingSandbox.sessionId} session={exitingSandbox} layout="side" />
        )}
      </div>
    );
  };

  const renderCollapsedSessionList = (
    listSessions: TerminalSession[],
    slot: TerminalGroupSlot | null,
    paneIndex: number | null,
    groupActiveSessionId: string | null,
    groupFocused: boolean,
  ): React.ReactNode => {
    const sourceSlot = dragSourceSlotRef.current;
    const isTargetList = dropTarget !== null && dropTarget.slot === slot;
    const isSourceList = effectiveDraggingSessionId !== null && sourceSlot === slot;
    const regularList = listSessions.filter((s) => !isManagedSandboxSession(s));
    const hasSandboxItem = regularList.length !== listSessions.length;
    const reorderPool = hasSandboxItem ? regularList : listSessions;
    const draggedOriginalIndex = isSourceList && effectiveDraggingSessionId
      ? reorderPool.findIndex((s) => s.sessionId === effectiveDraggingSessionId)
      : -1;
    const visibleTabCount = reorderPool.length - (draggedOriginalIndex >= 0 ? 1 : 0);
    const effectiveInsertIndex = isTargetList
      && !(isSourceList && draggedOriginalIndex >= 0 && dropTarget.insertIndex === draggedOriginalIndex)
      ? dropTarget.insertIndex
      : null;

    const exitingSandbox = exitingSandboxByKey[slot ?? 'single'] ?? null;

    return (
      <div
        role="tablist"
        aria-orientation="vertical"
        className="flex w-full flex-col items-center gap-1"
      >
        {listSessions.map((session, index) => {
          const isSandboxSlot = hasSandboxItem && isManagedSandboxSession(session);
          const isDragging = effectiveDraggingSessionId === session.sessionId;
          const visibleIndex = isSandboxSlot || isDragging
            ? -1
            : index - (draggedOriginalIndex >= 0 && draggedOriginalIndex < index ? 1 : 0);
          const isLastVisible = !isSandboxSlot && visibleIndex === visibleTabCount - 1;
          const isFocusedActive = slot === null
            ? activeSessionId === session.sessionId
            : groupFocused && groupActiveSessionId === session.sessionId;
          const isPaneActive = slot !== null && !groupFocused && groupActiveSessionId === session.sessionId;
          const showPinnedDivider = index > 0 && !session.pinned && Boolean(listSessions[index - 1]?.pinned);

          return (
            <React.Fragment key={session.sessionId}>
              {showPinnedDivider && (
                <div
                  aria-hidden="true"
                  data-slot="collapsed-pinned-divider"
                  className="my-0.5 h-[0.5px] w-3.5 bg-border/70"
                />
              )}
              <CollapsedSortableTab
                session={session}
                paneIndex={paneIndex}
                active={isFocusedActive}
                paneActive={isPaneActive}
                anyDragging={Boolean(effectiveDraggingSessionId)}
                showDropIndicatorTop={!isSandboxSlot && effectiveInsertIndex !== null && visibleIndex >= 0 && effectiveInsertIndex === visibleIndex}
                showDropIndicatorBottom={!isSandboxSlot && effectiveInsertIndex !== null && isLastVisible && effectiveInsertIndex === visibleTabCount}
                onActivate={(sessionId) => handleActivateTab(slot, sessionId)}
                onContextMenu={(s, x, y) => onTabContextMenu?.(s, x, y, slot)}
              />
            </React.Fragment>
          );
        })}
        {listSessions.length > 0 && exitingSandbox && (
          <ExitingSandboxTab key={exitingSandbox.sessionId} session={exitingSandbox} layout="side-collapsed" />
        )}
      </div>
    );
  };

  if (collapsed) {
    return (
      <aside
        ref={sidebarRef}
        data-terminal-side-tab-bar="left"
        data-collapsed="true"
        className="flex h-full w-9 shrink-0 flex-col items-center border-r-[0.5px] border-border/50 bg-muted/35 select-none"
      >
        <TooltipProvider delay={180}>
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
                <ChevronsRightIcon aria-hidden="true" className="text-muted-foreground" />
              </TooltipTrigger>
              <TooltipContent side="right">
                {t('terminal.tab.expandSidebar')}
              </TooltipContent>
            </Tooltip>
          </div>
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
              <ScrollArea viewportRef={scrollRef} vertical horizontal={false} size="thin" className="min-h-0 w-full flex-1">
                <div
                  className="flex min-h-full w-full flex-col items-center gap-1 py-1"
                  {...emptySpaceDoubleClickHandlers}
                >
                  {groups ? (
                    groups.map((group, groupIdx) => {
                      const displayedGroup = displayedPaneSessions(group.sessions, group.activeSessionId);
                      return (
                        <React.Fragment key={group.id}>
                          {groupIdx > 0 && <div className="my-0.5 h-[0.5px] w-4 bg-border/60" />}
                          <div
                            data-terminal-side-group={group.id}
                            data-focused={group.focused ? 'true' : undefined}
                            className={cn(
                              'flex w-full flex-col items-center gap-1 px-1 py-0.5 transition-colors',
                              dropTarget?.slot === group.id && dragSourceSlotRef.current !== group.id && 'bg-app-primary/8',
                            )}
                          >
                            {renderCollapsedSessionList(displayedGroup, group.id, group.index, group.activeSessionId, group.focused)}
                          </div>
                        </React.Fragment>
                      );
                    })
                  ) : (
                    <div className="w-full px-1">
                      {renderCollapsedSessionList(displayedUnsplitSessions, null, null, activeSessionId, true)}
                    </div>
                  )}
                  <Tooltip disabled={Boolean(effectiveDraggingSessionId)}>
                    <TooltipTrigger
                      render={(
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          className="shrink-0"
                          aria-label={t('terminal.newSession.title')}
                          data-shortcut-action="newTerminalTab"
                          onClick={() => onNewTabClick()}
                        />
                      )}
                    >
                      <PlusIcon aria-hidden="true" className="text-muted-foreground" />
                    </TooltipTrigger>
                    <TooltipContent side="right">
                      <span>{t('terminal.newSession.title')}</span>
                      {newTerminalShortcut && (
                        <Kbd className="in-data-[slot=tooltip-content]:bg-muted in-data-[slot=tooltip-content]:text-muted-foreground">
                          {newTerminalShortcut}
                        </Kbd>
                      )}
                    </TooltipContent>
                  </Tooltip>
                </div>
              </ScrollArea>
            </SortableContext>
            {typeof document === 'undefined'
              ? null
              : createPortal(
                  <DragOverlay
                    dropAnimation={null}
                    style={{ width: 'max-content', height: 'auto' }}
                    modifiers={[snapOverlayTopLeftToCursor]}
                  >
                    {draggingSession && (
                      <div
                        data-slot="collapsed-drag-preview"
                        className="session-tab-drag-preview inline-flex h-7 w-max max-w-44 items-center gap-1 rounded-md px-1.5 text-xs font-medium"
                        style={draggingSession.color ? {
                          backgroundColor: `color-mix(in srgb, ${draggingSession.color} 16%, var(--app-surface-muted))`,
                        } : undefined}
                        inert
                      >
                        <CollapsedSessionIcon session={draggingSession} />
                        <span className="min-w-0 truncate leading-none">{draggingSession.title}</span>
                      </div>
                    )}
                  </DragOverlay>,
                  document.body,
                )}
          </DndContext>
          <div className="flex shrink-0 flex-col items-center gap-1 pb-1.5 pt-1">
            <RemotePortsPopoverMenu layout="side-collapsed" session={activeTab} />
            <SandboxPopoverMenu
              layout="side-collapsed"
              sandboxSessions={sandboxSessions}
              activeSessionId={activeSessionId}
              paneLabelBySessionId={paneLabelBySessionId}
              onSelect={handleSelectSandboxFromPopover}
              onClose={handleCloseSession}
              onCleanupExited={() => cleanupExitedSandboxes(sandboxSessions)}
            />
            {renderActionsMenu()}
          </div>
        </TooltipProvider>
        {confirmDialog}
      </aside>
    );
  }

  const effectiveSideWidth = previewSideWidth ?? sideWidth;
  const resizeHandle = (
    <div
      data-slot="terminal-side-tab-divider"
      role="separator"
      tabIndex={0}
      aria-label={t('terminal.tab.resizeSidebar')}
      aria-orientation="vertical"
      aria-valuemin={MIN_TERMINAL_SIDE_TAB_WIDTH}
      aria-valuemax={MAX_TERMINAL_SIDE_TAB_WIDTH}
      aria-valuenow={effectiveSideWidth}
      data-separator={separatorState}
      className={cn(
        RESIZABLE_HANDLE_CLASS_NAME,
        splitPaneDividerClassName('horizontal', 'default'),
        'relative w-[0.5px] shrink-0 cursor-col-resize touch-none before:absolute before:inset-y-0 before:-right-0.5 before:w-2',
      )}
      onPointerEnter={() => { if (!resizeDragRef.current) setSeparatorState('hover'); }}
      onPointerLeave={() => { if (!resizeDragRef.current) setSeparatorState(undefined); }}
      onDoubleClick={() => {
        setPreviewSideWidth(null);
        setSideWidth(DEFAULT_TERMINAL_SIDE_TAB_WIDTH);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        resizeDragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: sideWidth, currentWidth: sideWidth };
        if (!ptyResizeDeferRef.current) {
          ptyResizeDeferRef.current = terminalRegistry.deferPtyResize();
        }
        setSeparatorState('active');
      }}
      onPointerMove={(e) => {
        if (resizeDragRef.current?.pointerId !== e.pointerId) return;
        const delta = e.clientX - resizeDragRef.current.startX;
        const rawWidth = resizeDragRef.current.startWidth + delta;
        const clamped = Math.round(Math.min(MAX_TERMINAL_SIDE_TAB_WIDTH, Math.max(MIN_TERMINAL_SIDE_TAB_WIDTH, rawWidth)));
        resizeDragRef.current.currentWidth = clamped;
        setPreviewSideWidth(clamped);
      }}
      onPointerUp={(e) => {
        if (resizeDragRef.current?.pointerId !== e.pointerId) return;
        const finalWidth = resizeDragRef.current.currentWidth;
        resizeDragRef.current = null;
        setPreviewSideWidth(null);
        setSideWidth(finalWidth);
        releasePtyResizeDefer();
        setSeparatorState(e.currentTarget.matches(':hover') ? 'hover' : undefined);
        if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
      }}
      onLostPointerCapture={() => {
        if (resizeDragRef.current) {
          const finalWidth = resizeDragRef.current.currentWidth;
          resizeDragRef.current = null;
          setPreviewSideWidth(null);
          setSideWidth(finalWidth);
          releasePtyResizeDefer();
          setSeparatorState(undefined);
        }
      }}
      onPointerCancel={() => {
        resizeDragRef.current = null;
        setPreviewSideWidth(null);
        releasePtyResizeDefer();
        setSeparatorState(undefined);
      }}
      onKeyDown={(e) => {
        const delta = e.key === 'ArrowRight' ? 12 : e.key === 'ArrowLeft' ? -12 : 0;
        if (delta !== 0) {
          e.preventDefault();
          setSideWidth(sideWidth + delta);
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
        data-terminal-side-tab-bar="left"
        data-collapsed="false"
        style={{ width: effectiveSideWidth }}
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
            {(regularSessions.length > 0 || sandboxSessions.length === 0) && (
              <span
                data-terminal-side-regular-count
                className="shrink-0 text-[11px] tabular-nums text-muted-foreground/70"
              >
                {regularSessions.length}
              </span>
            )}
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
                      data-shortcut-action="newTerminalTab"
                      onClick={() => onNewTabClick()}
                    />
                  )}
                >
                  <PlusIcon aria-hidden="true" className="text-muted-foreground" />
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
                  <ChevronsLeftIcon aria-hidden="true" className="text-muted-foreground" />
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('terminal.tab.collapseSidebar')}</TooltipContent>
              </Tooltip>
            </div>
          </TooltipProvider>
        </div>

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
                  {...emptySpaceDoubleClickHandlers}
                >
                  {groups ? (
                    groups.map((group, groupIdx) => {
                      const groupRegularCount = group.sessions.filter((s) => !isManagedSandboxSession(s)).length;
                      const displayedGroup = displayedPaneSessions(group.sessions, group.activeSessionId);
                      return (
                        <div
                          key={group.id}
                          data-terminal-side-group={group.id}
                          data-focused={group.focused ? 'true' : undefined}
                          className={cn(
                            'flex flex-col gap-0.5 rounded-md transition-colors',
                            groupIdx > 0 && 'mt-0.5 border-t-[0.5px] border-border/50 pt-1.5',
                            dropTarget?.slot === group.id && dragSourceSlotRef.current !== group.id && 'bg-app-primary/8',
                          )}
                        >
                          <div
                            data-terminal-side-group-header={group.id}
                            className="group/side-group flex h-5 items-center justify-between gap-1"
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
                              {(groupRegularCount > 0 || groupRegularCount === group.sessions.length) && (
                                <span className="shrink-0 tabular-nums text-muted-foreground/60">
                                  ({groupRegularCount})
                                </span>
                              )}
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
                          {renderSessionList(displayedGroup, group.id, group.activeSessionId, group.focused)}
                        </div>
                      );
                    })
                  ) : (
                    renderSessionList(displayedUnsplitSessions, null, activeSessionId, true)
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
        {(sandboxSessions.length > 0 || hasRemotePorts) && (
          <div
            data-terminal-side-sandbox-footer
            className="flex shrink-0 flex-col gap-0.5 border-t-[0.5px] border-border/50 p-1"
          >
            <RemotePortsPopoverMenu layout="side" session={activeTab} />
            <SandboxPopoverMenu
              layout="side"
              sandboxSessions={sandboxSessions}
              activeSessionId={activeSessionId}
              paneLabelBySessionId={paneLabelBySessionId}
              onSelect={handleSelectSandboxFromPopover}
              onClose={handleCloseSession}
              onCleanupExited={() => cleanupExitedSandboxes(sandboxSessions)}
            />
          </div>
        )}
        {confirmDialog}
      </aside>
      {resizeHandle}
    </>
  );
};
