import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { EllipsisIcon } from 'lucide-react';
import { useI18n } from '@/hooks/useI18n';
import { useCloseTerminal } from '@/hooks/useCloseTerminal';
import { cancelSshConnection } from '@/lib/terminal/ssh-connection-attempt';
import { useAppStore } from '@/stores/appStore';
import { type TerminalSession } from '@/stores/terminalStore';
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
import type { TerminalTabPosition } from '@/types';
import { agentTerminalLeaseState } from './agent-terminal-lease-state';
import { TerminalCloseDetails } from './terminal-close-details';
import { terminalInputReadiness } from './terminal-input-readiness';
import type { TerminalSplitDirection } from './terminal-split';

export const DRAG_OVERLAY_CURSOR_GAP = 2;

export interface TerminalPaneZoomState {
  zoomed: boolean;
  paneIndex: number;
  paneCount: number;
  hiddenActivity?: 'error' | 'unread' | null;
  shortcut?: string;
}

export const escapeSessionTabAttr = (value: string): string => (
  typeof globalThis.CSS?.escape === 'function'
    ? globalThis.CSS.escape(value)
    : value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
);

export function resolveTabSessionById(
  sessions: readonly TerminalSession[],
  id: string,
): TerminalSession | null {
  return sessions.find((session) => session.sessionId === id)
    ?? sessions.find(
      (session) => session.replacesSessionId === id || session.replacedSessionIds?.includes(id),
    )
    ?? null;
}

type LeaseIndicatorState = 'none' | 'active' | 'handoff';

export interface TerminalTabIndicators {
  canCancel: boolean;
  hasAction: boolean;
  canUnpin: boolean;
  agentTarget: boolean;
  agentActiveInBackground: boolean;
  agentWaitingForUser: boolean;
  broadcastTarget: boolean;
}

export function useTerminalTabIndicators(
  session: TerminalSession,
  active: boolean,
): TerminalTabIndicators {
  const canCancel = Boolean(session.profileId && (session.pendingConnection || session.reconnecting));
  const hasAction = !session.pendingConnection || canCancel;
  const canUnpin = Boolean(session.pinned && !canCancel);
  const agentTarget = useFocusStore((state) => state.enabled && state.targetSessionId === session.sessionId);
  const inBroadcast = useTerminalBroadcastStore((state) => state.sessionIds.has(session.sessionId));
  const broadcastPreparing = useSyncExternalStore(
    terminalInputReadiness.subscribe,
    () => inBroadcast && terminalInputReadiness.isPreparing(session.sessionId),
  );
  // Return a primitive enum so unrelated lease metadata updates do not re-render tabs.
  const leaseState = useSyncExternalStore(
    agentTerminalLeaseState.subscribe,
    (): LeaseIndicatorState => {
      const lease = agentTerminalLeaseState.get(session.sessionId);
      if (!lease) return 'none';
      return lease.waitingForUserAction ? 'handoff' : 'active';
    },
  );
  const broadcastLeased = inBroadcast && leaseState !== 'none';
  const agentActiveInBackground = !active && leaseState === 'active';
  const agentWaitingForUser = !active && leaseState === 'handoff';
  const broadcastTarget = inBroadcast && !broadcastPreparing && !broadcastLeased && canReceiveTerminalBroadcast(session);
  return {
    canCancel,
    hasAction,
    canUnpin,
    agentTarget,
    agentActiveInBackground,
    agentWaitingForUser,
    broadcastTarget,
  };
}

