import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  Link2Icon,
  ShieldCheckIcon,
  ShieldOffIcon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useI18n } from '@/hooks/useI18n';
import { useCloseTerminal } from '@/hooks/useCloseTerminal';
import { cancelSshConnection } from '@/lib/terminal/ssh-connection-attempt';
import {
  EMPTY_SANDBOX_DOMAINS,
  resolveSandboxTerminalVisualState,
  useSessionSandboxDomainsStore,
  type SandboxTerminalVisualState,
} from '@/lib/terminal/sandbox-terminal';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useAppStore } from '@/stores/appStore';
import { type TerminalSession } from '@/stores/terminalStore';
import { canReceiveTerminalBroadcast, useTerminalBroadcastStore } from '@/stores/terminalBroadcastStore';
import { useFocusStore } from '@/stores/focusStore';
import { Button } from '@/components/ui/button';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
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
import { resolveTerminalTheme } from './registry/terminal-registry';
import './sandbox-tab-exit.css';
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

const isExitedManagedSandbox = (session: TerminalSession | undefined): boolean => Boolean(
  session?.ptyInfo?.sandboxBinding
  && (session.status === 'disconnected' || session.status === 'error'),
);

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
      const target = currentSessions.find((session) => session.sessionId === closeId);
      if (target?.pendingConnection) {
        if (target.profileId) void closeTerminal(target.sessionId);
        return;
      }
      if (target && isExitedManagedSandbox(target)) {
        void closeTerminal(target.sessionId);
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
    if (isExitedManagedSandbox(session)) {
      void closeTerminal(sessionId);
      return;
    }
    setClosingSessionId(sessionId);
  };

  const cleanupExitedSandboxes = (targetSessions: readonly TerminalSession[]): void => {
    for (const session of targetSessions) {
      if (isExitedManagedSandbox(session)) {
        void closeTerminal(session.sessionId);
      }
    }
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
    cleanupExitedSandboxes,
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
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup
                value={terminalTabPosition}
                onValueChange={(value) => setTerminalTabPosition(value as TerminalTabPosition)}
              >
                {(['top', 'left'] as const).map((nextPosition) => (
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

export interface SandboxTabPresentation {
  readonly isSandbox: boolean;
  readonly visualState: SandboxTerminalVisualState;
  readonly linkedToActiveAi: boolean;
  readonly stateLabel: string;
  readonly networkLabel: string;
  readonly workspaceRoot: string | null;
}

export function formatSandboxNetworkLabel(
  t: ReturnType<typeof useI18n>['t'],
  networkMode: 'blocked' | 'devRegistries' | 'customAllowlist',
  allowedDomainCount: number,
): string {
  switch (networkMode) {
    case 'devRegistries':
      return t('ai.sandboxStatus.networkDevRegistries');
    case 'customAllowlist':
      return allowedDomainCount > 0
        ? t('ai.sandboxStatus.networkCustomAllowlist', { count: allowedDomainCount })
        : t('ai.sandboxStatus.networkBlocked');
    case 'blocked':
    default:
      return t('ai.sandboxStatus.networkBlocked');
  }
}

export function formatSandboxStateLabel(
  t: ReturnType<typeof useI18n>['t'],
  visualState: SandboxTerminalVisualState,
): string {
  switch (visualState) {
    case 'drifted':
      return t('terminal.sandbox.stateDrifted');
    case 'disabled':
      return t('terminal.sandbox.stateDisabled');
    case 'disconnected':
      return t('terminal.sandbox.stateExited');
    case 'running':
    default:
      return t('terminal.sandbox.stateRunning');
  }
}

export function useSandboxTabPresentation(session: TerminalSession): SandboxTabPresentation {
  const { t } = useI18n();
  const binding = session.ptyInfo?.sandboxBinding;
  const sandboxEnabled = useAiSettingsStore((state) => state.agentSandboxEnabled);
  const liveNetworkMode = useAiSettingsStore((state) => state.agentSandboxNetworkMode);
  const liveAllowlist = useAiSettingsStore((state) => state.agentSandboxNetworkAllowlist);
  const sessionExtraDomains = useSessionSandboxDomainsStore((state) => (
    binding ? (state.domainsBySession[binding.agentSessionId] ?? EMPTY_SANDBOX_DOMAINS) : EMPTY_SANDBOX_DOMAINS
  ));
  const focusEnabled = useFocusStore((state) => state.enabled);
  const activeAiSessionId = useAiPanelStore((state) => (
    state.activeSessionByScope[focusEnabled ? 'focus' : 'terminal']
  ));

  if (!binding) {
    return {
      isSandbox: false,
      visualState: 'running',
      linkedToActiveAi: false,
      stateLabel: '',
      networkLabel: '',
      workspaceRoot: null,
    };
  }

  const visualState = resolveSandboxTerminalVisualState(session, {
    sandboxEnabled,
    liveNetworkMode,
    liveAllowlist,
    sessionExtraDomains,
  });

  const boundAllowlistCount = binding.allowedDomains?.length ?? liveAllowlist.length;
  return {
    isSandbox: true,
    visualState,
    linkedToActiveAi: Boolean(activeAiSessionId && activeAiSessionId === binding.agentSessionId),
    stateLabel: formatSandboxStateLabel(t, visualState),
    networkLabel: formatSandboxNetworkLabel(t, binding.networkMode, boundAllowlistCount),
    workspaceRoot: binding.workspaceRoot,
  };
}

export function syncAiPanelToSandboxSession(session: TerminalSession | null | undefined): void {
  const agentSessionId = session?.ptyInfo?.sandboxBinding?.agentSessionId;
  if (!agentSessionId) return;
  const focusEnabled = useFocusStore.getState().enabled;
  const panelState = useAiPanelStore.getState();
  const panelVisible = focusEnabled || panelState.panelOpenBySection.terminal;
  if (!panelVisible) return;
  const currentScope = focusEnabled ? 'focus' : 'terminal';
  if (panelState.activeSessionByScope[currentScope] === agentSessionId) return;
  panelState.requestOpenSession(agentSessionId);
}

interface SandboxTabIconProps {
  visualState: SandboxTerminalVisualState;
  className?: string;
  collapsed?: boolean;
}

export const SandboxTabIcon: React.FC<SandboxTabIconProps> = ({
  visualState,
  className,
  collapsed = false,
}) => {
  const sizeClass = collapsed ? 'size-3.5' : 'size-3';
  if (visualState === 'drifted' || visualState === 'disabled') {
    return (
      <TriangleAlertIcon
        aria-hidden="true"
        data-terminal-sandbox-tab-icon
        data-sandbox-state={visualState}
        data-collapsed-tab-icon={collapsed ? 'sandbox' : undefined}
        className={cn(sizeClass, 'shrink-0 text-app-warning', className)}
      />
    );
  }
  if (visualState === 'disconnected') {
    return (
      <ShieldOffIcon
        aria-hidden="true"
        data-terminal-sandbox-tab-icon
        data-sandbox-state={visualState}
        data-collapsed-tab-icon={collapsed ? 'sandbox' : undefined}
        className={cn(sizeClass, 'shrink-0 text-muted-foreground opacity-55', className)}
      />
    );
  }
  return (
    <ShieldCheckIcon
      aria-hidden="true"
      data-terminal-sandbox-tab-icon
      data-sandbox-state={visualState}
      data-collapsed-tab-icon={collapsed ? 'sandbox' : undefined}
      className={cn(sizeClass, 'shrink-0 text-app-success', className)}
    />
  );
};

interface SandboxTabTooltipContentProps {
  title: string;
  presentation: SandboxTabPresentation;
}

export const SandboxTabTooltipContent: React.FC<SandboxTabTooltipContentProps> = ({
  title,
  presentation,
}) => {
  const { t } = useI18n();
  return (
    <div className="flex w-full max-w-64 min-w-0 flex-col gap-0.5 text-left text-xs">
      <span className="truncate font-medium leading-4">{title}</span>
      <span className="text-[11px] leading-4 text-muted-foreground">
        {presentation.stateLabel}
        {presentation.linkedToActiveAi ? ` · ${t('terminal.sandbox.linkedToActiveAi')}` : ''}
      </span>
      {presentation.workspaceRoot && (
        <span className="truncate text-[11px] leading-4 text-muted-foreground">
          {t('ai.sandboxStatus.workspaceLabel')}: {presentation.workspaceRoot}
        </span>
      )}
      {presentation.networkLabel && (
        <span className="truncate text-[11px] leading-4 text-muted-foreground">
          {t('ai.sandboxStatus.networkLabel')}: {presentation.networkLabel}
        </span>
      )}
    </div>
  );
};

interface SandboxPopoverRowProps {
  session: TerminalSession;
  active: boolean;
  paneLabel?: string | null;
  onSelect: (sessionId: string) => void;
  onClose: (sessionId: string) => void;
}

const SandboxPopoverRow: React.FC<SandboxPopoverRowProps> = ({
  session,
  active,
  paneLabel,
  onSelect,
  onClose,
}) => {
  const { t } = useI18n();
  const presentation = useSandboxTabPresentation(session);
  const subtitleParts = [
    ...(paneLabel ? [paneLabel] : []),
    presentation.stateLabel,
    presentation.networkLabel,
  ].filter(Boolean);
  return (
    <div
      data-sandbox-popover-item={session.sessionId}
      className={cn(
        'group/sandbox-row relative flex items-center rounded-md transition-colors',
        active ? 'bg-accent text-foreground' : 'hover:bg-accent/65',
      )}
    >
      <button
        type="button"
        onClick={() => onSelect(session.sessionId)}
        className={cn(
          'flex min-w-0 flex-1 flex-col gap-0.5 rounded-md px-2 py-1.5 pr-7 text-left outline-none focus-visible:bg-accent/80 focus-visible:ring-1 focus-visible:ring-ring/60 focus-visible:ring-inset',
          presentation.visualState === 'disconnected' && 'opacity-65',
        )}
      >
        <span className="flex min-w-0 items-center gap-1 text-xs font-medium leading-4 text-foreground">
          <SandboxTabIcon visualState={presentation.visualState} />
          <span className="min-w-0 flex-1 truncate">{session.title}</span>
        </span>
        <span className="truncate pl-4 text-[11px] leading-3.5 text-muted-foreground">
          {subtitleParts.join(' · ')}
        </span>
      </button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={t('sessionTab.close', { title: session.title })}
        onClick={(event) => {
          event.stopPropagation();
          onClose(session.sessionId);
        }}
        className={cn(
          'absolute right-1 top-1/2 size-5 -translate-y-1/2 text-muted-foreground transition-opacity hover:text-foreground',
          !presentation.linkedToActiveAi && 'opacity-0 group-focus-within/sandbox-row:opacity-100 group-hover/sandbox-row:opacity-100',
        )}
      >
        {presentation.linkedToActiveAi && (
          <span
            role="img"
            aria-label={t('terminal.sandbox.linkedToActiveAi')}
            className="inline-flex items-center justify-center text-app-success group-focus-within/sandbox-row:hidden group-hover/sandbox-row:hidden"
          >
            <Link2Icon aria-hidden="true" className="size-3" />
          </span>
        )}
        <XIcon
          aria-hidden="true"
          className={cn(
            'size-3',
            presentation.linkedToActiveAi && 'hidden group-focus-within/sandbox-row:block group-hover/sandbox-row:block',
          )}
        />
      </Button>
    </div>
  );
};

export interface SandboxPopoverMenuProps {
  sandboxSessions: readonly TerminalSession[];
  activeSessionId: string | null;
  layout?: 'top' | 'side' | 'side-collapsed';
  paneLabelBySessionId?: Readonly<Record<string, string>>;
  onSelect: (sessionId: string) => void;
  onClose: (sessionId: string) => void;
  onCleanupExited: () => void;
}

export const SandboxPopoverMenu: React.FC<SandboxPopoverMenuProps> = ({
  sandboxSessions,
  activeSessionId,
  layout = 'top',
  paneLabelBySessionId,
  onSelect,
  onClose,
  onCleanupExited,
}) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const sandboxEnabled = useAiSettingsStore((state) => state.agentSandboxEnabled);
  const liveNetworkMode = useAiSettingsStore((state) => state.agentSandboxNetworkMode);
  const liveAllowlist = useAiSettingsStore((state) => state.agentSandboxNetworkAllowlist);
  const domainsBySession = useSessionSandboxDomainsStore((state) => state.domainsBySession);

  useEffect(() => {
    if (sandboxSessions.length === 0 && open) {
      setOpen(false);
    }
  }, [open, sandboxSessions.length]);

  if (sandboxSessions.length === 0) return null;

  const states = sandboxSessions.map((session) => {
    const agentId = session.ptyInfo?.sandboxBinding?.agentSessionId;
    return resolveSandboxTerminalVisualState(session, {
      sandboxEnabled,
      liveNetworkMode,
      liveAllowlist,
      sessionExtraDomains: agentId ? (domainsBySession[agentId] ?? EMPTY_SANDBOX_DOMAINS) : EMPTY_SANDBOX_DOMAINS,
    });
  });
  const hasAttention = states.some((state) => state === 'drifted' || state === 'disabled');
  const hasLiveSandbox = states.some((state) => state !== 'disconnected');
  const hasExited = states.some((state) => state === 'disconnected');
  const triggerIconState: SandboxTerminalVisualState = hasLiveSandbox ? 'running' : 'disconnected';
  const activeIsSandbox = sandboxSessions.some((session) => session.sessionId === activeSessionId);
  const isSide = layout === 'side' || layout === 'side-collapsed';

  const triggerButton = layout === 'side-collapsed' ? (
    <Button
      type="button"
      variant={activeIsSandbox || open ? 'plain' : 'ghost'}
      size="icon-xs"
      data-slot="terminal-sandbox-popover-trigger"
      aria-label={t('terminal.sandbox.popoverAria', { count: sandboxSessions.length })}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        'relative shrink-0',
        activeIsSandbox || open
          ? 'bg-accent text-foreground hover:bg-accent/85'
          : 'text-muted-foreground hover:text-foreground',
      )}
    />
  ) : layout === 'side' ? (
    <Button
      type="button"
      variant={activeIsSandbox || open ? 'plain' : 'ghost'}
      size="xs"
      data-slot="terminal-sandbox-popover-trigger"
      aria-label={t('terminal.sandbox.popoverAria', { count: sandboxSessions.length })}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        'h-7 w-full justify-between gap-1 px-1.5 font-normal',
        activeIsSandbox || open
          ? 'bg-accent text-foreground hover:bg-accent/85'
          : 'text-muted-foreground hover:text-foreground',
      )}
    />
  ) : (
    <Button
      type="button"
      variant={activeIsSandbox || open ? 'plain' : 'ghost'}
      size="xs"
      data-slot="terminal-sandbox-popover-trigger"
      aria-label={t('terminal.sandbox.popoverAria', { count: sandboxSessions.length })}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        'shrink-0 gap-1',
        activeIsSandbox || open
          ? 'bg-accent text-foreground hover:bg-accent/85'
          : 'text-app-text-soft hover:text-app-text',
      )}
    />
  );

  const triggerChildren = layout === 'side-collapsed' ? (
    <>
      <SandboxTabIcon visualState={triggerIconState} collapsed />
      {hasAttention && (
        <span
          aria-hidden="true"
          data-slot="terminal-sandbox-attention-dot"
          className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-app-warning ring-[1.5px] ring-background"
        />
      )}
    </>
  ) : layout === 'side' ? (
    <>
      <span className="flex min-w-0 items-center gap-1">
        <SandboxTabIcon visualState={triggerIconState} />
        <span className="truncate text-xs font-medium">{t('terminal.sandbox.sectionTitle')}</span>
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/70">
          {sandboxSessions.length}
        </span>
        {hasAttention && (
          <span
            aria-hidden="true"
            data-slot="terminal-sandbox-attention-dot"
            className="size-1.5 shrink-0 rounded-full bg-app-warning"
          />
        )}
      </span>
      <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
    </>
  ) : (
    <>
      <SandboxTabIcon visualState={triggerIconState} />
      <span className="hidden @min-[340px]/tabbar:inline">{t('terminal.sandbox.pillLabel')}</span>
      <span className="tabular-nums">{sandboxSessions.length}</span>
      {hasAttention && (
        <span
          aria-hidden="true"
          data-slot="terminal-sandbox-attention-dot"
          className="size-1.5 shrink-0 rounded-full bg-app-warning"
        />
      )}
      <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
    </>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger openOnHover delay={0} closeDelay={150} render={triggerButton}>
        {triggerChildren}
      </PopoverTrigger>
      <PopoverContent
        side={isSide ? 'right' : 'bottom'}
        align="end"
        sideOffset={6}
        className="w-72 gap-1 p-0"
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 px-3.5 pt-2.5 pb-1">
          <div className="flex min-w-0 items-center gap-1">
            <span className="truncate text-xs font-medium text-muted-foreground">
              {t('terminal.sandbox.sectionTitle')}
            </span>
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/70">
              {sandboxSessions.length}
            </span>
          </div>
          {hasExited && (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-slot="terminal-sandbox-cleanup"
                      onClick={() => onCleanupExited()}
                      className="h-5 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                    />
                  )}
                >
                  {t('terminal.sandbox.cleanupExited')}
                </TooltipTrigger>
                <TooltipContent side={isSide ? 'right' : 'bottom'}>{t('terminal.sandbox.cleanupExitedTooltip')}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
        </div>
        <ScrollArea vertical horizontal={false} size="thin" className="max-h-60 [&_[data-slot=scroll-area-viewport]]:max-h-60">
          <div className="flex flex-col gap-0.5 px-1.5 pb-1.5">
            {sandboxSessions.map((session) => (
              <SandboxPopoverRow
                key={session.sessionId}
                session={session}
                active={session.sessionId === activeSessionId}
                paneLabel={paneLabelBySessionId?.[session.sessionId] ?? null}
                onSelect={(sessionId) => {
                  onSelect(sessionId);
                  setOpen(false);
                }}
                onClose={onClose}
              />
            ))}
          </div>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  );
};

