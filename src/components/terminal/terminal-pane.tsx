import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Spinner } from '@/components/ui/empty-state';
import { useI18n } from '@/hooks/useI18n';
import { useLastValue } from '@/hooks/useLastValue';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogMedia,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  CompactAlertDialogBody,
  CompactAlertDialogContent,
  CompactAlertDialogDescription,
  CompactAlertDialogFooter,
  CompactAlertDialogHeader,
  CompactAlertDialogTitle,
} from '@/components/ui/compact-alert-dialog';
import { useActiveController } from '@/components/terminal/hooks/use-active-controller';
import {
  resolveTerminalTheme,
  terminalRegistry,
  type TerminalController,
} from '@/components/terminal/registry/terminal-registry';
import { handleTerminalLeaderKeydown } from '@/components/terminal/terminal-leader';
import { installTerminalSelectionGuard } from '@/components/terminal/terminal-selection-guard';
import { useTerminalStore, type TerminalSession as TerminalSessionState } from '@/stores/terminalStore';
import { useReconnectSession } from '@/hooks/useReconnectSession';
import { useToast } from '@/hooks/useToast';
import { invokeHandoffUncertainForeground, invokeOpenUrl } from '@/lib/ipc/tauri';
import { usePortForwardStore, isPortForwardActive } from '@/stores/portForwardStore';
import { useProfileStore } from '@/stores/profileStore';
import { getPlatform } from '@/lib/platform';
import { copyTerminalText, installTerminalPasteHandler } from './terminal-clipboard';
import { terminalInputReadiness } from './terminal-input-readiness';
import { agentTerminalCommandFeedback } from './agent-terminal-command-feedback';
import { TerminalSearch } from './terminal-search';
import { TerminalResizeIndicator } from './terminal-resize-indicator';
import { TerminalPastePreview } from './terminal-paste-preview';
import { clearTerminalScreen, TerminalContentMenu } from './terminal-content-menu';
import { openTerminalTask, terminalTaskWorkspace, useTerminalTaskNavigation } from './agent-terminal-task-navigation';
import { useAgentQuestionStore } from '@/stores/agentQuestionStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { isAgentWorkspaceAgentVisible, useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { sendTerminalTextToAi } from '@/components/ai/workspace/ai-terminal-insert';
import {
  EMPTY_SANDBOX_DOMAINS,
  ensureManagedSandboxTerminal,
  hasSandboxPtyPolicyDrifted,
  useSessionSandboxDomainsStore,
} from '@/lib/terminal/sandbox-terminal';
import { SandboxSyncDialog } from '@/components/ai/workspace/sandbox-sync-dialog';
import { eventMatchesShortcut, isLeaderShortcutAction, SHORTCUT_SCOPES } from '@/lib/shortcuts';
import { terminalFontSizeAfterKey } from '@/lib/terminal/terminal-font';
import { getTerminalBroadcastTargets } from '@/stores/terminalBroadcastStore';
import { cn } from '@/lib/utils';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import type { ShortcutAction, ShortcutBindings } from '@/types';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  agentTerminalLeaseState,
  type AgentTerminalLeaseView,
} from '@/components/terminal/agent-terminal-lease-state';
import { LockIcon, RadioTowerIcon, RefreshCwIcon, ShieldCheckIcon, TerminalIcon, TriangleAlertIcon, XIcon } from 'lucide-react';

const effectiveShortcuts = (): ShortcutBindings => ({
  ...DEFAULT_SHORTCUTS,
  ...useAppStore.getState().shortcuts,
});

// Keep the connecting overlay up for at least this long so fast connections
// don't make it flash.
const MIN_CONNECTING_OVERLAY_MS = 600;

interface FloatingBarOffset {
  x: number;
  y: number;
}

interface FloatingBarBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

const ZERO_FLOATING_BAR_OFFSET: FloatingBarOffset = { x: 0, y: 0 };

function measureFloatingBarBounds(
  bar: HTMLElement | null,
  pill: HTMLElement | null,
): FloatingBarBounds | null {
  const host = bar?.parentElement;
  if (!bar || !pill || !host) return null;
  const hostRect = host.getBoundingClientRect();
  const barRect = bar.getBoundingClientRect();
  const pillRect = pill.getBoundingClientRect();
  if (
    hostRect.width <= 0
    || hostRect.height <= 0
    || barRect.width <= 0
    || pillRect.width <= 0
    || pillRect.height <= 0
  ) {
    return null;
  }
  const horizontalSlack = Math.floor(Math.max(0, barRect.width - pillRect.width));
  const topInset = Math.max(0, barRect.top - hostRect.top);
  const maxY = Math.floor(Math.max(0, hostRect.bottom - topInset - barRect.top - pillRect.height));
  return {
    minX: -horizontalSlack,
    maxX: 0,
    minY: 0,
    maxY,
  };
}

function clampFloatingBarOffset(
  offset: FloatingBarOffset,
  bounds: FloatingBarBounds | null,
): FloatingBarOffset {
  const rawX = bounds ? Math.min(bounds.maxX, Math.max(bounds.minX, offset.x)) : offset.x;
  const rawY = bounds ? Math.min(bounds.maxY, Math.max(bounds.minY, offset.y)) : offset.y;
  const x = Math.round(rawX);
  const y = Math.round(rawY);
  return {
    x: Object.is(x, -0) ? 0 : x,
    y: Object.is(y, -0) ? 0 : y,
  };
}

function formatFloatingBarTransform(offset: FloatingBarOffset): string | undefined {
  if (offset.x === 0 && offset.y === 0) return undefined;
  return `translate3d(${offset.x}px, ${offset.y}px, 0)`;
}

function applyPillTransform(pill: HTMLElement | null, offset: FloatingBarOffset): void {
  if (!pill) return;
  pill.style.transform = formatFloatingBarTransform(offset) ?? '';
}

function isInteractiveDragTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('button, a, input, select, textarea, [role="button"]'));
}

const AgentLeaseTooltipContent: React.FC<{
  metaText: string;
  commandDisplay?: string;
}> = ({ metaText, commandDisplay }) => (
  <div className="flex w-full min-w-0 max-w-full flex-col gap-1 text-left">
    <span className={cn('text-xs leading-4 wrap-anywhere', commandDisplay && 'font-medium')}>
      {metaText}
    </span>
    {commandDisplay && (
      <span className="line-clamp-3 font-mono text-[11px] leading-4 text-muted-foreground whitespace-pre-wrap wrap-anywhere">
        {commandDisplay}
      </span>
    )}
  </div>
);

