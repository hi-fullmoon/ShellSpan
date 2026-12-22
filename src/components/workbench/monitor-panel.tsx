import React, { useEffect, useMemo } from 'react';
import {
  ActivityIcon,
  CircleAlertIcon,
  CpuIcon,
  HardDriveIcon,
  Layers3Icon,
  MemoryStickIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  ServerIcon,
} from 'lucide-react';
import { useI18n } from '@/hooks/useI18n';
import { useAppStore } from '@/stores/appStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { getSftpPaneSource, useSftpStore } from '@/stores/sftpStore';
import { MONITOR_POLL_INTERVAL_MS, useMonitorStore } from '@/stores/monitorStore';
import type { ClosedReasonKind, DisconnectEvent, HealthStatus } from '@/types';
import type { LocaleKey } from '@/locales';
import { cn, formatBytes } from '@/lib/utils';
import { formatClockTime, formatDiskHint, formatUptime } from '@/lib/host/monitor';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  PanelEmptyState,
  Spinner,
} from '@/components/ui/empty-state';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { TrendArea } from '@/components/ui/trend-area';
import { RemoteHealthSection } from './remote-health-section';
import {
  WorkbenchPage,
  WorkbenchPageContent,
  WorkbenchPageHeader,
  WorkbenchPageScrollArea,
} from './workbench-page';

const DISCONNECT_REASON_KEY: Record<ClosedReasonKind, LocaleKey> = {
  local_close: 'workbench.monitor.reason.localClose',
  controller_dropped: 'workbench.monitor.reason.controllerDropped',
  remote_exit: 'workbench.monitor.reason.remoteExit',
  transport_disconnect: 'workbench.monitor.reason.transportDisconnect',
  error: 'workbench.monitor.reason.error',
};

type Tone = HealthStatus | 'connecting' | 'muted';

interface SftpRemotePane {
  id: string;
  title: string;
  path: string;
  error?: string;
}

function toneDotClass(tone: Tone): string {
  switch (tone) {
    case 'ok':
      return 'bg-app-success';
    case 'warning':
      return 'bg-app-warning';
    case 'error':
      return 'bg-app-error';
    case 'connecting':
      return 'bg-app-primary';
    default:
      return 'bg-muted-foreground';
  }
}

function toneBarClass(tone: Tone): string {
  switch (tone) {
    case 'warning':
      return 'bg-app-warning';
    case 'error':
      return 'bg-app-error';
    case 'muted':
      return 'bg-muted-foreground';
    default:
      return 'bg-app-primary';
  }
}

function toneTextClass(tone: Tone): string {
  switch (tone) {
    case 'ok':
      return 'text-app-success';
    case 'warning':
      return 'text-app-warning';
    case 'error':
      return 'text-app-error';
    case 'connecting':
      return 'text-app-primary';
    default:
      return 'text-muted-foreground';
  }
}

function usageRatio(used: number, total: number): number {
  if (total <= 0) return 0;
  return (used / total) * 100;
}

function usageTone(percent: number): HealthStatus {
  if (!Number.isFinite(percent) || percent >= 95) return 'error';
  if (percent >= 80) return 'warning';
  return 'ok';
}

const HealthBadge: React.FC<{ status: HealthStatus }> = ({ status }) => {
  const { t } = useI18n();
  const label = {
    ok: t('workbench.monitor.status.ok'),
    warning: t('workbench.monitor.status.warning'),
    error: t('workbench.monitor.status.error'),
  }[status];

  return (
    <Badge
      variant={status === 'error' ? 'destructive' : 'secondary'}
      className={status === 'ok' ? BADGE_TONES.emerald : status === 'warning' ? BADGE_TONES.amber : undefined}
    >
      <span aria-hidden className={cn('size-1.5 rounded-full', toneDotClass(status))} />
      {label}
    </Badge>
  );
};

