import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon, RadioTowerIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { cn } from '@/lib/utils';
import type { DetectedRemotePort } from '@/lib/terminal/detected-remote-ports';
import {
  detectedPortConfigId,
  openDetectedRemotePortInBrowser,
  parseDetectedPortFromConfigId,
  startDetectedRemotePortForward,
  stopDetectedRemotePortForward,
} from '@/lib/terminal/detected-port-actions';
import {
  usePortForwardStore,
  type ManagedPortForwardRuntime,
} from '@/stores/portForwardStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';

const EMPTY_DETECTED_PORTS: readonly DetectedRemotePort[] = [];
const FORWARDING_INDICATOR_DELAY_MS = 150;

function isForwardedRuntime(runtime: ManagedPortForwardRuntime): boolean {
  return runtime.status === 'running' || runtime.status === 'stopping';
}

interface ForwardedPortEntry {
  port: number;
  scheme: 'http' | 'https';
  processName?: string;
  runtime: ManagedPortForwardRuntime;
}

export function useSessionHasRemotePorts(session: TerminalSession | null | undefined): boolean {
  const sessionId = session?.status === 'connected' && !session.reconnecting && session.profileId
    ? session.sessionId
    : null;
  const profileId = sessionId ? session?.profileId : undefined;

  const hasDetected = useTerminalStore((state) => (
    sessionId ? (state.detectedPortsBySession[sessionId]?.length ?? 0) > 0 : false
  ));
  const hasForwarded = usePortForwardStore((state) => (
    profileId
      ? state.runtimes.some((runtime) => (
          runtime.profileId === profileId
          && isForwardedRuntime(runtime)
          && parseDetectedPortFromConfigId(runtime.configId) !== undefined
        ))
      : false
  ));
  return hasDetected || hasForwarded;
}

interface ListeningPortRowProps {
  entry: DetectedRemotePort;
  isStarting: boolean;
  onStart: (entry: DetectedRemotePort) => void;
}