export const SANDBOX_TAB_EXIT_UNMOUNT_MS = 280;

export interface ActiveSandboxEntry {
  key: string;
  session: TerminalSession | null;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Tracks sandbox tabs that just left their inline active slot (e.g. when switching
 * back to a regular terminal tab) so the tab bar can play a short visual-only exit
 * transition without keeping an interactive `role="tab"` in the DOM.
 */
export function useExitingSandboxByKey(
  entries: readonly ActiveSandboxEntry[],
): Readonly<Record<string, TerminalSession>> {
  const [exitingByKey, setExitingByKey] = useState<Record<string, TerminalSession>>({});
  const prevByKeyRef = useRef<Map<string, TerminalSession>>(new Map());
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useLayoutEffect(() => {
    const reducedMotion = prefersReducedMotion();
    const nextPrev = new Map<string, TerminalSession>();
    const activeKeys = new Set<string>();
    const toAdd: Array<[string, TerminalSession]> = [];
    const toRemove: string[] = [];

    for (const { key, session } of entries) {
      activeKeys.add(key);
      if (session) {
        nextPrev.set(key, session);
        const timer = timersRef.current.get(key);
        if (timer !== undefined) {
          clearTimeout(timer);
          timersRef.current.delete(key);
          toRemove.push(key);
        }
        continue;
      }

      const prevSession = prevByKeyRef.current.get(key);
      if (prevSession && !reducedMotion) {
        const existingTimer = timersRef.current.get(key);
        if (existingTimer !== undefined) {
          clearTimeout(existingTimer);
        }
        toAdd.push([key, prevSession]);
        const timer = setTimeout(() => {
          timersRef.current.delete(key);
          setExitingByKey((current) => {
            if (current[key]?.sessionId !== prevSession.sessionId) return current;
            const next = { ...current };
            delete next[key];
            return next;
          });
        }, SANDBOX_TAB_EXIT_UNMOUNT_MS);
        timersRef.current.set(key, timer);
      }
    }

    for (const [key, timer] of timersRef.current.entries()) {
      if (!activeKeys.has(key)) {
        clearTimeout(timer);
        timersRef.current.delete(key);
        toRemove.push(key);
      }
    }

    prevByKeyRef.current = nextPrev;

    if (toAdd.length === 0 && toRemove.length === 0) return;

    setExitingByKey((current) => {
      let changed = false;
      const next = { ...current };
      for (const key of toRemove) {
        if (key in next) {
          delete next[key];
          changed = true;
        }
      }
      for (const [key, session] of toAdd) {
        next[key] = session;
        changed = true;
      }
      return changed ? next : current;
    });
  }, [entries]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  return exitingByKey;
}

interface ExitingSandboxTabProps {
  session: TerminalSession;
  layout: 'side' | 'side-collapsed' | 'top';
}

export const ExitingSandboxTab: React.FC<ExitingSandboxTabProps> = ({
  session,
  layout,
}) => {
  const colorScheme = useAppStore((state) => state.terminalColorScheme);
  const colorOverrides = useAppStore((state) => state.terminalColorOverrides);
  const presentation = useSandboxTabPresentation(session);
  const disconnectedClass = presentation.visualState === 'disconnected' ? 'opacity-65' : undefined;

  if (layout === 'side-collapsed') {
    const collapsedStyle = session.color
      ? { backgroundColor: `color-mix(in srgb, ${session.color} 18%, transparent)` }
      : undefined;
    return (
      <div
        aria-hidden="true"
        inert
        data-sandbox-tab-exiting={session.sessionId}
        className="sandbox-tab-exit-collapsed pointer-events-none flex w-full shrink-0 justify-center select-none"
      >
        <div
          className="sandbox-tab-exit-fade flex h-full w-6.5 shrink-0 items-center justify-center overflow-hidden rounded-md bg-app-tab-active text-foreground"
          style={collapsedStyle}
        >
          <SandboxTabIcon visualState={presentation.visualState} collapsed />
        </div>
      </div>
    );
  }

  if (layout === 'top') {
    const terminalTheme = colorScheme === 'app' ? colorOverrides : resolveTerminalTheme(colorScheme, colorOverrides);
    const topStyle = session.color
      ? { backgroundColor: `color-mix(in srgb, ${session.color} 25%, var(--app-bg))` }
      : terminalTheme
        ? { backgroundColor: terminalTheme.background, color: terminalTheme.foreground }
        : undefined;
    return (
      <div
        aria-hidden="true"
        inert
        data-sandbox-tab-exiting={session.sessionId}
        className="sandbox-tab-exit-horizontal pointer-events-none relative h-8 shrink-0 border-b border-(--terminal-tab-border) select-none"
      >
        <div
          className="sandbox-tab-exit-fade flex h-full w-full min-w-0 items-center overflow-hidden rounded-t-md border-x border-(--terminal-tab-border) bg-app-surface text-left text-xs text-app-text"
          style={topStyle}
        >
          <div className={cn('flex min-w-0 flex-1 items-center gap-1 px-1.5', disconnectedClass)}>
            <SandboxTabIcon visualState={presentation.visualState} />
            <span className="block flex-1 truncate text-left text-xs leading-none font-normal">
              {session.title}
            </span>
            {presentation.linkedToActiveAi && (
              <span className="flex size-4 shrink-0 items-center justify-center text-app-success">
                <Link2Icon aria-hidden="true" className="size-3" />
              </span>
            )}
          </div>
        </div>
      </div>
    );
  }

  const sideStyle = session.color
    ? { backgroundColor: `color-mix(in srgb, ${session.color} 16%, transparent)` }
    : undefined;

  return (
    <div
      aria-hidden="true"
      inert
      data-sandbox-tab-exiting={session.sessionId}
      className="sandbox-tab-exit-vertical pointer-events-none w-full shrink-0 select-none"
    >
      <div
        className="sandbox-tab-exit-fade relative flex h-full w-full items-center overflow-hidden rounded-md bg-app-tab-active px-1.5 text-left text-xs font-medium text-foreground"
        style={sideStyle}
      >
        <div className={cn('flex min-w-0 flex-1 items-center gap-1', disconnectedClass)}>
          <SandboxTabIcon visualState={presentation.visualState} />
          <span className="block min-w-0 flex-1 truncate text-left text-xs leading-none">
            {session.title}
          </span>
          {presentation.linkedToActiveAi && (
            <span className="flex size-4 shrink-0 items-center justify-center text-app-success">
              <Link2Icon aria-hidden="true" className="size-3" />
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