const UsageBar: React.FC<{ percent: number; tone?: Tone }> = ({ percent, tone = 'ok' }) => {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0));
  return (
    <div
      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
    >
      <div
        className={cn('h-full rounded-full transition-[width] duration-500', toneBarClass(tone))}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
};

const ProcessTrend: React.FC<{
  icon: React.ElementType;
  label: string;
  value: string;
  detail: string;
  data: number[];
  tone?: 'primary' | 'warning';
}> = ({ icon: Icon, label, value, detail, data, tone = 'primary' }) => (
  <div className="flex min-h-28 min-w-0 flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5">
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 items-center gap-1 text-xs font-medium text-muted-foreground">
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">{label}</span>
      </div>
      <span className="font-mono text-xl font-semibold tracking-tight text-foreground tabular-nums">
        {value}
      </span>
    </div>
    <span className="truncate text-xs text-muted-foreground">{detail}</span>
    <TrendArea
      data={data}
      height={38}
      className={cn('mt-auto', tone === 'warning' ? 'text-app-warning' : 'text-app-primary')}
      aria-label={label}
    />
  </div>
);

const RuntimeStat: React.FC<{ label: string; value: string; tooltip?: string }> = ({
  label,
  value,
  tooltip,
}) => (
  <div className="flex min-w-0 flex-col gap-1">
    <dt className="text-[11px] text-muted-foreground">{label}</dt>
    {tooltip ? (
      <Tooltip>
        <TooltipTrigger
          render={(
            <dd
              tabIndex={0}
              className="w-fit max-w-full truncate font-mono text-sm font-semibold text-foreground underline decoration-muted-foreground/40 decoration-dotted underline-offset-4 outline-none tabular-nums focus-visible:ring-1 focus-visible:ring-ring"
            />
          )}
        >
          {value}
        </TooltipTrigger>
        <TooltipContent>{tooltip}</TooltipContent>
      </Tooltip>
    ) : (
      <dd className="truncate font-mono text-sm font-semibold text-foreground tabular-nums">
        {value}
      </dd>
    )}
  </div>
);

const ResourceRow: React.FC<{
  icon: React.ElementType;
  label: string;
  value: string;
  percent: number;
  percentLabel?: string;
  tone?: Tone;
  hint?: string;
}> = ({ icon: Icon, label, value, percent, percentLabel, tone = 'ok', hint }) => (
  <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/30 p-3">
    <div className="flex min-w-0 items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-1 text-sm font-medium text-foreground">
        <Icon aria-hidden className="size-4 shrink-0" />
        <span className="shrink-0">{label}</span>
        {hint && (
          <Tooltip>
            <TooltipTrigger
              render={(
                <span
                  tabIndex={0}
                  className="min-w-0 truncate text-xs font-normal text-muted-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
              )}
            >
              · {hint}
            </TooltipTrigger>
            <TooltipContent>{hint}</TooltipContent>
          </Tooltip>
        )}
      </div>
      <span className={cn('shrink-0 font-mono text-sm font-semibold tabular-nums', toneTextClass(tone))}>
        {percentLabel ?? `${Math.round(percent)}%`}
      </span>
    </div>
    <UsageBar percent={percent} tone={tone} />
    <div className="flex min-w-0 items-center text-xs">
      <span className="min-w-0 truncate font-mono text-foreground tabular-nums">
        {value}
      </span>
    </div>
  </div>
);

const StatusCount: React.FC<{ tone: Tone; count: number; label: string }> = ({
  tone,
  count,
  label,
}) => (
  <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-2">
    <span aria-hidden className={cn('size-2 shrink-0 rounded-full', toneDotClass(tone))} />
    <div className="min-w-0">
      <div className="font-mono text-sm font-semibold text-foreground tabular-nums">{count}</div>
      <div className="truncate text-[11px] text-muted-foreground">{label}</div>
    </div>
  </div>
);

