import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useAppStore } from '@/stores/appStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { getSftpPaneSource, useSftpStore } from '@/stores/sftpStore';
import { useToastStore } from '@/stores/toastStore';
import { useTransferStore } from '@/stores/transferStore';
import { MONITOR_POLL_INTERVAL_MS, useMonitorStore } from '@/stores/monitorStore';
import type {
  AppProcessDetail,
  AppProcessInfo,
  AppProcessRole,
  ClosedReasonKind,
  DisconnectEvent,
  HealthStatus,
} from '@/types';
import type { LocaleKey } from '@/locales';
import { cn, formatBytes } from '@/lib/utils';
import { buildDiagnosticBundle } from '@/lib/diagnostic-bundle';
import { formatClockTime, formatDiskHint, formatUptime } from '@/lib/host/monitor';
import {
  collectFrontendMemoryInventory,
  type FrontendMemoryInventory,
} from '@/lib/host/memory-inventory';
import { memoryFlightRecorder } from '@/lib/host/memory-flight-recorder';
import { invokeExportLogFile, isTauriRuntime } from '@/lib/ipc/tauri';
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
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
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

const PROCESS_ROLE_LABEL_KEY: Record<AppProcessRole, LocaleKey> = {
  main: 'workbench.monitor.processRole.main',
  web_content: 'workbench.monitor.processRole.webContent',
  gpu: 'workbench.monitor.processRole.gpu',
  networking: 'workbench.monitor.processRole.networking',
  other: 'workbench.monitor.processRole.other',
};

const PROCESS_ROLE_SHORT_LABEL_KEY: Record<AppProcessRole, LocaleKey> = {
  main: 'workbench.monitor.processRoleShort.main',
  web_content: 'workbench.monitor.processRoleShort.webContent',
  gpu: 'workbench.monitor.processRoleShort.gpu',
  networking: 'workbench.monitor.processRoleShort.networking',
  other: 'workbench.monitor.processRoleShort.other',
};

const PROCESS_ROLE_BAR_CLASS: Record<AppProcessRole, string> = {
  main: 'bg-foreground/80',
  web_content: 'bg-[var(--app-syntax-title)]',
  gpu: 'bg-app-warning',
  networking: 'bg-app-success',
  other: 'bg-muted-foreground/60',
};

const PROCESS_ROLE_ORDER: AppProcessRole[] = [
  'main',
  'web_content',
  'gpu',
  'networking',
  'other',
];

const ProcessTrend: React.FC<{
  icon: React.ElementType;
  label: string;
  value: string;
  detail: string;
  action?: React.ReactNode;
  data: number[];
  autoScale?: boolean;
  tone?: 'primary' | 'warning';
}> = ({ icon: Icon, label, value, detail, action, data, autoScale, tone = 'primary' }) => (
  <div className="flex min-h-28 min-w-0 flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5">
    <div className="flex items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-1 text-xs font-medium text-muted-foreground">
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">{label}</span>
        {action}
      </div>
      <span className="shrink-0 font-mono text-xl font-semibold tracking-tight text-foreground tabular-nums">
        {value}
      </span>
    </div>
    <span className="truncate text-xs text-muted-foreground tabular-nums">{detail}</span>
    <TrendArea
      data={data}
      height={38}
      autoScale={autoScale}
      className={cn('mt-auto', tone === 'warning' ? 'text-app-warning' : 'text-app-primary')}
      aria-label={label}
    />
  </div>
);

function resolveProcessPrimaryBytes(proc: AppProcessDetail, useFootprint: boolean): number {
  return useFootprint ? (proc.footprintBytes ?? proc.rssBytes) : proc.rssBytes;
}

const MemoryDetailDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  app: AppProcessInfo;
  totalSystemMemoryBytes: number;
  appVersion: string;
}> = ({ open, onOpenChange, app, totalSystemMemoryBytes, appVersion }) => {
  const { t } = useI18n();
  const addToast = useToastStore((state) => state.addToast);
  const [exporting, setExporting] = useState(false);

  const useFootprint = app.memoryMetric === 'footprint' && typeof app.footprintBytes === 'number';
  const mainPrimaryBytes = useFootprint
    ? (app.mainFootprintBytes ?? app.mainRssBytes ?? app.rssBytes)
    : (app.mainRssBytes ?? app.rssBytes);
  const webviewPrimaryBytes = useFootprint
    ? (app.webviewFootprintBytes ?? app.webviewRssBytes ?? 0)
    : (app.webviewRssBytes ?? 0);
  const totalPrimaryBytes = useFootprint
    ? Math.max(app.footprintBytes ?? 0, mainPrimaryBytes + webviewPrimaryBytes)
    : Math.max(app.rssBytes, mainPrimaryBytes + webviewPrimaryBytes);
  const systemShare = totalSystemMemoryBytes > 0
    ? `${usageRatio(totalPrimaryBytes, totalSystemMemoryBytes).toFixed(1)}%`
    : '—';

  const processes: AppProcessDetail[] = useMemo(() => {
    if (app.processes && app.processes.length > 0) {
      return app.processes;
    }
    return [{
      pid: app.pid,
      role: 'main',
      rssBytes: app.mainRssBytes ?? app.rssBytes,
      ...(useFootprint ? { footprintBytes: mainPrimaryBytes } : {}),
      vszBytes: app.vszBytes,
      cpuPercent: app.cpuPercent,
      threads: app.threads,
    }];
  }, [app, mainPrimaryBytes, useFootprint]);

  const segments = useMemo(() => {
    const totals = new Map<AppProcessRole, number>();
    for (const item of processes) {
      const value = resolveProcessPrimaryBytes(item, useFootprint);
      totals.set(item.role, (totals.get(item.role) ?? 0) + value);
    }
    return PROCESS_ROLE_ORDER
      .map((role) => ({
        role,
        bytes: totals.get(role) ?? 0,
        percent: usageRatio(totals.get(role) ?? 0, totalPrimaryBytes),
      }))
      .filter((segment) => segment.bytes > 0);
  }, [processes, totalPrimaryBytes, useFootprint]);

  const inventory: FrontendMemoryInventory | null = useMemo(
    () => (open ? collectFrontendMemoryInventory() : null),
    // Refresh inventory whenever the dialog opens or a fresh health sample arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open, app],
  );
  const spikeCount = open ? memoryFlightRecorder.getSnapshots().length : 0;

  const handleExportDiagnostics = useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const generatedAt = new Date();
      const transferOperations = useTransferStore.getState().operations;
      const providers = useAiSettingsStore.getState().providers;
      const bundle = buildDiagnosticBundle({
        version: appVersion || (isTauriRuntime() ? 'unknown' : 'development'),
        platform: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
        locale: useAppStore.getState().locale,
        featureState: {
          terminalSessions: useTerminalStore.getState().sessions.length,
          sftpTabs: useSftpStore.getState().connections.length,
          activeTransfers: transferOperations.filter((operation) => (
            operation.status === 'pending'
            || operation.status === 'running'
            || operation.status === 'cancelling'
          )).length,
          aiConfigured: providers.some((provider) => (
            provider.baseUrl.trim().length > 0 && provider.model.trim().length > 0
          )),
        },
        memoryDiagnostics: memoryFlightRecorder.buildReport(generatedAt.getTime()),
      }, generatedAt.toISOString());
      const stamp = generatedAt.toISOString().replace(/[:.]/g, '-');
      const savedPath = await invokeExportLogFile(
        `shellspan-memory-diagnostic-${stamp}.json`,
        bundle,
      );
      if (savedPath) {
        addToast(t('workbench.monitor.memoryDetailsExported'), 'success', undefined, undefined, savedPath);
      }
    } catch {
      addToast(t('workbench.monitor.memoryDetailsExportFailed'), 'error');
    } finally {
      setExporting(false);
    }
  }, [addToast, appVersion, exporting, t]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>{t('workbench.monitor.memoryDetailsTitle')}</DialogTitle>
          <DialogDescription>
            {t('workbench.monitor.memoryDetailsDescription')}
          </DialogDescription>
        </DialogHeader>

        <div className="ai-selectable-content flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex shrink-0 flex-col gap-2.5 rounded-lg bg-muted/40 p-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <div className="flex items-baseline gap-2">
                <span className="text-xs text-muted-foreground">
                  {t(useFootprint
                    ? 'workbench.monitor.memoryDetailsTotalFootprint'
                    : 'workbench.monitor.memoryDetailsTotal')}
                </span>
                <span className="font-mono text-lg font-semibold text-foreground tabular-nums">
                  {formatBytes(totalPrimaryBytes)}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
                <span>
                  {t('workbench.monitor.memoryDetailsShare')}{' '}
                  <span className="font-mono font-medium text-foreground">{systemShare}</span>
                </span>
                <span className="font-mono">
                  {t('workbench.monitor.rssBreakdown', {
                    main: formatBytes(mainPrimaryBytes),
                    webview: formatBytes(webviewPrimaryBytes),
                  })}
                </span>
              </div>
            </div>

            {segments.length > 0 && (
              <>
                <div
                  className="flex h-2 w-full overflow-hidden rounded-full bg-muted"
                  role="img"
                  aria-label={t('workbench.monitor.memoryDetailsTitle')}
                >
                  {segments.map((segment) => (
                    <div
                      key={segment.role}
                      className={cn('h-full transition-[width] duration-300', PROCESS_ROLE_BAR_CLASS[segment.role])}
                      style={{ width: `${Math.max(segment.percent, 0.5)}%` }}
                    />
                  ))}
                </div>
                <div
                  data-slot="memory-segment-legend"
                  className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-muted-foreground sm:flex sm:flex-nowrap sm:items-center sm:gap-x-4"
                >
                  {segments.map((segment) => (
                    <span
                      key={segment.role}
                      className="inline-flex min-w-0 items-center gap-1 whitespace-nowrap tabular-nums"
                    >
                      <span
                        aria-hidden
                        className={cn('size-2 shrink-0 rounded-full', PROCESS_ROLE_BAR_CLASS[segment.role])}
                      />
                      <span className="truncate">{t(PROCESS_ROLE_SHORT_LABEL_KEY[segment.role])}</span>
                      <span className="shrink-0 font-mono text-foreground">{formatBytes(segment.bytes)}</span>
                    </span>
                  ))}
                </div>
              </>
            )}
          </div>

          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-3 group-data-[has-overflow-y]/scroll-area:pr-3">
              <div className="rounded-lg border border-border/70">
                {processes.length === 0 ? (
                  <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                    {t('workbench.monitor.memoryDetailsEmpty')}
                  </div>
                ) : (
                  <table className="w-full table-fixed border-collapse text-left text-xs">
                    <colgroup>
                      <col />
                      <col className="w-[4.25rem]" />
                      <col className="w-[5.5rem]" />
                      {useFootprint && <col className="w-[5.25rem]" />}
                      <col className="w-16" />
                      <col className="w-[4.25rem]" />
                      <col className="w-[4.25rem]" />
                    </colgroup>
                    <thead>
                      <tr className="border-b border-border/60 text-[11px] text-muted-foreground">
                        <th className="px-3 py-2 font-medium whitespace-nowrap">
                          {t('workbench.monitor.processColumn.role')}
                        </th>
                        <th className="px-2 py-2 text-right font-medium whitespace-nowrap">
                          {t('workbench.monitor.processColumn.pid')}
                        </th>
                        <th className="px-2 py-2 text-right font-medium whitespace-nowrap">
                          {t(useFootprint
                            ? 'workbench.monitor.processColumn.footprint'
                            : 'workbench.monitor.processColumn.rss')}
                        </th>
                        {useFootprint && (
                          <th className="px-2 py-2 text-right font-medium whitespace-nowrap">
                            {t('workbench.monitor.processColumn.rss')}
                          </th>
                        )}
                        <th className="px-2 py-2 text-right font-medium whitespace-nowrap">
                          {t('workbench.monitor.processColumn.share')}
                        </th>
                        <th className="px-2 py-2 text-right font-medium whitespace-nowrap">
                          {t('workbench.monitor.processColumn.cpu')}
                        </th>
                        <th className="px-3 py-2 text-right font-medium whitespace-nowrap">
                          {t('workbench.monitor.processColumn.threads')}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {processes.map((proc) => {
                        const primaryBytes = resolveProcessPrimaryBytes(proc, useFootprint);
                        return (
                          <tr
                            key={`${proc.role}-${proc.pid}`}
                            className="border-b border-border/50 last:border-b-0"
                          >
                            <td className="px-3 py-2">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span
                                  aria-hidden
                                  className={cn(
                                    'size-2 shrink-0 rounded-full',
                                    PROCESS_ROLE_BAR_CLASS[proc.role],
                                  )}
                                />
                                <span className="truncate font-medium text-foreground">
                                  {t(PROCESS_ROLE_LABEL_KEY[proc.role])}
                                </span>
                              </div>
                              {proc.name && (
                                <div className="mt-0.5 truncate pl-3.5 font-mono text-[11px] text-muted-foreground">
                                  {proc.name}
                                </div>
                              )}
                            </td>
                            <td className="px-2 py-2 text-right font-mono text-muted-foreground whitespace-nowrap tabular-nums">
                              {proc.pid}
                            </td>
                            <td className="px-2 py-2 text-right font-mono font-medium text-foreground whitespace-nowrap tabular-nums">
                              {formatBytes(primaryBytes)}
                            </td>
                            {useFootprint && (
                              <td className="px-2 py-2 text-right font-mono text-muted-foreground whitespace-nowrap tabular-nums">
                                {formatBytes(proc.rssBytes)}
                              </td>
                            )}
                            <td className="px-2 py-2 text-right font-mono text-muted-foreground whitespace-nowrap tabular-nums">
                              {usageRatio(primaryBytes, totalPrimaryBytes).toFixed(1)}%
                            </td>
                            <td className="px-2 py-2 text-right font-mono text-muted-foreground whitespace-nowrap tabular-nums">
                              {proc.cpuPercent.toFixed(1)}%
                            </td>
                            <td className="px-3 py-2 text-right font-mono text-muted-foreground whitespace-nowrap tabular-nums">
                              {proc.threads != null ? proc.threads : '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>

              {inventory && (
                <div
                  data-slot="memory-module-inventory"
                  className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/25 p-3"
                >
                  <div
                    data-slot="memory-module-inventory-header"
                    className="flex min-h-5 items-center justify-between gap-2"
                  >
                    <span className="text-xs font-medium text-foreground">
                      {t('workbench.monitor.memoryInventoryTitle')}
                    </span>
                    {spikeCount > 0 && (
                      <Badge variant="secondary" className={BADGE_TONES.amber}>
                        {t('workbench.monitor.memoryInventorySpikes', { count: spikeCount })}
                      </Badge>
                    )}
                  </div>
                  <dl className="grid gap-1.5 text-xs">
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="shrink-0 text-muted-foreground">
                        {t('workbench.monitor.memoryInventory.agent')}
                      </dt>
                      <dd className="min-w-0 truncate text-right font-mono text-foreground tabular-nums">
                        {t('workbench.monitor.memoryInventory.agentValue', {
                          active: inventory.agent.activeSessions,
                          idle: inventory.agent.idleSessions,
                          events: inventory.agent.totalEvents,
                          bytes: formatBytes(inventory.agent.estimatedEventBytes),
                        })}
                      </dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="shrink-0 text-muted-foreground">
                        {t('workbench.monitor.memoryInventory.terminal')}
                      </dt>
                      <dd className="min-w-0 truncate text-right font-mono text-foreground tabular-nums">
                        {t('workbench.monitor.memoryInventory.terminalValue', {
                          controllers: inventory.terminal.controllerCount,
                          webgl: inventory.terminal.liveWebglCount,
                          bytes: formatBytes(inventory.terminal.outputBufferBytes),
                        })}
                      </dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="shrink-0 text-muted-foreground">
                        {t('workbench.monitor.memoryInventory.editor')}
                      </dt>
                      <dd className="min-w-0 truncate text-right font-mono text-foreground tabular-nums">
                        {t('workbench.monitor.memoryInventory.editorValue', {
                          docs: inventory.editor.documentCount,
                          states: inventory.editor.cachedEditorStates,
                          bytes: formatBytes(inventory.editor.estimatedTextBytes),
                        })}
                      </dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="shrink-0 text-muted-foreground">
                        {t('workbench.monitor.memoryInventory.sftp')}
                      </dt>
                      <dd className="min-w-0 truncate text-right font-mono text-foreground tabular-nums">
                        {t('workbench.monitor.memoryInventory.sftpValue', {
                          tabs: inventory.sftp.connectionTabs,
                          entries: inventory.sftp.totalLoadedEntries,
                          cached: inventory.sftp.cachedEntries,
                        })}
                      </dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="shrink-0 text-muted-foreground">
                        {t('workbench.monitor.memoryInventory.dom')}
                      </dt>
                      <dd className="min-w-0 truncate text-right font-mono text-foreground tabular-nums">
                        {t('workbench.monitor.memoryInventory.domValue', {
                          elements: inventory.dom.elementCount,
                          canvases: inventory.dom.canvasCount,
                          bytes: formatBytes(inventory.dom.estimatedCanvasBytes),
                        })}
                      </dd>
                    </div>
                  </dl>
                </div>
              )}
            </div>
          </ScrollArea>

          <Alert surface="soft" size="sm" className="shrink-0">
            <AlertDescription>
              {t(useFootprint
                ? 'workbench.monitor.memoryDetailsFootprintNote'
                : 'workbench.monitor.memoryDetailsNote')}
            </AlertDescription>
          </Alert>
        </div>

        <DialogFooter className="shrink-0">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleExportDiagnostics()}
            disabled={exporting}
          >
            {exporting && <Spinner data-icon="inline-start" />}
            {t('workbench.monitor.memoryDetailsExport')}
          </Button>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            {t('common.close')}
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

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
    setForegroundPolling,
    refresh,
    disconnectEvents,
  } = useMonitorStore();
  const activeSection = useAppStore((state) => state.activeSection);
  const sessions = useTerminalStore((state) => state.sessions);
  const sftpConnections = useSftpStore((state) => state.connections);
  const [memoryDetailOpen, setMemoryDetailOpen] = useState(false);

  useEffect(() => {
    if (activeSection !== 'workbench' || paused) {
      setForegroundPolling(false);
      return;
    }
    setForegroundPolling(true);
    void refresh();
    const timer = setInterval(() => void refresh(), MONITOR_POLL_INTERVAL_MS);
    return () => {
      clearInterval(timer);
      setForegroundPolling(false);
    };
  }, [activeSection, paused, refresh, setForegroundPolling]);

  useEffect(() => {
    if (!snapshot && memoryDetailOpen) {
      setMemoryDetailOpen(false);
    }
  }, [snapshot, memoryDetailOpen]);

  const memoryHistory = useMemo(
    () => history.map((sample) => sample.footprintBytes ?? sample.rssBytes),
    [history],
  );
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
  const useFootprint = snapshot?.app.memoryMetric === 'footprint'
    && typeof snapshot.app.footprintBytes === 'number';
  const appMemoryBytes = snapshot
    ? (useFootprint ? (snapshot.app.footprintBytes ?? snapshot.app.rssBytes) : snapshot.app.rssBytes)
    : 0;
  const appMemoryShare = snapshot && snapshot.system.totalMemoryBytes > 0
    ? `${usageRatio(appMemoryBytes, snapshot.system.totalMemoryBytes).toFixed(1)}%`
    : '—';
  const mainMemoryBytes = snapshot
    ? (useFootprint
      ? (snapshot.app.mainFootprintBytes ?? snapshot.app.mainRssBytes ?? snapshot.app.rssBytes)
      : (snapshot.app.mainRssBytes ?? snapshot.app.rssBytes))
    : 0;
  const webviewMemoryBytes = snapshot
    ? (useFootprint
      ? (snapshot.app.webviewFootprintBytes ?? snapshot.app.webviewRssBytes ?? 0)
      : (snapshot.app.webviewRssBytes ?? 0))
    : 0;
  const memoryDetail = webviewMemoryBytes > 0
    ? t('workbench.monitor.rssBreakdown', {
        main: formatBytes(mainMemoryBytes),
        webview: formatBytes(webviewMemoryBytes),
      })
    : t('workbench.monitor.memoryTrend');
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
                variant="soft"
                size="sm"
                onClick={() => setPaused(!paused)}
              >
                {paused
                  ? <PlayIcon data-icon="inline-start" />
                  : <PauseIcon data-icon="inline-start" />}
                {t(paused ? 'workbench.monitor.resume' : 'workbench.monitor.pause')}
              </Button>
              <Button
                variant="soft"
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
                          label={t(useFootprint ? 'workbench.monitor.footprint' : 'workbench.monitor.rss')}
                          value={formatBytes(appMemoryBytes)}
                          detail={memoryDetail}
                          action={(
                            <Button
                              variant="soft"
                              size="xs"
                              className="ml-0.5 shrink-0 text-muted-foreground hover:text-foreground"
                              onClick={() => setMemoryDetailOpen(true)}
                            >
                              {t('workbench.monitor.memoryDetails')}
                            </Button>
                          )}
                          data={memoryHistory}
                          autoScale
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

        {snapshot && (
          <MemoryDetailDialog
            open={memoryDetailOpen}
            onOpenChange={setMemoryDetailOpen}
            app={snapshot.app}
            totalSystemMemoryBytes={snapshot.system.totalMemoryBytes}
            appVersion={snapshot.appInfo.version}
          />
        )}
      </WorkbenchPage>
    </TooltipProvider>
  );
};