export function useTerminalTabCloseController(options: {
  sessions: TerminalSession[];
  activeSessionId: string | null;
  activeGroup?: boolean;
}) {
  const { sessions, activeSessionId, activeGroup = true } = options;
  const closeTerminal = useCloseTerminal();
  const [closingSessionId, setClosingSessionId] = useState<string | null>(null);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  useEffect(() => {
    const handleCloseTabRequest = (e: Event): void => {
      const detail = (e as CustomEvent<{ sessionId: string }>).detail;
      const requestedId = detail?.sessionId;
      const currentSessions = sessionsRef.current;
      if (requestedId && !currentSessions.some((session) => session.sessionId === requestedId)) return;
      if (!requestedId && !activeGroup) return;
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
  }, [activeGroup, activeSessionId, closeTerminal]);

  const closingSession = closingSessionId
    ? (sessions.find((s) => s.sessionId === closingSessionId) ?? null)
    : null;

  useEffect(() => {
    if (closingSessionId && !closingSession) {
      setClosingSessionId(null);
    }
  }, [closingSession, closingSessionId]);

  const handleCloseSession = (sessionId: string): void => {
    const session = sessionsRef.current.find((item) => item.sessionId === sessionId);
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
    if (closingSessionId) {
      void closeTerminal(closingSessionId);
    }
    setClosingSessionId(null);
  };

  return {
    closingSession,
    setClosingSessionId,
    handleCloseSession,
    confirmCloseSession,
  };
}

export function useTerminalTabPointerFallback(options: {
  sessionsRef: React.RefObject<TerminalSession[]>;
  lastPointerDownTabRef: React.MutableRefObject<string | null>;
  onFallbackActivate: (tabId: string) => void;
}): void {
  const { sessionsRef, lastPointerDownTabRef, onFallbackActivate } = options;
  const onFallbackActivateRef = useRef(onFallbackActivate);
  onFallbackActivateRef.current = onFallbackActivate;

  // Fallback tab activation for a pointerdown that WKWebView dropped.
  // Listeners run in the capture phase so they see events before close/pin
  // buttons stop propagation.
  useEffect(() => {
    const getElement = (target: EventTarget | null): Element | null => (target instanceof Element ? target : null);
    const isInteractiveControl = (target: EventTarget | null): boolean => {
      const control = getElement(target)?.closest('button, a[href], input, select, textarea');
      return Boolean(control && !control.hasAttribute('data-session-tab'));
    };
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
      onFallbackActivateRef.current(tabId);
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
  }, [lastPointerDownTabRef, sessionsRef]);
}

export function useTerminalTabDragEffects(options: {
  draggingSessionId: string | null;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  autoScrollSpeedRef: React.RefObject<number>;
  axis: 'horizontal' | 'vertical';
}): void {
  const { draggingSessionId, scrollRef, autoScrollSpeedRef, axis } = options;

  useEffect(() => {
    if (!draggingSessionId) return;
    let rafId: number | null = null;
    const step = (): void => {
      const container = scrollRef.current;
      const speed = autoScrollSpeedRef.current;
      if (container && speed !== 0) {
        if (axis === 'horizontal') container.scrollLeft += speed;
        else container.scrollTop += speed;
      }
      rafId = window.requestAnimationFrame(step);
    };
    rafId = window.requestAnimationFrame(step);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [axis, autoScrollSpeedRef, draggingSessionId, scrollRef]);

  useEffect(() => {
    if (!draggingSessionId) return;
    document.body.classList.add('tab-dragging');
    return () => document.body.classList.remove('tab-dragging');
  }, [draggingSessionId]);
}

export interface TerminalTabActionsMenuProps {
  align: 'start' | 'end';
  subContentSide?: 'left' | 'right';
  splitTarget: string | null;
  canCloseCurrent: boolean;
  activeTabSessionId: string | null;
  paneZoom?: TerminalPaneZoomState;
  showPaneArrangeItems: boolean;
  showUnsplitItem: boolean;
  onNewTabClick: () => void;
  onSwitchTab?: () => void;
  onConfigureBroadcast?: () => void;
  canSplitTab?: (direction: TerminalSplitDirection) => boolean;
  onSplitTab?: (sessionId: string, direction: TerminalSplitDirection) => void;
  onArrangePanes?: (action: 'terminalZoomPane' | 'terminalEqualizePanes' | 'terminalSwapPane') => void;
  onUnsplit?: () => void;
  onCloseCurrent: (sessionId: string) => void;
}

export const TerminalTabActionsMenu: React.FC<TerminalTabActionsMenuProps> = ({
  align,
  subContentSide,
  splitTarget,
  canCloseCurrent,
  activeTabSessionId,
  paneZoom,
  showPaneArrangeItems,
  showUnsplitItem,
  onNewTabClick,
  onSwitchTab,
  onConfigureBroadcast,
  canSplitTab,
  onSplitTab,
  onArrangePanes,
  onUnsplit,
  onCloseCurrent,
}) => {
  const { t } = useI18n();
  const terminalTabPosition = useAppStore((state) => state.terminalTabPosition);
  const setTerminalTabPosition = useAppStore((state) => state.setTerminalTabPosition);
  const [actionsOpen, setActionsOpen] = useState(false);

  return (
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
        aria-label={t('terminal.tab.moreActions')}
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <EllipsisIcon aria-hidden="true" className="text-app-text-soft" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        className="w-max max-w-[calc(100vw-16px)]"
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <DropdownMenuGroup>
          <DropdownMenuItem size="sm" onClick={onNewTabClick}>{t('terminal.newSession.title')}</DropdownMenuItem>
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
              {showPaneArrangeItems && onArrangePanes && (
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
              {showUnsplitItem && onUnsplit && (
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
            <DropdownMenuSubContent side={subContentSide}>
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
            onClick={() => { if (canCloseCurrent && activeTabSessionId) onCloseCurrent(activeTabSessionId); }}
          >
            {t('terminal.tab.closeCurrent')}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

export const TerminalTabCloseDialog: React.FC<{
  closingSession: TerminalSession | null;
  onCancel: () => void;
  onConfirm: () => void;
}> = ({ closingSession, onCancel, onConfirm }) => {
  const { t } = useI18n();
  return (
    <ConfirmationDialog
      open={Boolean(closingSession)}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      title={t('terminal.tab.closeConfirmTitle')}
      description={closingSession ? t('terminal.tab.closeConfirmMessage', { title: closingSession.title }) : ''}
      confirmLabel={t('common.close')}
      confirmVariant="destructive"
      onConfirm={onConfirm}
    >
      {closingSession && <TerminalCloseDetails sessions={[closingSession]} />}
    </ConfirmationDialog>
  );
};