const DisconnectRow: React.FC<{ event: DisconnectEvent }> = ({ event }) => {
  const { t } = useI18n();
  const label = event.host || event.title || t('workbench.monitor.unknownHost');
  return (
    <div className="flex items-center gap-3 py-2.5">
      <span
        aria-hidden
        className={cn(
          'size-2 shrink-0 rounded-full',
          event.retryable ? 'bg-app-warning' : 'bg-app-error',
        )}
      />
      <div className="min-w-0 flex-1">
        <div className="truncate font-mono text-xs leading-4 text-foreground">{label}</div>
        <div className="truncate text-[11px] leading-4 text-muted-foreground">
          {t(DISCONNECT_REASON_KEY[event.reasonKind])}
        </div>
      </div>
      <div className="shrink-0 text-right">
        <div className={cn('text-[11px] leading-4', toneTextClass(event.retryable ? 'warning' : 'error'))}>
          {event.retryable
            ? t('workbench.monitor.retryable')
            : t('workbench.monitor.notRetryable')}
        </div>
        <div className="font-mono text-[11px] leading-4 text-muted-foreground tabular-nums">
          {formatClockTime(event.at)}
        </div>
      </div>
    </div>
  );
};

const DisconnectList: React.FC<{ events: DisconnectEvent[] }> = ({ events }) => {
  const rows = events.map((event, index) => (
    <React.Fragment key={`${event.sessionId}-${event.at}`}>
      {index > 0 && <Separator />}
      <DisconnectRow event={event} />
    </React.Fragment>
  ));

  return events.length > 3 ? (
    <ScrollArea className="h-40">
      <div className="px-3">{rows}</div>
    </ScrollArea>
  ) : (
    <div className="px-3">{rows}</div>
  );
};

const SftpPaneList: React.FC<{ panes: SftpRemotePane[] }> = ({ panes }) => {
  const { t } = useI18n();
  const rows = panes.map((pane, index) => {
    const hasError = Boolean(pane.error);
    return (
      <React.Fragment key={pane.id}>
        {index > 0 && <Separator />}
        <div className="flex items-center gap-3 py-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
            <ServerIcon aria-hidden className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate font-mono text-xs leading-4 text-foreground">{pane.title}</div>
            <div className="truncate font-mono text-[11px] leading-4 text-muted-foreground">{pane.path}</div>
          </div>
          <Badge
            variant={hasError ? 'destructive' : 'secondary'}
            className={!hasError ? BADGE_TONES.emerald : undefined}
          >
            {hasError ? t('workbench.monitor.sftpError') : t('workbench.monitor.sftpOk')}
          </Badge>
        </div>
      </React.Fragment>
    );
  });

  return panes.length > 3 ? (
    <ScrollArea className="h-40">
      <div className="px-3">{rows}</div>
    </ScrollArea>
  ) : (
    <div className="px-3">{rows}</div>
  );
};

const METRIC_SKELETON_CLASS = 'bg-foreground/[0.08]';

const TREND_SKELETON_PATHS = {
  memory: {
    area: 'M 0 32 L 0 22 C 36 21, 58 17, 94 18 C 132 19, 156 12, 196 14 C 236 16, 266 10, 300 11 L 300 32 Z',
    line: 'M 0 22 C 36 21, 58 17, 94 18 C 132 19, 156 12, 196 14 C 236 16, 266 10, 300 11',
  },
  cpu: {
    area: 'M 0 32 L 0 24 C 32 23, 56 15, 92 17 C 128 19, 158 22, 198 15 C 234 9, 268 18, 300 14 L 300 32 Z',
    line: 'M 0 24 C 32 23, 56 15, 92 17 C 128 19, 158 22, 198 15 C 234 9, 268 18, 300 14',
  },
} as const;