const AgentTerminalStatusBar: React.FC<{
  lease: AgentTerminalLeaseView;
  inputLocked: boolean;
  recoveryRequired?: boolean;
  visibleCommandUnavailable?: boolean;
  searchOpen?: boolean;
  escapeConfirmPending?: boolean;
  offsetStorageRef?: React.MutableRefObject<FloatingBarOffset>;
}> = ({
  lease,
  inputLocked,
  recoveryRequired = false,
  visibleCommandUnavailable = false,
  searchOpen = false,
  escapeConfirmPending = false,
  offsetStorageRef,
}) => {
  const { t } = useI18n();
  const { error: showError } = useToast();
  const ownerWorkspace = terminalTaskWorkspace(lease);
  const activeSection = useAppStore((state) => state.activeSection);
  const agentWorkspaceEnabled = useAgentWorkspaceStore((state) => state.enabled);
  const focusActiveLane = useAgentWorkspaceStore((state) => state.activeLane);
  const focusAgentVisible = useAgentWorkspaceStore(isAgentWorkspaceAgentVisible);
  const terminalAiPanelOpen = useAiPanelStore((state) => state.panelOpenBySection.terminal);
  const displayedSessionId = useTerminalTaskNavigation(
    (state) => state.displayedSessionByWorkspace[ownerWorkspace],
  );
  const viewingOwnerTask = displayedSessionId !== null
    && (displayedSessionId === lease.agentSessionId || displayedSessionId === lease.rootAgentSessionId)
    && (ownerWorkspace === 'agentWorkspace'
      ? activeSection === 'terminal' && focusAgentVisible && focusActiveLane === 'terminal'
      : activeSection === 'terminal' && !agentWorkspaceEnabled && terminalAiPanelOpen);
  const handoffControl = useAgentQuestionStore((state) => (
    lease.waitingForUserAction ? state.handoffControls[lease.agentSessionId] : undefined
  ));
  const { operationId, takeoverFailed } = lease;
  const shownFailureOperationRef = useRef<string | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState<FloatingBarOffset>(() => offsetStorageRef?.current ?? ZERO_FLOATING_BAR_OFFSET);
  const offsetRef = useRef(offset);
  offsetRef.current = offset;
  const updateOffset = useCallback((next: FloatingBarOffset) => {
    if (offsetStorageRef) offsetStorageRef.current = next;
    setOffset((prev) => (prev.x === next.x && prev.y === next.y ? prev : next));
  }, [offsetStorageRef]);
  const updateOffsetRef = useRef(updateOffset);
  updateOffsetRef.current = updateOffset;
  const dragSessionRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startOffset: FloatingBarOffset;
    currentOffset: FloatingBarOffset;
    bounds: FloatingBarBounds | null;
    frameId: number | null;
  } | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [identityTooltipOpen, setIdentityTooltipOpen] = useState(false);

  const finishDrag = useCallback((pointerId?: number) => {
    const active = dragSessionRef.current;
    if (!active || (pointerId !== undefined && active.pointerId !== pointerId)) return;
    if (active.frameId !== null) {
      cancelAnimationFrame(active.frameId);
      active.frameId = null;
    }
    dragSessionRef.current = null;
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
    const pill = pillRef.current;
    applyPillTransform(pill, active.currentOffset);
    if (pill?.hasPointerCapture?.(active.pointerId)) {
      pill.releasePointerCapture?.(active.pointerId);
    }
    updateOffsetRef.current(active.currentOffset);
    setIsDragging(false);
  }, []);

  useEffect(() => () => {
    const active = dragSessionRef.current;
    if (active?.frameId !== null && active?.frameId !== undefined) {
      cancelAnimationFrame(active.frameId);
    }
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
    dragSessionRef.current = null;
  }, []);

  useLayoutEffect(() => {
    if (lease.waitingForUserAction) return;
    const bar = barRef.current;
    const pill = pillRef.current;
    const host = bar?.parentElement;
    if (!bar || !pill || !host) return;
    const reclamp = () => {
      const current = offsetRef.current;
      if (!dragSessionRef.current && current.x === 0 && current.y === 0) return;
      const bounds = measureFloatingBarBounds(bar, pill);
      if (!bounds) return;
      if (dragSessionRef.current) {
        dragSessionRef.current.bounds = bounds;
      }
      if (current.x === 0 && current.y === 0) return;
      const next = clampFloatingBarOffset(current, bounds);
      if (next.x !== current.x || next.y !== current.y) {
        if (dragSessionRef.current) {
          dragSessionRef.current.currentOffset = next;
          offsetRef.current = next;
          if (offsetStorageRef) offsetStorageRef.current = next;
          applyPillTransform(pill, next);
          return;
        }
        updateOffsetRef.current(next);
      }
    };
    reclamp();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reclamp);
    observer.observe(host);
    observer.observe(bar);
    observer.observe(pill);
    return () => observer.disconnect();
  }, [lease.waitingForUserAction, offsetStorageRef]);

  const handlePillPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || dragSessionRef.current || isInteractiveDragTarget(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    dragCleanupRef.current?.();
    setIdentityTooltipOpen(false);
    const active = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startOffset: offsetRef.current,
      currentOffset: offsetRef.current,
      bounds: measureFloatingBarBounds(barRef.current, pillRef.current),
      frameId: null as number | null,
    };
    dragSessionRef.current = active;
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Fall back to window pointer listeners when capture is unavailable.
    }
    const handlePointerMove = (moveEvent: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== moveEvent.pointerId) return;
      const bounds = session.bounds ?? measureFloatingBarBounds(barRef.current, pillRef.current);
      if (bounds) session.bounds = bounds;
      const next = clampFloatingBarOffset(
        {
          x: session.startOffset.x + (moveEvent.clientX - session.startClientX),
          y: session.startOffset.y + (moveEvent.clientY - session.startClientY),
        },
        bounds,
      );
      if (next.x === session.currentOffset.x && next.y === session.currentOffset.y) return;
      session.currentOffset = next;
      offsetRef.current = next;
      if (offsetStorageRef) offsetStorageRef.current = next;
      if (session.frameId !== null) return;
      session.frameId = requestAnimationFrame(() => {
        session.frameId = null;
        if (dragSessionRef.current !== session) return;
        applyPillTransform(pillRef.current, session.currentOffset);
      });
    };
    const handlePointerEnd = (endEvent: PointerEvent) => {
      finishDrag(endEvent.pointerId);
    };
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerEnd);
    window.addEventListener('pointercancel', handlePointerEnd);
    dragCleanupRef.current = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerEnd);
      window.removeEventListener('pointercancel', handlePointerEnd);
    };
    setIsDragging(true);
  }, [finishDrag, offsetStorageRef]);

  const handlePillDoubleClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (isInteractiveDragTarget(event.target)) return;
    if (offsetRef.current.x === 0 && offsetRef.current.y === 0) return;
    offsetRef.current = ZERO_FLOATING_BAR_OFFSET;
    applyPillTransform(pillRef.current, ZERO_FLOATING_BAR_OFFSET);
    updateOffsetRef.current(ZERO_FLOATING_BAR_OFFSET);
  }, []);

  useEffect(() => {
    if (!takeoverFailed) {
      if (shownFailureOperationRef.current === operationId) {
        shownFailureOperationRef.current = null;
      }
      return;
    }
    if (shownFailureOperationRef.current === operationId) return;
    shownFailureOperationRef.current = operationId;
    showError(t('terminal.agentLease.takeoverFailed'));
  }, [operationId, takeoverFailed, showError, t]);
  const feedback = lease.terminalOwned ? agentTerminalCommandFeedback(lease) : null;
  const activityLabel = escapeConfirmPending && !lease.takeoverRequested
    ? t('terminal.agentLease.pressEscAgainTakeover')
    : recoveryRequired
      ? t('terminal.agentLease.inputRecoveryRequired')
      : feedback
        ? t(feedback.label)
        : t(lease.waitingForUserAction ? 'terminal.agentLease.waitingForUserAction' : 'terminal.agentLease.turnRunning');
  const interactionHint = feedback
    ? t(lease.inputBlocked ? 'terminal.agentLease.inputBlockedAccessibleHint' : feedback.hint)
    : null;
  const modeLabel = recoveryRequired
    ? t('terminal.agentLease.recoveryReconnectHint')
    : visibleCommandUnavailable
      ? t('terminal.agentLease.visibleCommandUnavailable')
      : t('terminal.agentLease.visibleCommandLabel');
  const warningIdentity = recoveryRequired || visibleCommandUnavailable;
  const workspaceLabel = t(ownerWorkspace === 'agentWorkspace' ? 'terminal.occupancy.agentWorkspace' : 'terminal.occupancy.terminal');
  const inputLabel = inputLocked ? t('terminal.agentLease.inputLockedLabel') : null;
  const floatingMetaText = [modeLabel, workspaceLabel, inputLabel].filter(Boolean).join(' · ');
  const identity = (
    <span className={cn(
      'grid size-5 shrink-0 place-items-center rounded-md',
      warningIdentity
        ? 'bg-app-warning/15 text-app-warning'
        : 'agent-terminal-lease-identity-waiting',
    )}
      data-testid="agent-terminal-lease-identity">
      {warningIdentity
        ? <TriangleAlertIcon aria-hidden="true" className="size-3" />
        : <TerminalIcon aria-hidden="true" className="size-3" />}
    </span>
  );

  const statusSummary = (
    <div className="agent-terminal-lease-status flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
      <TooltipProvider>
        <Tooltip
          open={isDragging ? false : identityTooltipOpen}
          onOpenChange={(next) => setIdentityTooltipOpen(isDragging ? false : next)}
        >
          <TooltipTrigger render={identity} />
          <TooltipContent
            align="start"
            side="bottom"
            sideOffset={6}
            className="flex max-w-[min(24rem,calc(100vw-16px))] flex-col flex-nowrap items-start gap-1 px-2.5 py-1.5 break-normal wrap-anywhere"
          >
            <AgentLeaseTooltipContent
              metaText={`${modeLabel} · ${workspaceLabel}`}
              commandDisplay={lease.commandDisplay}
            />
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <div className="flex min-w-0 flex-col @max-[220px]/terminal-lease:hidden @min-[420px]/terminal-lease:flex-row @min-[420px]/terminal-lease:items-center @min-[420px]/terminal-lease:gap-1.5" aria-hidden="true">
        <div className="agent-terminal-lease-description truncate text-xs leading-3.5 font-semibold text-app-text">
          {activityLabel}
        </div>
        <div className="flex min-w-0 items-center gap-1 text-[11px] leading-3 text-app-text-soft">
          <span className={cn('truncate', inputLocked && 'hidden @min-[520px]/terminal-lease:inline')}>{modeLabel}</span>
          {inputLabel && <>
            <span className={cn(inputLocked && 'hidden @min-[520px]/terminal-lease:inline')}>·</span>
            <span className="truncate">{inputLabel}</span>
          </>}
        </div>
      </div>
    </div>
  );

  if (lease.waitingForUserAction) {
    return (
      <div
        className="@container/terminal-lease flex shrink-0 items-center justify-between gap-2 border-b border-app-border/50 bg-app-surface px-2.5 py-1 text-xs text-app-text"
        data-testid="agent-terminal-lease-bar"
        data-layout="banner"
        data-operation-id={lease.operationId}
        data-terminal-owned={lease.terminalOwned || undefined}
        data-input-blocked={lease.inputBlocked || undefined}
      >
        {statusSummary}
        {handoffControl ? (
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="agent-terminal-handoff-issue max-w-full truncate @max-[260px]/terminal-lease:hidden"
              disabled={handoffControl.pending}
              onClick={() => {
                openTerminalTask(lease);
                handoffControl.openFeedback();
              }}
            >
              {t('ai.workspace.question.actionReportIssue')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              className="agent-terminal-handoff-complete max-w-full truncate"
              disabled={handoffControl.pending}
              aria-busy={handoffControl.pending || undefined}
              onClick={handoffControl.complete}
            >
              {t(handoffControl.pending ? 'ai.workspace.question.submitting' : 'ai.workspace.question.actionComplete')}
            </Button>
          </div>
        ) : !viewingOwnerTask ? (
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="secondary"
              size="xs"
              className="agent-terminal-open-task max-w-full truncate"
              onClick={() => openTerminalTask(lease)}
            >
              {t('terminal.agentLease.openTask')}
            </Button>
          </div>
        ) : null}
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {[activityLabel, modeLabel, workspaceLabel, inputLabel, interactionHint].filter(Boolean).join(' · ')}
        </span>
      </div>
    );
  }

  const pillTransform = formatFloatingBarTransform(offset);
  const pillStyle: React.CSSProperties | undefined = pillTransform
    ? { transform: pillTransform }
    : undefined;

  return (
    <div
      ref={barRef}
      className={cn(
        '@container/terminal-lease pointer-events-none absolute inset-x-2 z-20 flex justify-end',
        searchOpen ? 'top-14' : 'top-2',
      )}
      data-testid="agent-terminal-lease-bar"
      data-layout="floating"
      data-operation-id={lease.operationId}
      data-terminal-owned={lease.terminalOwned || undefined}
      data-input-blocked={lease.inputBlocked || undefined}
    >
      <div
        ref={pillRef}
        style={pillStyle}
        data-dragging={isDragging || undefined}
        data-warning={warningIdentity || undefined}
        onPointerDown={handlePillPointerDown}
        onLostPointerCapture={(event) => finishDrag(event.pointerId)}
        onDoubleClick={handlePillDoubleClick}
        className={cn(
          'agent-terminal-lease-pill pointer-events-auto relative inline-flex max-w-full min-w-0 touch-none select-none items-center gap-2 rounded-full border py-1 pr-1 pl-2.5 backdrop-blur-md @max-[160px]/terminal-lease:gap-0 @max-[160px]/terminal-lease:pl-1 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150 motion-safe:ease-out',
          isDragging ? 'cursor-grabbing' : 'cursor-default',
        )}
      >
        <TooltipProvider>
          <Tooltip
            open={isDragging ? false : identityTooltipOpen}
            onOpenChange={(next) => setIdentityTooltipOpen(isDragging ? false : next)}
          >
            <TooltipTrigger
              render={
                <div
                  className="agent-terminal-lease-status flex min-w-0 items-center gap-1 overflow-hidden @max-[160px]/terminal-lease:hidden"
                />
              }
            >
              {warningIdentity ? (
                <span
                  className="grid size-4 shrink-0 place-items-center text-app-warning"
                  data-testid="agent-terminal-lease-identity"
                >
                  <TriangleAlertIcon aria-hidden="true" className="size-3.5" />
                </span>
              ) : (
                <span
                  className="agent-terminal-lease-dot size-2 shrink-0 rounded-full motion-safe:animate-pulse"
                  data-testid="agent-terminal-lease-identity"
                  aria-hidden="true"
                />
              )}
              <span
                className="agent-terminal-lease-description truncate text-xs leading-4 font-medium text-app-text @max-[240px]/terminal-lease:hidden"
                aria-hidden="true"
              >
                {activityLabel}
              </span>
            </TooltipTrigger>
            <TooltipContent
              anchor={pillRef}
              align="start"
              side="bottom"
              sideOffset={6}
              className="flex max-w-[min(24rem,calc(100vw-16px))] flex-col flex-nowrap items-start gap-1 px-2.5 py-1.5 break-normal wrap-anywhere"
            >
              <AgentLeaseTooltipContent
                metaText={floatingMetaText}
                commandDisplay={lease.commandDisplay}
              />
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
        <span
          aria-hidden="true"
          className="h-3.5 w-px shrink-0 bg-app-border/70 @max-[160px]/terminal-lease:hidden"
        />
        <div
          className="flex shrink-0 cursor-default items-center gap-1 @max-[160px]/terminal-lease:min-w-0 @max-[160px]/terminal-lease:shrink"
          onPointerDown={(event) => event.stopPropagation()}
        >
          {!viewingOwnerTask && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="agent-terminal-open-task max-w-full truncate rounded-full @max-[380px]/terminal-lease:hidden"
              onClick={() => openTerminalTask(lease)}
            >
              {t('terminal.agentLease.openTask')}
            </Button>
          )}
          <Button
            type="button"
            variant="soft"
            size="xs"
            className="agent-terminal-takeover max-w-full min-w-0 truncate rounded-full"
            disabled={lease.takeoverRequested}
            aria-busy={lease.takeoverRequested || undefined}
            onClick={lease.requestTakeover}
          >
            {t(lease.takeoverRequested ? 'terminal.agentLease.takingOver' : 'terminal.agentLease.takeover')}
          </Button>
        </div>
      </div>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {[activityLabel, modeLabel, workspaceLabel, inputLabel, interactionHint].filter(Boolean).join(' · ')}
      </span>
    </div>
  );
};