const ListeningPortRow: React.FC<ListeningPortRowProps> = ({
  entry,
  isStarting,
  onStart,
}) => {
  const { t } = useI18n();
  const [showStarting, setShowStarting] = useState(false);

  useEffect(() => {
    if (!isStarting) {
      setShowStarting(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setShowStarting(true);
    }, FORWARDING_INDICATOR_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [isStarting]);

  return (
    <div
      data-remote-port-row={entry.port}
      data-remote-port-state={isStarting ? 'starting' : 'listening'}
      className="flex min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-muted/50"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="shrink-0 font-mono text-foreground tabular-nums">
          :{entry.port}
        </span>
        {entry.processName && (
          <span className="min-w-0 truncate text-muted-foreground">
            {entry.processName}
          </span>
        )}
        {entry.isBaseline === false && (
          <span className="shrink-0 rounded bg-app-primary/10 px-1 py-0.5 text-[11px] leading-none text-app-primary">
            {t('terminal.detectedPort.badgeNew')}
          </span>
        )}
      </div>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        disabled={isStarting}
        onClick={() => {
          onStart(entry);
        }}
      >
        {showStarting && <Spinner className="size-3" />}
        {t(showStarting ? 'terminal.detectedPort.forwarding' : 'terminal.detectedPort.forwardShort')}
      </Button>
    </div>
  );
};

export interface RemotePortsPopoverMenuProps {
  session: TerminalSession | null | undefined;
  layout?: 'top' | 'side' | 'side-collapsed';
}

export const RemotePortsPopoverMenu: React.FC<RemotePortsPopoverMenuProps> = ({
  session,
  layout = 'top',
}) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [pendingStartPorts, setPendingStartPorts] = useState<ReadonlySet<number>>(() => new Set());
  const [pendingStopPorts, setPendingStopPorts] = useState<ReadonlySet<number>>(() => new Set());

  const activeSession = session && session.status === 'connected' && !session.reconnecting && session.profileId
    ? session
    : null;
  const sessionId = activeSession?.sessionId ?? null;
  const profileId = activeSession?.profileId;

  const detectedPorts = useTerminalStore((state) => (
    sessionId ? (state.detectedPortsBySession[sessionId] ?? EMPTY_DETECTED_PORTS) : EMPTY_DETECTED_PORTS
  ));
  const runtimes = usePortForwardStore((state) => state.runtimes);

  const { forwardedEntries, listeningEntries, startingPorts } = useMemo(() => {
    if (!profileId) {
      return {
        forwardedEntries: [] as ForwardedPortEntry[],
        listeningEntries: [] as DetectedRemotePort[],
        startingPorts: new Set<number>(),
      };
    }
    const detectedByPort = new Map<number, DetectedRemotePort>();
    for (const item of detectedPorts) {
      detectedByPort.set(item.port, item);
    }

    const forwardedByPort = new Map<number, ManagedPortForwardRuntime>();
    const starting = new Set<number>();
    for (const runtime of runtimes) {
      if (runtime.profileId !== profileId) continue;
      const port = parseDetectedPortFromConfigId(runtime.configId);
      if (port === undefined) continue;
      if (isForwardedRuntime(runtime) && !forwardedByPort.has(port)) {
        forwardedByPort.set(port, runtime);
      } else if (runtime.status === 'starting') {
        starting.add(port);
      }
    }

    const forwarded: ForwardedPortEntry[] = [];
    for (const [port, runtime] of forwardedByPort.entries()) {
      const detected = detectedByPort.get(port);
      forwarded.push({
        port,
        scheme: detected?.scheme ?? (port === 443 || port === 8443 ? 'https' : 'http'),
        processName: detected?.processName,
        runtime,
      });
    }
    forwarded.sort((a, b) => a.port - b.port);

    const listening = detectedPorts
      .filter((item) => !forwardedByPort.has(item.port))
      .slice()
      .sort((a, b) => {
        const baselineDiff = Number(Boolean(a.isBaseline)) - Number(Boolean(b.isBaseline));
        if (baselineDiff !== 0) return baselineDiff;
        return b.detectedAt - a.detectedAt || a.port - b.port;
      });

    return { forwardedEntries: forwarded, listeningEntries: listening, startingPorts: starting };
  }, [detectedPorts, profileId, runtimes]);

  const totalCount = forwardedEntries.length + listeningEntries.length;
  const runningCount = forwardedEntries.filter((entry) => entry.runtime.status === 'running').length;
  const hasActiveForwards = forwardedEntries.length > 0;

  useEffect(() => {
    if (totalCount === 0 && open) {
      setOpen(false);
    }
  }, [open, totalCount]);

  useEffect(() => {
    setOpen(false);
  }, [sessionId]);

  if (!activeSession || totalCount === 0) return null;

  const isSide = layout === 'side' || layout === 'side-collapsed';

  const handleStartForward = async (entry: DetectedRemotePort): Promise<void> => {
    if (pendingStartPorts.has(entry.port) || startingPorts.has(entry.port)) return;
    setPendingStartPorts((prev) => new Set(prev).add(entry.port));
    try {
      await startDetectedRemotePortForward(activeSession, entry);
    } finally {
      setPendingStartPorts((prev) => {
        if (!prev.has(entry.port)) return prev;
        const next = new Set(prev);
        next.delete(entry.port);
        return next;
      });
    }
  };

  const handleStopForward = async (entry: ForwardedPortEntry): Promise<void> => {
    if (pendingStopPorts.has(entry.port)) return;
    setPendingStopPorts((prev) => new Set(prev).add(entry.port));
    try {
      await stopDetectedRemotePortForward(entry.runtime.operationId);
    } catch {
      // Error toast is already surfaced by portForwardStore.stop
    } finally {
      setPendingStopPorts((prev) => {
        if (!prev.has(entry.port)) return prev;
        const next = new Set(prev);
        next.delete(entry.port);
        return next;
      });
    }
  };

  const triggerLabel = hasActiveForwards
    ? t('terminal.detectedPort.pillForwarded', { count: Math.max(runningCount, forwardedEntries.length) })
    : t('terminal.detectedPort.pillLabel');
  const triggerAria = t('terminal.detectedPort.popoverAria', { count: totalCount });

  const triggerButton = layout === 'side-collapsed' ? (
    <Button
      type="button"
      variant={open ? 'plain' : 'ghost'}
      size="icon-xs"
      data-remote-ports-trigger
      aria-label={triggerAria}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        'relative shrink-0',
        open
          ? 'bg-accent text-foreground hover:bg-accent/85'
          : hasActiveForwards
            ? 'text-app-primary hover:text-app-primary'
            : 'text-app-text-soft hover:text-app-text-soft',
      )}
    />
  ) : layout === 'side' ? (
    <Button
      type="button"
      variant={open ? 'plain' : 'ghost'}
      size="xs"
      data-remote-ports-trigger
      aria-label={triggerAria}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        'w-full justify-between gap-1 font-normal',
        open
          ? 'bg-accent text-foreground hover:bg-accent/85'
          : hasActiveForwards
            ? 'text-app-primary hover:text-app-primary'
            : 'text-muted-foreground hover:text-foreground',
      )}
    />
  ) : (
    <Button
      type="button"
      variant={open ? 'plain' : 'ghost'}
      size="xs"
      data-remote-ports-trigger
      aria-label={triggerAria}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        'shrink-0 gap-1',
        open
          ? 'bg-accent text-foreground hover:bg-accent/85'
          : hasActiveForwards
            ? 'text-app-primary hover:text-app-primary'
            : 'text-app-text-soft hover:text-app-text-soft',
      )}
    />
  );

  const triggerChildren = layout === 'side-collapsed' ? (
    <>
      <RadioTowerIcon aria-hidden="true" className="size-3.5 shrink-0" />
      {hasActiveForwards && (
        <span
          aria-hidden="true"
          data-remote-ports-active-dot
          className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-app-success ring-[1.5px] ring-background"
        />
      )}
    </>
  ) : layout === 'side' ? (
    <>
      <span className="flex min-w-0 items-center gap-1">
        <RadioTowerIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="truncate text-xs font-medium">{triggerLabel}</span>
        {!hasActiveForwards && (
          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/70">
            {totalCount}
          </span>
        )}
      </span>
      <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
    </>
  ) : (
    <>
      <RadioTowerIcon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="hidden @min-[340px]/tabbar:inline">{triggerLabel}</span>
      {!hasActiveForwards && <span className="tabular-nums">{totalCount}</span>}
      <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
    </>
  );

  const popoverTrigger = layout === 'side-collapsed' ? (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger render={<PopoverTrigger render={triggerButton} />}>
          {triggerChildren}
        </TooltipTrigger>
        <TooltipContent side="right">{triggerAria}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  ) : (
    <PopoverTrigger render={triggerButton}>
      {triggerChildren}
    </PopoverTrigger>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {popoverTrigger}
      <PopoverContent
        side={isSide ? 'right' : 'bottom'}
        align="end"
        sideOffset={isSide ? 6 : 5}
        data-remote-ports-popover
        className="w-80 gap-1 p-0"
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-1">
          <span className="truncate text-xs font-medium text-foreground">
            {t('terminal.detectedPort.popoverTitle')}
          </span>
          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
            {t('terminal.detectedPort.summary', {
              forwarded: forwardedEntries.length,
              total: totalCount,
            })}
          </span>
        </div>
        <ScrollArea
          vertical
          horizontal={false}
          className="max-h-72 [&_[data-slot=scroll-area-viewport]]:max-h-72"
        >
          <div className="flex flex-col gap-2 px-1.5 pb-2 group-data-[has-overflow-y]/scroll-area:pr-3">
            {forwardedEntries.length > 0 && (
              <div className="flex flex-col gap-0.5" data-remote-ports-forwarded>
                <div className="px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                  {t('terminal.detectedPort.sectionForwarded')}
                </div>
                {forwardedEntries.map((entry) => {
                  const isRunning = entry.runtime.status === 'running';
                  const isStopping = pendingStopPorts.has(entry.port)
                    || entry.runtime.status === 'stopping';
                  return (
                    <div
                      key={detectedPortConfigId(entry.port)}
                      data-remote-port-row={entry.port}
                      data-remote-port-state={entry.runtime.status}
                      className="flex min-w-0 items-center justify-between gap-2 rounded-md bg-muted/50 px-2 py-1 text-xs"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        {isRunning ? (
                          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-app-success" />
                        ) : (
                          <Spinner className="size-3 shrink-0 text-app-warning" />
                        )}
                        <span className="shrink-0 font-mono text-foreground tabular-nums">
                          :{entry.port}
                        </span>
                        {entry.processName && (
                          <span className="min-w-0 truncate text-muted-foreground">
                            {entry.processName}
                          </span>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {isRunning && (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => openDetectedRemotePortInBrowser(entry)}
                          >
                            {t('terminal.detectedPort.openShort')}
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={isStopping}
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          onClick={() => {
                            void handleStopForward(entry);
                          }}
                        >
                          {t('terminal.detectedPort.stopShort')}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="flex flex-col gap-0.5" data-remote-ports-listening>
              <div className="px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                {t('terminal.detectedPort.sectionListening')}
              </div>
              {listeningEntries.length === 0 ? (
                <div className="px-2 py-1.5 text-xs text-muted-foreground">
                  {t('terminal.detectedPort.allForwarded')}
                </div>
              ) : (
                listeningEntries.map((entry) => (
                  <ListeningPortRow
                    key={entry.port}
                    entry={entry}
                    isStarting={pendingStartPorts.has(entry.port) || startingPorts.has(entry.port)}
                    onStart={(item) => {
                      void handleStartForward(item);
                    }}
                  />
                ))
              )}
            </div>
          </div>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  );
};