const ProcessTrendSkeleton: React.FC<{
  icon: React.ElementType;
  label: string;
  detail: string;
  variant: keyof typeof TREND_SKELETON_PATHS;
}> = ({ icon: Icon, label, detail, variant }) => {
  const paths = TREND_SKELETON_PATHS[variant];
  return (
    <div className="flex min-h-28 min-w-0 flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-1 text-xs font-medium text-muted-foreground">
          <Icon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{label}</span>
        </div>
        <div className="flex h-7 shrink-0 items-center">
          <Skeleton aria-hidden="true" className={cn('h-5 w-16', METRIC_SKELETON_CLASS)} />
        </div>
      </div>
      <span className="truncate text-xs text-muted-foreground">{detail}</span>
      <div
        aria-hidden="true"
        className="mt-auto h-8 w-full overflow-hidden rounded-sm text-foreground/15 animate-pulse motion-reduce:animate-none"
      >
        <svg viewBox="0 0 300 32" preserveAspectRatio="none" className="block size-full">
          <path d={paths.area} fill="currentColor" opacity={0.45} />
          <path
            d={paths.line}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>
    </div>
  );
};

const RuntimeStatSkeleton: React.FC<{ label: string; valueWidthClass: string }> = ({
  label,
  valueWidthClass,
}) => (
  <div className="flex min-w-0 flex-col gap-1">
    <dt className="text-[11px] text-muted-foreground">{label}</dt>
    <dd className="flex h-5 items-center">
      <Skeleton aria-hidden="true" className={cn('h-3.5', valueWidthClass, METRIC_SKELETON_CLASS)} />
    </dd>
  </div>
);

const ResourceRowSkeleton: React.FC<{
  icon: React.ElementType;
  label: string;
  detailWidthClass: string;
}> = ({ icon: Icon, label, detailWidthClass }) => (
  <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/30 p-3">
    <div className="flex min-w-0 items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-1 text-sm font-medium text-foreground">
        <Icon aria-hidden className="size-4 shrink-0" />
        <span className="shrink-0">{label}</span>
      </div>
      <div className="flex h-5 shrink-0 items-center">
        <Skeleton aria-hidden="true" className={cn('h-3.5 w-9', METRIC_SKELETON_CLASS)} />
      </div>
    </div>
    <Skeleton aria-hidden="true" className={cn('h-1.5 w-full rounded-full', METRIC_SKELETON_CLASS)} />
    <div className="flex h-4 min-w-0 items-center">
      <Skeleton aria-hidden="true" className={cn('h-3', detailWidthClass, METRIC_SKELETON_CLASS)} />
    </div>
  </div>
);