// Wait for the selection to stop changing before copying it, so a real drag
// that moves the pointer across cells doesn't write every intermediate state
// to the clipboard on its way to the final selection.
export const COPY_ON_SELECT_DEBOUNCE_MS = 250;

function formatPasteTargetLabel(session: TerminalSessionState): string {
  return session.host === 'local' && session.port === 0
    ? session.title
    : `${session.title} (${session.username}@${session.host}:${session.port})`;
}

const TerminalPromptIndicator: React.FC<{
  label: string;
  animatedDots?: boolean;
  tone?: 'default' | 'warning';
}> = ({ label, animatedDots = false, tone = 'default' }) => (
  <div
    className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-4"
    role="status"
    aria-label={label}
  >
    <span className="inline-flex max-w-full select-none items-center gap-1 rounded-sm border border-app-border/75 bg-app-surface/90 px-3 py-1.5 text-xs leading-4 font-medium text-app-text shadow-xs backdrop-blur-md tabular-nums motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:duration-150 motion-safe:ease-out">
      {animatedDots && (
        <Spinner
          className={cn(
            'size-3.5 shrink-0',
            tone === 'warning' ? 'text-app-warning' : 'text-app-text-soft',
          )}
          role={undefined}
          aria-label={undefined}
          aria-hidden="true"
        />
      )}
      <span className="min-w-0 leading-4" aria-hidden="true">
        {label}
        {animatedDots && (
          <span className="inline-flex text-app-text-soft">
            {[0, 1, 2].map((index) => (
              <span
                key={index}
                className="inline-block animate-pulse"
                style={{ animationDelay: `${index * 200}ms` }}
              >
                .
              </span>
            ))}
          </span>
        )}
      </span>
    </span>
  </div>
);