const LocalMonitorSkeleton: React.FC = () => {
  const { t } = useI18n();

  return (
    <div
      data-slot="monitor-local-skeleton"
      role="status"
      aria-busy="true"
      aria-label={t('workbench.monitor.noDataDescription')}
      className="grid items-stretch gap-3 @min-[72rem]:grid-cols-12"
    >
      <Card
        aria-labelledby="monitor-process-heading"
        size="sm"
        radius="compact"
        className="h-full @min-[72rem]:col-span-7"
      >
        <CardHeader>
          <CardTitle id="monitor-process-heading">
            {t('workbench.monitor.appProcess')}
          </CardTitle>
          <CardDescription>
            {t('workbench.monitor.appProcessDescription')}
          </CardDescription>
          <CardAction className="flex items-center gap-1.5">
            <Skeleton aria-hidden="true" className={cn('h-5 w-14', METRIC_SKELETON_CLASS)} />
            <Skeleton aria-hidden="true" className={cn('h-5 w-16', METRIC_SKELETON_CLASS)} />
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-2.5">
          <div className="grid gap-3 @min-[38rem]:grid-cols-2">
            <ProcessTrendSkeleton
              icon={MemoryStickIcon}
              label={t('workbench.monitor.rss')}
              detail={t('workbench.monitor.memoryTrend')}
              variant="memory"
            />
            <ProcessTrendSkeleton
              icon={CpuIcon}
              label={t('workbench.monitor.cpu')}
              detail={t('workbench.monitor.cpuTrend')}
              variant="cpu"
            />
          </div>
          <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted/35 px-3 py-2.5 @min-[38rem]:grid-cols-3">
            <RuntimeStatSkeleton
              label={t('workbench.monitor.memoryShare')}
              valueWidthClass="w-11"
            />
            <RuntimeStatSkeleton
              label={t('workbench.monitor.threads')}
              valueWidthClass="w-8"
            />
            <RuntimeStatSkeleton
              label={t('workbench.monitor.uptime')}
              valueWidthClass="w-16"
            />
          </dl>
        </CardContent>
      </Card>

      <Card
        aria-labelledby="monitor-system-heading"
        size="sm"
        radius="compact"
        className="h-full @min-[72rem]:col-span-5"
      >
        <CardHeader>
          <CardTitle id="monitor-system-heading">
            {t('workbench.monitor.system')}
          </CardTitle>
          <CardDescription>{t('workbench.monitor.systemDescription')}</CardDescription>
          <CardAction>
            <Skeleton aria-hidden="true" className={cn('h-5 w-24', METRIC_SKELETON_CLASS)} />
          </CardAction>
        </CardHeader>
        <CardContent>
          <div className="grid gap-3 @min-[42rem]:grid-cols-2">
            <ResourceRowSkeleton
              icon={MemoryStickIcon}
              label={t('workbench.monitor.memory')}
              detailWidthClass="w-28"
            />
            <ResourceRowSkeleton
              icon={CpuIcon}
              label={t('workbench.monitor.cpu')}
              detailWidthClass="w-20"
            />
            <ResourceRowSkeleton
              icon={Layers3Icon}
              label={t('workbench.monitor.swap')}
              detailWidthClass="w-24"
            />
            <ResourceRowSkeleton
              icon={HardDriveIcon}
              label={t('workbench.monitor.disk')}
              detailWidthClass="w-28"
            />
          </div>
        </CardContent>
      </Card>
    </div>
  );
};

export const MonitorPanel: React.FC = () => {
  const { t } = useI18n();
  const {
    snapshot,
    history,
    status,
    loading,
    error,
    lastUpdatedAt,
    paused,
    setPaused,
    refresh,
    disconnectEvents,
  } = useMonitorStore();
  const activeSection = useAppStore((state) => state.activeSection);
  const sessions = useTerminalStore((state) => state.sessions);
  const sftpConnections = useSftpStore((state) => state.connections);

  useEffect(() => {
    if (activeSection !== 'workbench' || paused) return;
    void refresh();
    const timer = setInterval(() => void refresh(), MONITOR_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [activeSection, paused, refresh]);

  const rssHistory = useMemo(() => history.map((sample) => sample.rssBytes), [history]);
  const cpuHistory = useMemo(() => history.map((sample) => sample.cpuPercent), [history]);

  const sessionCounts = useMemo(() => {
    const counts = { connected: 0, connecting: 0, disconnected: 0, error: 0 };
    for (const session of sessions) {
      if (session.status === 'connected') counts.connected += 1;
      else if (session.status === 'connecting') counts.connecting += 1;
      else if (session.status === 'error') counts.error += 1;
      else counts.disconnected += 1;
    }
    return counts;
  }, [sessions]);

  const sftpRemotePanes = useMemo(
    () =>
      sftpConnections.flatMap((connection) => {
        const panes: SftpRemotePane[] = [];
        if (getSftpPaneSource(connection, 'local') === 'remote') {
          panes.push({
            id: `${connection.id}-left`,
            title: connection.leftTitle ?? connection.title,
            path: connection.localPath,
            error: connection.localError,
          });
        }
        if (getSftpPaneSource(connection, 'remote') === 'remote') {
          panes.push({
            id: `${connection.id}-right`,
            title: connection.title,
            path: connection.remotePath,
            error: connection.remoteError,
          });
        }
        return panes;
      }),
    [sftpConnections],
  );

  const sftpErrorCount = useMemo(
    () => sftpRemotePanes.filter((pane) => pane.error).length,
    [sftpRemotePanes],
  );
  const sftpActiveCount = sftpRemotePanes.length - sftpErrorCount;
  const recentDisconnects = useMemo(() => [...disconnectEvents].reverse(), [disconnectEvents]);
  const connectionIssueCount = sessionCounts.disconnected + sessionCounts.error + sftpErrorCount;
  const appMemoryShare = snapshot && snapshot.system.totalMemoryBytes > 0
    ? `${usageRatio(snapshot.app.rssBytes, snapshot.system.totalMemoryBytes).toFixed(1)}%`
    : '—';
  const systemCpuPercent = snapshot && Number.isFinite(snapshot.system.cpuPercent)
    ? Math.min(100, Math.max(0, snapshot.system.cpuPercent))
    : 0;
  const showInitialLoading = !snapshot
    && (loading || (!paused && !error && activeSection === 'workbench'));
  const headerDescription = lastUpdatedAt !== undefined ? (
    <>
      {t('workbench.monitor.updatedAt')}{' '}
      <span className="font-mono tabular-nums">{formatClockTime(lastUpdatedAt)}</span>
    </>
  ) : t('workbench.monitor.noDataDescription');

  return (
    <TooltipProvider>
      <WorkbenchPage>
        <WorkbenchPageHeader
          icon={ActivityIcon}
          title={t('workbench.monitor.title')}
          description={headerDescription}
          titleMeta={paused ? (
            <Badge variant="secondary">{t('workbench.monitor.paused')}</Badge>
          ) : undefined}
          actions={(
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPaused(!paused)}
              >
                {paused
                  ? <PlayIcon data-icon="inline-start" />
                  : <PauseIcon data-icon="inline-start" />}
                {t(paused ? 'workbench.monitor.resume' : 'workbench.monitor.pause')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void refresh()}
                disabled={paused}
              >
                {loading
                  ? <Spinner data-icon="inline-start" />
                  : <RefreshCwIcon data-icon="inline-start" />}
                {t('common.refresh')}
              </Button>
            </>
          )}
        />

        <WorkbenchPageScrollArea>
          <WorkbenchPageContent>
            <section aria-labelledby="local-monitor-heading" className="flex flex-col gap-3">
              <h2 id="local-monitor-heading" className="sr-only">
                {t('workbench.monitor.localTitle')}
              </h2>

              {error && !snapshot && !loading && (
                <Alert variant="destructive">
                  <CircleAlertIcon />
                  <AlertTitle>{t('workbench.monitor.loadFailed')}</AlertTitle>
                  <AlertDescription>
                    <p>{t('common.loadFailedDescription')}</p>
                    <details className="mt-1">
                      <summary className="cursor-default text-xs">
                        {t('common.errorDetails')}
                      </summary>
                      <code className="mt-1 block break-all text-xs">{error}</code>
                    </details>
                  </AlertDescription>
                </Alert>
              )}

              {showInitialLoading && <LocalMonitorSkeleton />}

              {!snapshot && !showInitialLoading && !error && (
                <PanelEmptyState
                  className="min-h-32"
                  icon={<ActivityIcon className="size-5" />}
                  title={t('workbench.monitor.noData')}
                  description={t('workbench.monitor.noDataDescription')}
                />
              )}

              {snapshot && (
                <div className="grid items-stretch gap-3 @min-[72rem]:grid-cols-12">
                  <Card
                    aria-labelledby="monitor-process-heading"
                    size="sm"
                    radius="compact"
                    className="h-full @min-[72rem]:col-span-7"
                  >
                    <CardHeader>
                      <CardTitle id="monitor-process-heading">
                        {t('workbench.monitor.appProcess')}
                      </CardTitle>
                      <CardDescription>
                        {t('workbench.monitor.appProcessDescription')}
                      </CardDescription>
                      <CardAction className="flex items-center gap-1.5">
                        <HealthBadge status={status} />
                        <Badge variant="secondary" className={BADGE_TONES.neutral}>PID {snapshot.app.pid}</Badge>
                      </CardAction>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-2.5">
                      <div className="grid gap-3 @min-[38rem]:grid-cols-2">
                        <ProcessTrend
                          icon={MemoryStickIcon}
                          label={t('workbench.monitor.rss')}
                          value={formatBytes(snapshot.app.rssBytes)}
                          detail={t('workbench.monitor.memoryTrend')}
                          data={rssHistory}
                        />
                        <ProcessTrend
                          icon={CpuIcon}
                          label={t('workbench.monitor.cpu')}
                          value={`${snapshot.app.cpuPercent.toFixed(1)}%`}
                          detail={t('workbench.monitor.cpuTrend')}
                          data={cpuHistory}
                          tone="warning"
                        />
                      </div>
                      <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted/35 px-3 py-2.5 @min-[38rem]:grid-cols-3">
                        <RuntimeStat
                          label={t('workbench.monitor.memoryShare')}
                          value={appMemoryShare}
                          tooltip={t('workbench.monitor.vszTooltip', {
                            value: formatBytes(snapshot.app.vszBytes),
                          })}
                        />
                        <RuntimeStat
                          label={t('workbench.monitor.threads')}
                          value={snapshot.app.threads != null
                            ? String(snapshot.app.threads)
                            : '—'}
                        />
                        <RuntimeStat
                          label={t('workbench.monitor.uptime')}
                          value={formatUptime(snapshot.app.uptimeSecs)}
                        />
                      </dl>
                    </CardContent>
                  </Card>

                  <Card
                    aria-labelledby="monitor-system-heading"
                    size="sm"
                    radius="compact"
                    className="h-full @min-[72rem]:col-span-5"
                  >
                    <CardHeader>
                      <CardTitle id="monitor-system-heading">
                        {t('workbench.monitor.system')}
                      </CardTitle>
                      <CardDescription>{t('workbench.monitor.systemDescription')}</CardDescription>
                      <CardAction>
                        <Badge variant="secondary" className={BADGE_TONES.neutral}>
                          {snapshot.appInfo.platform} / {snapshot.appInfo.arch}
                        </Badge>
                      </CardAction>
                    </CardHeader>
                    <CardContent>
                      <div className="grid gap-3 @min-[42rem]:grid-cols-2">
                        <ResourceRow
                          icon={MemoryStickIcon}
                          label={t('workbench.monitor.memory')}
                          value={`${formatBytes(snapshot.system.usedMemoryBytes)} / ${formatBytes(snapshot.system.totalMemoryBytes)}`}
                          percent={snapshot.system.memoryUsagePercent}
                          tone={usageTone(snapshot.system.memoryUsagePercent)}
                        />
                        <ResourceRow
                          icon={CpuIcon}
                          label={t('workbench.monitor.cpu')}
                          value={t('workbench.monitor.cpuIdle', {
                            percent: (100 - systemCpuPercent).toFixed(1),
                          })}
                          percent={systemCpuPercent}
                          percentLabel={`${systemCpuPercent.toFixed(1)}%`}
                          tone={usageTone(systemCpuPercent)}
                        />
                        <ResourceRow
                          icon={Layers3Icon}
                          label={t('workbench.monitor.swap')}
                          value={`${formatBytes(snapshot.system.usedSwapBytes)} / ${formatBytes(snapshot.system.totalSwapBytes)}`}
                          percent={usageRatio(
                            snapshot.system.usedSwapBytes,
                            snapshot.system.totalSwapBytes,
                          )}
                          tone={usageTone(usageRatio(
                            snapshot.system.usedSwapBytes,
                            snapshot.system.totalSwapBytes,
                          ))}
                        />
                        <ResourceRow
                          icon={HardDriveIcon}
                          label={t('workbench.monitor.disk')}
                          value={`${formatBytes(snapshot.disk.usedBytes)} / ${formatBytes(snapshot.disk.totalBytes)}`}
                          percent={snapshot.disk.usagePercent}
                          tone={usageTone(snapshot.disk.usagePercent)}
                          hint={formatDiskHint(snapshot.disk, snapshot.appInfo.platform)}
                        />
                      </div>
                    </CardContent>
                  </Card>
                </div>
              )}
            </section>

            <section aria-labelledby="monitor-connections-heading">
              <Card size="sm" radius="compact">
                <CardHeader>
                  <CardTitle id="monitor-connections-heading">
                    {t('workbench.monitor.connectionHealth')}
                  </CardTitle>
                  <CardDescription>
                    {t('workbench.monitor.connectionBreakdown', {
                      terminal: sessionCounts.connected,
                      sftp: sftpActiveCount,
                      issues: connectionIssueCount,
                    })}
                  </CardDescription>
                  {connectionIssueCount > 0 && (
                    <CardAction>
                      <Badge variant="destructive">
                        {connectionIssueCount} {t('workbench.monitor.error')}
                      </Badge>
                    </CardAction>
                  )}
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <div className="flex flex-col gap-2">
                    <div className="text-xs font-medium text-muted-foreground">
                      {t('workbench.monitor.terminalSessions')}
                    </div>
                    <div className="grid grid-cols-2 gap-2 @min-[42rem]:grid-cols-4">
                      <StatusCount
                        tone="ok"
                        count={sessionCounts.connected}
                        label={t('workbench.monitor.connected')}
                      />
                      <StatusCount
                        tone="connecting"
                        count={sessionCounts.connecting}
                        label={t('workbench.monitor.connecting')}
                      />
                      <StatusCount
                        tone="warning"
                        count={sessionCounts.disconnected}
                        label={t('workbench.monitor.disconnected')}
                      />
                      <StatusCount
                        tone="error"
                        count={sessionCounts.error}
                        label={t('workbench.monitor.error')}
                      />
                    </div>
                  </div>

                  {(sftpRemotePanes.length > 0 || recentDisconnects.length > 0) && (
                    <div
                      className={cn(
                        'grid gap-3',
                        sftpRemotePanes.length > 0
                          && recentDisconnects.length > 0
                          && '@min-[52rem]:grid-cols-2',
                      )}
                    >
                      {sftpRemotePanes.length > 0 && (
                        <section
                          aria-labelledby="sftp-health-heading"
                          className="min-w-0 rounded-lg border border-border/70"
                        >
                          <div className="flex min-h-11 items-center justify-between gap-3 border-b border-border/60 px-3">
                            <h3 id="sftp-health-heading" className="min-w-0 truncate text-sm font-medium">
                              {t('workbench.monitor.sftpConnections')}
                            </h3>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <Badge variant="secondary" className={BADGE_TONES.neutral}>
                                {sftpActiveCount} {t('workbench.monitor.active')}
                              </Badge>
                              {sftpErrorCount > 0 && (
                                <Badge variant="destructive">
                                  {sftpErrorCount} {t('workbench.monitor.error')}
                                </Badge>
                              )}
                            </div>
                          </div>
                          <SftpPaneList panes={sftpRemotePanes} />
                        </section>
                      )}

                      {recentDisconnects.length > 0 && (
                        <section
                          aria-labelledby="recent-disconnects-heading"
                          className="min-w-0 rounded-lg border border-border/70"
                        >
                          <div className="flex min-h-11 items-center justify-between gap-3 border-b border-border/60 px-3">
                            <h3 id="recent-disconnects-heading" className="min-w-0 truncate text-sm font-medium">
                              {t('workbench.monitor.recentDisconnects')}
                            </h3>
                            <Badge variant="secondary">{recentDisconnects.length}</Badge>
                          </div>
                          <DisconnectList events={recentDisconnects} />
                        </section>
                      )}
                    </div>
                  )}
                </CardContent>
              </Card>
            </section>

            <RemoteHealthSection />
          </WorkbenchPageContent>
        </WorkbenchPageScrollArea>
      </WorkbenchPage>
    </TooltipProvider>
  );
};