export const TERMINAL_TOP_STATUS_BAR_CLASS =
  'flex h-8 shrink-0 items-center justify-between gap-1 border-b-[0.5px] border-border/50 bg-app-surface pl-3 pr-1 text-xs text-app-text';

function TerminalStatusBarText({ text }: { readonly text: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span tabIndex={0} className="truncate" />}>
        {text}
      </TooltipTrigger>
      <TooltipContent role="tooltip" side="bottom" align="start">
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

interface TerminalPaneProps {
  activeSession: TerminalSessionState | null;
  isActive?: boolean;
  isVisible?: boolean;
}

export const TerminalPane: React.FC<TerminalPaneProps> = ({
  activeSession,
  isActive = true,
  isVisible = true,
}) => {
  const paneRef = useRef<HTMLDivElement>(null);
  const resizeBoundaryRef = useRef<HTMLDivElement>(null);
  const { t } = useI18n();
  const reconnectSession = useReconnectSession();
  const { error: showError } = useToast();
  const agentSandboxEnabled = useAiSettingsStore((state) => state.agentSandboxEnabled);
  const agentSandboxNetworkMode = useAiSettingsStore((state) => state.agentSandboxNetworkMode);
  const agentSandboxNetworkAllowlist = useAiSettingsStore((state) => state.agentSandboxNetworkAllowlist);
  const [sandboxRestarting, setSandboxRestarting] = useState(false);
  const sandboxBinding = activeSession?.ptyInfo?.sandboxBinding;
  const sessionSandboxDomains = useSessionSandboxDomainsStore((state) => (
    sandboxBinding ? (state.domainsBySession[sandboxBinding.agentSessionId] ?? EMPTY_SANDBOX_DOMAINS) : EMPTY_SANDBOX_DOMAINS
  ));
  const sandboxDisabled = Boolean(sandboxBinding && !agentSandboxEnabled);
  const sandboxPolicyDrifted = Boolean(
    sandboxBinding
    && agentSandboxEnabled
    && hasSandboxPtyPolicyDrifted(
      sandboxBinding,
      agentSandboxNetworkMode,
      agentSandboxNetworkAllowlist,
      sessionSandboxDomains,
    ),
  );
  const sandboxBoundAllowlistCount = sandboxBinding?.allowedDomains?.length ?? agentSandboxNetworkAllowlist.length;
  const sandboxNetworkLabel = sandboxBinding?.networkMode === 'devRegistries'
    ? t('ai.sandboxStatus.networkDevRegistries')
    : sandboxBinding?.networkMode === 'customAllowlist' && sandboxBoundAllowlistCount > 0
      ? t('ai.sandboxStatus.networkCustomAllowlist', { count: sandboxBoundAllowlistCount })
      : t('ai.sandboxStatus.networkBlocked');
  const handleRestartSandboxTerminal = useCallback(async () => {
    if (!sandboxBinding || !activeSession || sandboxRestarting) return;
    setSandboxRestarting(true);
    try {
      await ensureManagedSandboxTerminal(sandboxBinding.agentSessionId, {
        replacesSessionId: activeSession.sessionId,
        formatTitle: (shell) => t('terminal.sandbox.tabTitle', { shell }),
      });
    } catch {
      showError(t('terminal.sandbox.restartFailed'));
    } finally {
      setSandboxRestarting(false);
    }
  }, [activeSession, sandboxBinding, sandboxRestarting, showError, t]);
  const copyOnSelect = useAppStore((state) => state.terminalCopyOnSelect);
  const multiLinePasteWarning = useAppStore((state) => state.terminalMultiLinePasteWarning);
  const largePasteWarning = useAppStore((state) => state.terminalLargePasteWarning);
  const trimTrailingWhitespace = useAppStore((state) => state.terminalTrimTrailingWhitespace);
  const colorScheme = useAppStore((state) => state.terminalColorScheme);
  const colorOverrides = useAppStore((state) => state.terminalColorOverrides);
  const terminalTheme = colorScheme === 'app' ? colorOverrides : resolveTerminalTheme(colorScheme, colorOverrides);
  const terminalSurfaceStyle: React.CSSProperties = {
    backgroundColor: terminalTheme?.background ?? 'var(--app-surface)',
    color: terminalTheme?.foreground ?? 'var(--app-text)',
  };
  const [searchState, setSearchState] = useState<{ open: boolean; controller: TerminalController | undefined }>({
    open: false,
    controller: undefined,
  });
  const [searchInitialQuery, setSearchInitialQuery] = useState('');
  const floatingLeaseBarOffsetRef = useRef<FloatingBarOffset>(ZERO_FLOATING_BAR_OFFSET);
  const [pendingPaste, setPendingPaste] = useState<{
    sessionId: string;
    text: string;
    target: string;
    targets: string[];
    targetLabels: string[];
    terminalRows?: number;
    isAlternateBuffer?: boolean;
  } | null>(null);
  const activeSessionId = activeSession?.sessionId ?? null;
  const currentSessionIdRef = useRef(activeSessionId);
  currentSessionIdRef.current = activeSessionId;
  const controller = useSyncExternalStore(terminalRegistry.subscribe, () =>
    activeSessionId === null ? undefined : terminalRegistry.get(activeSessionId),
  );
  const searchOpen = searchState.open && searchState.controller === controller;
  const previousControllerRef = useRef(controller);
  useEffect(() => {
    if (previousControllerRef.current === controller) return;
    previousControllerRef.current = controller;
    setSearchState({ open: false, controller: undefined });
    setSearchInitialQuery('');
    floatingLeaseBarOffsetRef.current = ZERO_FLOATING_BAR_OFFSET;
  }, [controller]);
  const terminal = controller?.terminal ?? null;
  const searchAddon = controller?.searchAddon;
  const preparingInput = useSyncExternalStore(
    terminalInputReadiness.subscribe,
    () => terminalInputReadiness.isPreparing(activeSessionId),
  );
  const activeLease = useSyncExternalStore(
    agentTerminalLeaseState.subscribe,
    () => agentTerminalLeaseState.get(activeSessionId),
  );
  const inputLocked = !!activeLease && agentTerminalLeaseState.blocksUserInput(
    activeLease.sessionId, activeSession?.foregroundHandoffActive,
  );
  const agentTyping = inputLocked && activeLease.terminalOwned && activeLease.commandExecution !== false
    && agentTerminalCommandFeedback(activeLease).label === 'terminal.agentLease.commandTyping';
  const { focus, clearSearch } = useActiveController(
    paneRef,
    activeSessionId,
    isActive && !searchOpen,
    isVisible,
    controller ?? null,
  );
  const hasPendingRestoredLayout = useTerminalStore((state) => state.restoredLayout !== null);
  useEffect(() => {
    if (!isVisible || hasPendingRestoredLayout || !activeSession?.pendingLocalRestore) return;
    if (activeSession.status !== 'disconnected' || activeSession.reconnecting) return;
    void reconnectSession(activeSession.sessionId);
  }, [
    isVisible,
    hasPendingRestoredLayout,
    activeSession?.sessionId,
    activeSession?.pendingLocalRestore,
    activeSession?.status,
    activeSession?.reconnecting,
    reconnectSession,
  ]);
  const [foregroundTakeoverPending, setForegroundTakeoverPending] = useState(false);
  useEffect(() => {
    setForegroundTakeoverPending(false);
  }, [activeSessionId, activeSession?.uncertainCommand?.operationId, activeSession?.foregroundHandoffActive]);
  const handleTakeoverUncertainForeground = useCallback(async () => {
    if (!activeSession?.uncertainCommand || foregroundTakeoverPending) return;
    setForegroundTakeoverPending(true);
    try {
      const handedOff = await invokeHandoffUncertainForeground({
        sessionId: activeSession.sessionId,
        agentSessionId: activeSession.uncertainCommand.agentSessionId,
        operationId: activeSession.uncertainCommand.operationId,
      });
      if (!handedOff) {
        showError(t('terminal.notice.foregroundTakeoverFailed'));
        return;
      }
      focus();
    } catch {
      showError(t('terminal.notice.foregroundTakeoverFailed'));
    } finally {
      setForegroundTakeoverPending(false);
    }
  }, [activeSession, focus, foregroundTakeoverPending, showError, t]);

  useLayoutEffect(() => {
    if (!terminal || !agentTyping) return;
    const previous = terminal.options.cursorInactiveStyle;
    terminal.options.cursorInactiveStyle = 'block';
    // xterm initializes the cursor on first keyboard focus. Agent typing can
    // be the first interaction, so initialize the renderer without focusing it.
    const { _core } = terminal as unknown as { _core?: { _showCursor?: () => void } };
    _core?._showCursor?.();
    return () => { terminal.options.cursorInactiveStyle = previous; };
  }, [terminal, agentTyping]);

  const connecting = activeSession?.status === 'connecting' && !activeSession.reconnecting;
  // Once the overlay appears, hold it for MIN_CONNECTING_OVERLAY_MS even if
  // the session connects faster than that.
  const [overlayHold, setOverlayHold] = useState<{ sessionId: string; until: number } | null>(null);

  useEffect(() => {
    if (!connecting || !activeSessionId) return;
    setOverlayHold((prev) =>
      prev?.sessionId === activeSessionId
        ? prev
        : { sessionId: activeSessionId, until: Date.now() + MIN_CONNECTING_OVERLAY_MS },
    );
  }, [connecting, activeSessionId]);

  useEffect(() => {
    if (!overlayHold) return;
    const delay = overlayHold.until - Date.now();
    if (delay <= 0) {
      setOverlayHold(null);
      return;
    }
    const timer = window.setTimeout(() => setOverlayHold(null), delay);
    return () => window.clearTimeout(timer);
  }, [overlayHold]);

  // The hold only smooths the connecting -> connected transition; failures
  // should surface immediately.
  const showConnectingOverlay = Boolean(
    activeSession &&
      (connecting ||
        (overlayHold?.sessionId === activeSession.sessionId &&
          activeSession.status === 'connected')),
  );
  const showPreparingInputPrompt = preparingInput && activeSession?.status === 'connected' && !activeSession.reconnecting;
  const showInputBlockedPrompt = activeLease?.inputBlocked && !activeSession?.reconnecting && !preparingInput;
  const showResizeIndicator = isVisible && !showConnectingOverlay && !activeSession?.reconnecting
    && !showPreparingInputPrompt && !showInputBlockedPrompt;

  const handleOpenSearch = useCallback((): void => {
    if (searchOpen) return;
    const selection = terminal?.getSelection() ?? '';
    setSearchInitialQuery(selection.trim() && !/[\r\n]/.test(selection) ? selection : '');
    setSearchState({ open: true, controller });
  }, [controller, searchOpen, terminal]);

  const handleCloseSearch = useCallback((): void => {
    clearSearch();
    setSearchState({ open: false, controller: undefined });
    focus();
  }, [clearSearch, focus]);

  const pasteText = useCallback((text: string): void => {
    if (!activeSessionId || !text || !terminal) return;
    const session = useTerminalStore.getState().sessions.find(item => item.sessionId === activeSessionId);
    const controller = terminalRegistry.get(activeSessionId);
    if (currentSessionIdRef.current !== activeSessionId || session?.status !== 'connected'
      || session.pendingConnection
      || session.readOnly
      || !controller || controller.terminal !== terminal
      || terminalInputReadiness.isPreparing(activeSessionId)
      || agentTerminalLeaseState.blocksUserInput(activeSessionId, session.foregroundHandoffActive)) {
      showError(t('terminal.feedback.pasteUnavailable'));
      return;
    }
    const targets = getTerminalBroadcastTargets(activeSessionId);
    const multiline = /[\r\n]/.test(text);
    const hasControlChars = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text);
    const large = new Blob([text]).size > 5 * 1024;
    if (((multiLinePasteWarning || targets.length > 0) && multiline)
      || hasControlChars
      || ((largePasteWarning || targets.length > 0) && large)) {
      const sessionsById = new Map(
        useTerminalStore.getState().sessions.map((item) => [item.sessionId, item]),
      );
      const targetLabels = targets.length > 0
        ? [
            formatPasteTargetLabel(session),
            ...targets
              .map((id) => sessionsById.get(id))
              .filter((item): item is TerminalSessionState => Boolean(item))
              .map(formatPasteTargetLabel),
          ]
        : [];
      setPendingPaste({
        sessionId: activeSessionId,
        text,
        targets,
        target: formatPasteTargetLabel(session),
        targetLabels,
        terminalRows: terminal.rows,
        isAlternateBuffer: terminal.buffer?.active?.type === 'alternate',
      });
      return;
    }
    controller.pasteUserText(text, targets.length > 0);
  }, [activeSessionId, terminal, multiLinePasteWarning, largePasteWarning, showError, t]);

  useEffect(() => {
    if (!isActive) return;
    const handleOpenSearchRequest = (): void => handleOpenSearch();
    const handleClearScreen = (): void => {
      if (!terminal || !activeSessionId) return;
      void clearTerminalScreen(terminal, activeSessionId).then((result) => {
        if (result !== 'requested') {
          showError(t(result === 'unavailable' ? 'terminal.menu.clearUnavailable' : 'terminal.menu.clearBlocked'));
        }
      }).catch(() => {
        showError(t('terminal.notice.writeFailedLabel'));
      });
    };
    const handleScrollBottom = (): void => {
      terminal?.scrollToBottom();
    };
    const handleSendToAi = (): void => {
      if (!terminal || !activeSessionId) return;
      const selection = terminal.getSelection();
      if (!selection) return;
      const session = useTerminalStore.getState().sessions.find((item) => item.sessionId === activeSessionId);
      const text = `${t('terminal.menu.source', { target: session?.title ?? '' })}\n${selection}`;
      sendTerminalTextToAi(activeSessionId, text);
    };
    document.addEventListener('shellspan:find-terminal', handleOpenSearchRequest);
    document.addEventListener('shellspan:clear-terminal-screen', handleClearScreen);
    document.addEventListener('shellspan:scroll-terminal-bottom', handleScrollBottom);
    document.addEventListener('shellspan:send-terminal-to-ai', handleSendToAi);
    return () => {
      document.removeEventListener('shellspan:find-terminal', handleOpenSearchRequest);
      document.removeEventListener('shellspan:clear-terminal-screen', handleClearScreen);
      document.removeEventListener('shellspan:scroll-terminal-bottom', handleScrollBottom);
      document.removeEventListener('shellspan:send-terminal-to-ai', handleSendToAi);
    };
  }, [activeSessionId, handleOpenSearch, isActive, showError, t, terminal]);

  const [escapeConfirmPending, setEscapeConfirmPending] = useState(false);
  const escapeConfirmTimerRef = useRef<number | null>(null);
  const clearEscapeConfirm = useCallback((): void => {
    if (escapeConfirmTimerRef.current !== null) {
      window.clearTimeout(escapeConfirmTimerRef.current);
      escapeConfirmTimerRef.current = null;
    }
    setEscapeConfirmPending(false);
  }, []);
  const armEscapeConfirm = useCallback((): void => {
    if (escapeConfirmTimerRef.current !== null) {
      window.clearTimeout(escapeConfirmTimerRef.current);
    }
    setEscapeConfirmPending(true);
    escapeConfirmTimerRef.current = window.setTimeout(() => {
      escapeConfirmTimerRef.current = null;
      setEscapeConfirmPending(false);
    }, 2500);
  }, []);
  useEffect(() => {
    if (!inputLocked || !activeLease || activeLease.takeoverRequested) {
      clearEscapeConfirm();
    }
  }, [activeLease, clearEscapeConfirm, inputLocked]);
  useEffect(() => () => clearEscapeConfirm(), [clearEscapeConfirm]);

  const keyPasteHandlersRef = useRef({
    activeLease,
    inputLocked,
    searchOpen,
    escapeConfirmPending,
    armEscapeConfirm,
    clearEscapeConfirm,
    handleCloseSearch,
    showError,
    t,
    trimTrailingWhitespace,
    pasteText,
  });
  keyPasteHandlersRef.current = {
    activeLease,
    inputLocked,
    searchOpen,
    escapeConfirmPending,
    armEscapeConfirm,
    clearEscapeConfirm,
    handleCloseSearch,
    showError,
    t,
    trimTrailingWhitespace,
    pasteText,
  };

  // Bind xterm custom key handler for app shortcuts, find/escape, and copy.
  useEffect(() => {
    if (!terminal) return;

    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      const latest = keyPasteHandlersRef.current;

      // Leader-key chords (default Ctrl+B then a command key) are resolved
      // before anything else and never reach the pty.
      if (handleTerminalLeaderKeydown(event)) {
        event.preventDefault();
        event.stopPropagation();
        return false;
      }

      const platform = getPlatform();
      const settings = useAppStore.getState();
      const fontSize = terminalFontSizeAfterKey(event, platform, settings.terminalFontSize);
      if (fontSize !== null) {
        event.preventDefault();
        event.stopPropagation();
        settings.setTerminalFontSize(fontSize);
        return false;
      }
      const isCopyShortcut =
        (platform === 'macos' && event.metaKey && event.key.toLowerCase() === 'c') ||
        (platform !== 'macos' && event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'c');

      // Find follows the configurable binding so it cannot diverge from the
      // app-level shortcut map. Copy stays hardcoded: it mirrors the OS
      // clipboard convention whose default differs per platform.
      const shortcuts = effectiveShortcuts();
      const isFindShortcut = eventMatchesShortcut(event, shortcuts.findTerminal);
      const isTabSwitcherShortcut = eventMatchesShortcut(
        event,
        shortcuts.switchTerminalTab,
      );

      // Document-level handlers run after xterm's textarea handler. Consume
      // the chord here so it opens the app UI without first writing a control
      // sequence to the active remote shell.
      if (isTabSwitcherShortcut) {
        event.preventDefault();
        event.stopPropagation();
        document.dispatchEvent(new Event('shellspan:switch-terminal-tab'));
        return false;
      }

      if (isFindShortcut) {
        event.preventDefault();
        event.stopPropagation();
        document.dispatchEvent(new Event('shellspan:find-terminal'));
        return false;
      }

      const matchesDocumentShortcut = (Object.keys(shortcuts) as ShortcutAction[]).some((candidate) => {
        if (candidate === 'terminalLeader' || isLeaderShortcutAction(candidate)) return false;
        const scope = SHORTCUT_SCOPES[candidate];
        if (scope !== 'global' && scope !== 'terminal') return false;
        return eventMatchesShortcut(event, shortcuts[candidate]);
      });
      if (matchesDocumentShortcut) {
        return false;
      }

      if (isCopyShortcut) {
        const selection = terminal.getSelection();
        if (selection) {
          event.preventDefault();
          const copiedText = latest.trimTrailingWhitespace
            ? selection.replace(/[ \t]+(?=\r?$)/gm, '')
            : selection;
          void copyTerminalText(copiedText);
          return false;
        }
      }

      if (event.key === 'Escape') {
        if (latest.searchOpen) {
          event.preventDefault();
          latest.handleCloseSearch();
          return false;
        }
        if (terminal.hasSelection()) {
          event.preventDefault();
          terminal.clearSelection();
          return false;
        }
        if (latest.inputLocked && latest.activeLease) {
          event.preventDefault();
          event.stopPropagation();
          if (latest.activeLease.takeoverRequested || latest.escapeConfirmPending) {
            latest.clearEscapeConfirm();
            latest.activeLease.requestTakeover();
          } else {
            latest.armEscapeConfirm();
          }
          return false;
        }
      }

      return true;
    });

    return () => {
      // Reset key handler to avoid stale closures when terminal changes.
      terminal.attachCustomKeyEventHandler(() => true);
    };
  }, [terminal]);

  // Session observations and shortcut UI can rerender while a drag settles.
  // Keep its copy timer scoped to the displayed terminal and copy preferences.
  useEffect(() => {
    if (!terminal || !copyOnSelect) return;
    let copyTimeout: number | null = null;
    const selectionDisposable = terminal.onSelectionChange(() => {
      if (copyTimeout !== null) window.clearTimeout(copyTimeout);
      copyTimeout = null;
      if (searchAddon?.selectingMatch || !terminal.getSelection()) return;
      copyTimeout = window.setTimeout(() => {
        copyTimeout = null;
        const selection = terminal.getSelection();
        if (!selection) return;
        const copiedText = trimTrailingWhitespace
          ? selection.replace(/[ \t]+(?=\r?$)/gm, '')
          : selection;
        void copyTerminalText(copiedText);
      }, COPY_ON_SELECT_DEBOUNCE_MS);
    });
    return () => {
      if (copyTimeout !== null) window.clearTimeout(copyTimeout);
      selectionDisposable.dispose();
    };
  }, [activeSessionId, terminal, searchAddon, copyOnSelect, trimTrailingWhitespace]);

  // useActiveController opens xterm in a layout effect only when visible.
  // Install after that effect, including the first hidden -> visible transition.
  useLayoutEffect(() => {
    if (!terminal || !isVisible) return;
    const disposeSelection = installTerminalSelectionGuard(terminal);
    const disposePaste = installTerminalPasteHandler(
      terminal,
      (text) => keyPasteHandlersRef.current.pasteText(text),
      () => keyPasteHandlersRef.current.showError(keyPasteHandlersRef.current.t('terminal.feedback.pasteFailed')),
    );
    return () => {
      disposePaste?.();
      disposeSelection();
    };
  }, [terminal, isVisible]);

  const displayPaste = useLastValue(pendingPaste ?? undefined);
  const isBroadcastPaste = Boolean(displayPaste?.targets.length);
  const detectedPorts = useTerminalStore((state) => (
    activeSessionId ? state.detectedPortsBySession[activeSessionId] : undefined
  ));
  const latestDetectedPort = detectedPorts && detectedPorts.length > 0
    ? detectedPorts[detectedPorts.length - 1]
    : undefined;
  const activeDetectedForward = usePortForwardStore((state) => {
    if (!activeSession?.profileId || !latestDetectedPort) return undefined;
    const configId = `detected-port:${latestDetectedPort.port}`;
    return state.runtimes.find((runtime) => (
      runtime.profileId === activeSession.profileId
      && runtime.configId === configId
      && isPortForwardActive(runtime)
    ));
  });
  const [forwardingDetectedPort, setForwardingDetectedPort] = useState(false);

  const handleForwardDetectedPort = useCallback(async (): Promise<void> => {
    if (!activeSession?.profileId || !latestDetectedPort || forwardingDetectedPort) return;
    const profile = useProfileStore.getState().getProfile(activeSession.profileId);
    if (!profile) return;
    setForwardingDetectedPort(true);
    try {
      await usePortForwardStore.getState().startRule(
        profile,
        {
          id: `detected-port:${latestDetectedPort.port}`,
          name: `Port ${latestDetectedPort.port}`,
          kind: 'local',
          localPort: latestDetectedPort.port,
          remoteHost: '127.0.0.1',
          remotePort: latestDetectedPort.port,
          autoStart: false,
        },
        'manual',
        `terminal:${activeSession.sessionId}`,
      );
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setForwardingDetectedPort(false);
    }
  }, [activeSession, forwardingDetectedPort, latestDetectedPort, showError]);

  const handleOpenDetectedPort = useCallback((): void => {
    if (!latestDetectedPort) return;
    const url = `${latestDetectedPort.scheme}://127.0.0.1:${latestDetectedPort.port}`;
    void invokeOpenUrl(url).catch((error) => {
      showError(error instanceof Error ? error.message : String(error));
    });
  }, [latestDetectedPort, showError]);

  return (
    <div ref={resizeBoundaryRef} className="relative flex h-full w-full flex-col overflow-hidden bg-app-bg" data-terminal-pane-session={activeSessionId}>
      {sandboxBinding && activeSession && (
        <div
          role="status"
          data-terminal-sandbox-bar
          data-sandbox-drifted={sandboxPolicyDrifted || undefined}
          data-sandbox-disabled={sandboxDisabled || undefined}
          className={TERMINAL_TOP_STATUS_BAR_CLASS}
        >
          <span className="flex min-w-0 items-center gap-1">
            {sandboxDisabled || sandboxPolicyDrifted ? (
              <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-app-warning" />
            ) : (
              <ShieldCheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-app-success" />
            )}
            <TerminalStatusBarText
              text={sandboxDisabled
                ? t('terminal.sandbox.disabledBanner')
                : sandboxPolicyDrifted
                  ? t('terminal.sandbox.policyDriftBanner')
                  : `${t('terminal.sandbox.bannerLabel')} · ${sandboxNetworkLabel}`}
            />
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {!sandboxDisabled && (
              <SandboxSyncDialog sessionId={sandboxBinding.agentSessionId} />
            )}
            {(sandboxPolicyDrifted || activeSession.status === 'disconnected' || activeSession.status === 'error') && !sandboxDisabled && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={sandboxRestarting}
                onClick={() => {
                  void handleRestartSandboxTerminal();
                }}
              >
                <RefreshCwIcon aria-hidden="true" className={cn('size-3', sandboxRestarting && 'animate-spin')} />
                <span>{t(sandboxRestarting ? 'terminal.sandbox.restarting' : 'terminal.sandbox.restart')}</span>
              </Button>
            )}
          </div>
        </div>
      )}
      {activeSession?.readOnly && (
        <div role="status" data-terminal-readonly-bar className={TERMINAL_TOP_STATUS_BAR_CLASS}>
          <span className="flex min-w-0 items-center gap-1">
            <LockIcon aria-hidden="true" className="size-3.5 shrink-0 text-app-text-soft" />
            <TerminalStatusBarText text={t('terminal.inputLock.label')} />
          </span>
          <Button type="button" size="xs" variant="ghost" className="shrink-0" onClick={() => {
            useTerminalStore.getState().toggleReadOnly(activeSession.sessionId);
            focus();
          }}>{t('terminal.inputLock.unlock')}</Button>
        </div>
      )}
      {activeSession?.status === 'connected' && !activeSession.reconnecting && !activeLease && (
        activeSession.nativeRecoveryRequired
        || (
          activeSession.uncertainCommand
          && (activeSession.integrationState !== 'ready' || !activeSession.uncertainCommand.startObserved)
        )
      ) && (
        <div role="status" data-terminal-recovery-bar className={TERMINAL_TOP_STATUS_BAR_CLASS}>
          <span className="flex min-w-0 items-center gap-1">
            <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-app-warning" />
            <TerminalStatusBarText text={t('terminal.notice.inputRecoveryRequired')} />
          </span>
          <Button type="button" size="xs" variant="ghost" className="shrink-0" onClick={() => {
            void reconnectSession(activeSession.sessionId);
          }}>{t('terminal.menu.reconnect')}</Button>
        </div>
      )}
      {activeSession?.status === 'connected'
        && !activeSession.reconnecting
        && !activeLease
        && !activeSession.nativeRecoveryRequired
        && !activeSession.foregroundHandoffActive
        && activeSession.integrationState === 'ready'
        && activeSession.uncertainCommand?.startObserved && (
        <div role="status" data-terminal-recovery-bar className={TERMINAL_TOP_STATUS_BAR_CLASS}>
          <span className="flex min-w-0 items-center gap-1">
            <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-app-warning" />
            <TerminalStatusBarText text={t('terminal.notice.foregroundProgramTakeoverRequired')} />
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="shrink-0"
            disabled={foregroundTakeoverPending}
            onClick={() => {
              void handleTakeoverUncertainForeground();
            }}
          >
            {t(foregroundTakeoverPending ? 'terminal.agentLease.takingOver' : 'terminal.notice.takeoverInput')}
          </Button>
        </div>
      )}
      {activeSession?.status === 'connected'
        && !activeSession.reconnecting
        && activeSession.profileId
        && latestDetectedPort && (
        <div role="status" data-terminal-detected-port-bar className={TERMINAL_TOP_STATUS_BAR_CLASS}>
          <span className="flex min-w-0 items-center gap-1">
            <RadioTowerIcon aria-hidden="true" className="size-3.5 shrink-0 text-app-accent" />
            <TerminalStatusBarText
              text={activeDetectedForward?.status === 'running'
                ? t('terminal.detectedPort.forwardedLabel', {
                    port: latestDetectedPort.port,
                    localPort: latestDetectedPort.port,
                  })
                : latestDetectedPort.processName
                  ? t('terminal.detectedPort.labelWithProcess', {
                      port: latestDetectedPort.port,
                      process: latestDetectedPort.processName,
                    })
                  : t('terminal.detectedPort.label', { port: latestDetectedPort.port })}
            />
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {activeDetectedForward?.status === 'running' ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={handleOpenDetectedPort}
              >
                {t('terminal.detectedPort.openBrowser')}
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={forwardingDetectedPort || activeDetectedForward?.status === 'starting'}
                onClick={() => {
                  void handleForwardDetectedPort();
                }}
              >
                {t(
                  forwardingDetectedPort || activeDetectedForward?.status === 'starting'
                    ? 'terminal.detectedPort.forwarding'
                    : 'terminal.detectedPort.forwardAction',
                )}
              </Button>
            )}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    className="text-app-text-soft hover:text-app-text-soft"
                    aria-label={t('terminal.detectedPort.dismiss')}
                    onClick={() => {
                      useTerminalStore
                        .getState()
                        .dismissDetectedRemotePort(activeSession.sessionId, latestDetectedPort.port);
                    }}
                  >
                    <XIcon aria-hidden="true" className="size-3.5" />
                  </Button>
                }
              />
              <TooltipContent>{t('terminal.detectedPort.dismiss')}</TooltipContent>
            </Tooltip>
          </div>
        </div>
      )}
      {activeLease?.waitingForUserAction && (
        <AgentTerminalStatusBar
          lease={activeLease}
          inputLocked={inputLocked}
          visibleCommandUnavailable={Boolean(
            activeSession?.status === 'connected'
            && !activeSession.reconnecting
            && !activeSession.nativeRecoveryRequired
            && activeSession.integrationState === 'unavailable'
            && !activeLease.terminalOwned,
          )}
        />
      )}
      <div className="relative min-h-0 flex-1"
        style={{ backgroundColor: terminalSurfaceStyle.backgroundColor }}>
        {activeLease && !activeLease.waitingForUserAction && (
          <>
            <div
              className="agent-visible-terminal-aura pointer-events-none absolute inset-0 z-10"
              data-testid="agent-visible-terminal-aura"
              aria-hidden="true"
            />
            <AgentTerminalStatusBar
              lease={activeLease}
              inputLocked={inputLocked}
              searchOpen={searchOpen}
              escapeConfirmPending={escapeConfirmPending}
              recoveryRequired={Boolean(
                activeSession?.status === 'connected'
                && activeSession.nativeRecoveryRequired
                && !activeSession.reconnecting,
              )}
              visibleCommandUnavailable={Boolean(
                activeSession?.status === 'connected'
                && !activeSession.reconnecting
                && !activeSession.nativeRecoveryRequired
                && activeSession.integrationState === 'unavailable'
                && !activeLease.terminalOwned,
              )}
              offsetStorageRef={floatingLeaseBarOffsetRef}
            />
          </>
        )}
        {searchOpen && (
          <TerminalSearch addon={searchAddon} initialQuery={searchInitialQuery} onClose={handleCloseSearch} active={isActive && isVisible} />
        )}
        {showConnectingOverlay && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2" style={terminalSurfaceStyle}>
            <Spinner />
            <span className="text-xs">{t('terminal.status.connecting')}...</span>
          </div>
        )}
        {activeSession?.reconnecting && !activeSession.pendingLocalRestore && (
          <TerminalPromptIndicator
            label={activeSession.status === 'connecting' && activeSession.statusMessage
              ? activeSession.statusMessage : t('terminal.notice.reconnectingLabel')}
            animatedDots
            tone="warning"
          />
        )}
        {showPreparingInputPrompt && (
          <TerminalPromptIndicator label={t('terminal.notice.preparingInput')} animatedDots />
        )}
        {showInputBlockedPrompt && (
          <TerminalPromptIndicator
            label={t('terminal.agentLease.inputBlockedPrompt')}
          />
        )}
        <TerminalContentMenu session={activeSession} terminal={terminal} onPaste={pasteText} onSearch={handleOpenSearch}>
          <div ref={paneRef} data-terminal-measure-session={activeSession?.sessionId} className="h-full w-full p-0" />
        </TerminalContentMenu>
        {showResizeIndicator && terminal && (
          <TerminalResizeIndicator key={`resize:${activeSessionId}`} terminal={terminal} boundary={resizeBoundaryRef} />
        )}
      </div>
      <AlertDialog
        open={Boolean(pendingPaste)}
        onOpenChange={(open) => { if (!open) setPendingPaste(null); }}
      >
        <CompactAlertDialogContent className="max-w-md data-[size=default]:sm:max-w-md">
          <CompactAlertDialogHeader className="items-start pb-2">
            <AlertDialogMedia
              className={cn(
                "mt-0.5 mb-0 size-8 shrink-0 rounded-lg *:[svg:not([class*='size-'])]:size-4",
                isBroadcastPaste
                  ? 'bg-app-warning/10 text-app-warning ring-1 ring-inset ring-app-warning/20'
                  : 'bg-muted text-foreground',
              )}
            >
              {isBroadcastPaste
                ? <RadioTowerIcon aria-hidden="true" />
                : <TerminalIcon aria-hidden="true" />}
            </AlertDialogMedia>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <CompactAlertDialogTitle>
                {t(isBroadcastPaste ? 'terminal.broadcast.confirmPaste' : 'terminal.pasteWarning.title')}
              </CompactAlertDialogTitle>
              <CompactAlertDialogDescription className="block min-w-0 max-w-full text-xs leading-5 wrap-anywhere">
                {t('terminal.pasteWarning.description', {
                  lines: displayPaste ? displayPaste.text.split(/\r\n|\r|\n/).length : 0,
                  characters: displayPaste?.text.length ?? 0,
                })}
              </CompactAlertDialogDescription>
            </div>
          </CompactAlertDialogHeader>

          <CompactAlertDialogBody className="pt-1">
            {displayPaste && (
              <TerminalPastePreview
                text={displayPaste.text}
                target={displayPaste.target}
                broadcastTargets={displayPaste.targets.length ? displayPaste.targetLabels : undefined}
                terminalRows={displayPaste.terminalRows}
                isAlternateBuffer={displayPaste.isAlternateBuffer}
              />
            )}
          </CompactAlertDialogBody>

          <CompactAlertDialogFooter>
            <AlertDialogCancel size="sm">
              {t('common.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              size="sm"
              variant={isBroadcastPaste ? 'warning' : 'default'}
              onClick={() => {
                const pending = pendingPaste;
                setPendingPaste(null);
                if (!pending) return;
                const target = terminalRegistry.get(pending.sessionId);
                const targetSession = useTerminalStore.getState().sessions.find((session) => session.sessionId === pending.sessionId);
                if (!target || targetSession?.status !== 'connected'
                  || targetSession.pendingConnection
                  || targetSession.readOnly
                  || terminalInputReadiness.isPreparing(pending.sessionId)
                  || agentTerminalLeaseState.blocksUserInput(pending.sessionId, targetSession.foregroundHandoffActive)) {
                  showError(t('terminal.feedback.pasteUnavailable'));
                } else if (pending.targets.length) {
                  const current = getTerminalBroadcastTargets(pending.sessionId);
                  if (current.length !== pending.targets.length || current.some((id) => !pending.targets.includes(id))) {
                    showError(t('terminal.broadcast.targetsChanged'));
                  } else target.pasteUserText(pending.text, true);
                } else target.pasteUserText(pending.text, false);
              }}
            >
              {t('terminal.pasteWarning.confirm')}
            </AlertDialogAction>
          </CompactAlertDialogFooter>
        </CompactAlertDialogContent>
      </AlertDialog>
    </div>
  );
};
