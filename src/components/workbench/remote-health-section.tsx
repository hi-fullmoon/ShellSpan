import { useEffect, useMemo, useState } from 'react';
import { useAppStore } from '@/stores/appStore';
import {
  Clock3Icon,
  CpuIcon,
  HardDriveIcon,
  MemoryStickIcon,
  ServerCogIcon,
  ShieldCheckIcon,
} from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogMedia,
} from '@/components/ui/alert-dialog';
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
  CompactAlertDialogBody,
  CompactAlertDialogContent,
  CompactAlertDialogDescription,
  CompactAlertDialogFooter,
  CompactAlertDialogHeader,
  CompactAlertDialogTitle,
} from '@/components/ui/compact-alert-dialog';
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { ResponsiveCardGrid } from '@/components/ui/responsive-card-grid';
import { Spinner } from '@/components/ui/spinner';
import { StableContent } from '@/components/ui/stable-content';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { useLastValue } from '@/hooks/useLastValue';
import {
  deriveRemoteHealthStatuses,
  isRemoteHealthSnapshotStale,
  remoteHealthResultMatchesProfile,
} from '@/lib/host/remote-health';
import { formatClockTime, formatUptime } from '@/lib/host/monitor';
import { cn, formatBytes } from '@/lib/utils';
import { useProfileStore } from '@/stores/profileStore';
import { useRemoteHealthStore, type RemoteHealthEntry } from '@/stores/remoteHealthStore';
import type {
  HealthStatus,
  RemoteHealthSnapshotResult,
} from '@/types';

const REMOTE_METRIC_BREAKPOINTS = [
  { minWidth: 420, columns: 2 },
  { minWidth: 760, columns: 4 },
] as const;

const REMOTE_METRIC_PREVIEWS = [
  { icon: CpuIcon, labelKey: 'workbench.monitor.cpu' },
  { icon: MemoryStickIcon, labelKey: 'workbench.monitor.memory' },
  { icon: HardDriveIcon, labelKey: 'workbench.monitor.disk' },
  { icon: Clock3Icon, labelKey: 'remoteHealth.loadShort' },
] as const;

function snapshotResult(entry: RemoteHealthEntry): RemoteHealthSnapshotResult | undefined {
  if (!entry.snapshot || entry.snapshotCheckedAt === undefined || !entry.snapshotSource) {
    return undefined;
  }
  return {
    operationId: entry.lastResult?.operationId ?? `remote-health:snapshot:${entry.profileId}`,
    profileId: entry.profileId,
    status: 'success',
    checkedAt: entry.snapshotCheckedAt,
    source: entry.snapshotSource,
    snapshot: entry.snapshot,
  };
}

function statusBadgeTone(status: HealthStatus): string | undefined {
  if (status === 'warning') return BADGE_TONES.amber;
  if (status === 'ok') return BADGE_TONES.emerald;
  return undefined;
}

function statusDotClass(status: HealthStatus): string {
  if (status === 'error') return 'bg-app-error';
  if (status === 'warning') return 'bg-app-warning';
  return 'bg-app-success';
}

function RemoteHealthStatusBadge({ status }: { status: HealthStatus }): React.JSX.Element {
  const { t } = useI18n();
  return (
    <Badge
      variant={status === 'error' ? 'destructive' : 'secondary'}
      className={statusBadgeTone(status)}
    >
      <span
        aria-hidden
        data-slot="health-status-dot"
        className={cn('size-1.5 rounded-full', statusDotClass(status))}
      />
      {t(`workbench.monitor.status.${status}`)}
    </Badge>
  );
}

function RemoteMetricCard({
  icon: Icon,
  label,
  hint,
  value,
  detail,
  status,
}: {
  icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  label: string;
  hint?: string;
  value: string;
  detail: string;
  status: HealthStatus;
}): React.JSX.Element {
  return (
    <Card size="sm" radius="compact">
      <CardHeader>
        <CardDescription className="flex min-w-0 items-center gap-1">
          <Icon className="size-3.5 shrink-0" aria-hidden />
          <span className={hint ? 'shrink-0' : 'min-w-0 truncate'}>{label}</span>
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
        </CardDescription>
        <CardAction>
          <RemoteHealthStatusBadge status={status} />
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-1">
        <CardTitle className="font-mono text-lg tabular-nums">{value}</CardTitle>
        <p className="truncate text-xs text-muted-foreground">{detail}</p>
      </CardContent>
    </Card>
  );
}

function RemoteHealthEmptyState({
  title,
  description,
  busy = false,
  showMetrics = false,
}: {
  title: string;
  description: string;
  busy?: boolean;
  showMetrics?: boolean;
}): React.JSX.Element {
  const { t } = useI18n();
  return (
    <div
      data-slot="remote-health-empty"
      className="flex flex-col items-center justify-center gap-2.5 rounded-lg border border-dashed border-border/75 bg-muted/30 px-4 py-5 text-center"
    >
      <div
        data-slot="remote-health-empty-icon"
        className="flex size-10 items-center justify-center rounded-xl border border-border/70 bg-card text-muted-foreground shadow-2xs"
      >
        {busy
          ? <Spinner className="size-4 text-foreground" aria-hidden="true" />
          : <ServerCogIcon className="size-4" aria-hidden="true" />}
      </div>
      <div className="flex max-w-md flex-col items-center gap-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="text-xs leading-5 text-muted-foreground">{description}</p>
      </div>
      {showMetrics && (
        <div
          data-slot="remote-health-metric-previews"
          className="flex flex-wrap items-center justify-center gap-1.5 pt-0.5"
        >
          {REMOTE_METRIC_PREVIEWS.map(({ icon: Icon, labelKey }) => (
            <Badge
              key={labelKey}
              variant="outline"
              className="border-border/70 bg-card font-normal text-muted-foreground"
            >
              <Icon aria-hidden="true" />
              {t(labelKey)}
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}

function resultErrorKey(status: RemoteHealthSnapshotResult['status']):
  | 'remoteHealth.error.unauthorized'
  | 'remoteHealth.error.cancelled'
  | 'remoteHealth.error.timedOut'
  | 'remoteHealth.error.unsupported'
  | 'remoteHealth.error.failed' {
  if (status === 'unauthorized') return 'remoteHealth.error.unauthorized';
  if (status === 'cancelled') return 'remoteHealth.error.cancelled';
  if (status === 'timedOut') return 'remoteHealth.error.timedOut';
  if (status === 'unsupported') return 'remoteHealth.error.unsupported';
  return 'remoteHealth.error.failed';
}

export function RemoteHealthSection(): React.JSX.Element {
  const { t } = useI18n();
  const profiles = useProfileStore((state) => state.profiles);
  const selectedProfileId = useRemoteHealthStore((state) => state.selectedProfileId);
  const entries = useRemoteHealthStore((state) => state.entries);
  const selectProfile = useRemoteHealthStore((state) => state.selectProfile);
  const collect = useRemoteHealthStore((state) => state.collect);
  const cancel = useRemoteHealthStore((state) => state.cancel);
  const [authorizationProfileId, setAuthorizationProfileId] = useState<string>();
  const [authorizationPending, setAuthorizationPending] = useState(false);
  const [now, setNow] = useState(Date.now());

  const selectedProfile = profiles.find((profile) => profile.id === selectedProfileId)
    ?? profiles[0];
  const profileItems = useMemo(
    () => profiles.map((profile) => ({
      value: profile.id,
      label: `${profile.name} · ${profile.username}@${profile.host}:${profile.port}`,
    })),
    [profiles],
  );
  const entry = selectedProfile ? entries[selectedProfile.id] : undefined;
  const remoteSnapshot = entry?.snapshot;
  const capturedResult = entry ? snapshotResult(entry) : undefined;
  const sourceMatchesProfile = Boolean(
    selectedProfile
    && capturedResult
    && remoteHealthResultMatchesProfile(selectedProfile, capturedResult),
  );
  const statuses = useMemo(
    () => remoteSnapshot ? deriveRemoteHealthStatuses(remoteSnapshot) : undefined,
    [remoteSnapshot],
  );
  const stale = Boolean(remoteSnapshot) && (
    !sourceMatchesProfile
    || isRemoteHealthSnapshotStale(entry?.lastResult, entry?.snapshotCheckedAt, now)
  );
  const busy = entry?.phase === 'preparing'
    || entry?.phase === 'collecting'
    || entry?.phase === 'cancelling';
  const authorizationProfile = profiles.find((profile) => profile.id === authorizationProfileId);
  const displayAuthorizationProfile = useLastValue(authorizationProfile);
  const authorizationHost = displayAuthorizationProfile
    ? `${displayAuthorizationProfile.username}@${displayAuthorizationProfile.host}:${displayAuthorizationProfile.port}`
    : '';

  const activeSection = useAppStore((state) => state.activeSection);
  const workbenchVisible = activeSection === 'workbench';

  useEffect(() => {
    if (!selectedProfileId && profiles[0]) selectProfile(profiles[0].id);
  }, [profiles, selectProfile, selectedProfileId]);

  useEffect(() => {
    if (!workbenchVisible || !remoteSnapshot) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [remoteSnapshot, workbenchVisible]);

  useEffect(() => {
    if (!authorizationPending || !authorizationProfileId) return;
    const phase = entries[authorizationProfileId]?.phase;
    if (phase === 'collecting' || phase === 'cancelling') {
      setAuthorizationPending(false);
      setAuthorizationProfileId(undefined);
    }
  }, [authorizationPending, authorizationProfileId, entries]);

  const confirmAuthorization = async (): Promise<void> => {
    if (!authorizationProfile || authorizationPending) return;
    setAuthorizationPending(true);
    try {
      await collect(authorizationProfile, true);
    } finally {
      setAuthorizationPending(false);
      setAuthorizationProfileId(undefined);
    }
  };

  return (
    <section aria-labelledby="remote-health-heading" className="@container/remote-health">
      <Card size="sm" radius="compact">
        <CardHeader className="flex flex-col gap-3 @min-[640px]/remote-health:flex-row @min-[640px]/remote-health:items-center @min-[640px]/remote-health:justify-between">
          <div className="flex min-w-0 flex-col gap-1">
            <CardTitle id="remote-health-heading">
              {t('remoteHealth.title')}
            </CardTitle>
            <CardDescription>{t('remoteHealth.description')}</CardDescription>
          </div>
          {selectedProfile && (
            <CardAction
              className="shrink-0 self-start @min-[640px]/remote-health:self-center"
            >
              <div
                data-slot="remote-health-section-actions"
                className="flex flex-wrap items-center gap-2"
              >
                {statuses && (
                  <>
                    {stale && <Badge variant="secondary">{t('remoteHealth.stale')}</Badge>}
                    <RemoteHealthStatusBadge status={statuses.overall} />
                  </>
                )}
                <div
                  data-slot="remote-health-collection-actions"
                  className="flex shrink-0 flex-nowrap items-center gap-1.5"
                >
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      if (entry?.phase === 'collecting') {
                        void cancel(selectedProfile.id);
                      } else {
                        setAuthorizationProfileId(selectedProfile.id);
                      }
                    }}
                    disabled={entry?.phase === 'preparing' || entry?.phase === 'cancelling'}
                  >
                    {busy
                      ? <Spinner data-icon="inline-start" aria-hidden="true" />
                      : <ShieldCheckIcon data-icon="inline-start" />}
                    {entry?.phase === 'preparing'
                      ? t('remoteHealth.preparing')
                      : entry?.phase === 'cancelling'
                        ? t('remoteHealth.cancelling')
                        : entry?.phase === 'collecting'
                          ? t('common.cancel')
                        : remoteSnapshot
                          ? t('remoteHealth.collectAgain')
                          : t('remoteHealth.collect')}
                  </Button>
                </div>
              </div>
            </CardAction>
          )}
        </CardHeader>

        <CardContent className="flex flex-col gap-3">
          {profiles.length > 0 ? (
            <FieldGroup>
              <Field className="@min-[640px]/remote-health:flex-row @min-[640px]/remote-health:items-center @min-[640px]/remote-health:justify-between @min-[640px]/remote-health:gap-3">
                <FieldLabel htmlFor="remote-health-profile">{t('remoteHealth.profile')}</FieldLabel>
                <Select
                  items={profileItems}
                  value={selectedProfile?.id}
                  onValueChange={(value) => value && selectProfile(value)}
                  disabled={busy}
                >
                  <SelectTrigger id="remote-health-profile" className="w-full @min-[640px]/remote-health:w-72">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {profileItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>
            </FieldGroup>
          ) : null}

          {entry?.lastResult && entry.lastResult.status !== 'success' && (
            <Alert variant={entry.lastResult.status === 'cancelled' ? 'default' : 'destructive'}>
              <ServerCogIcon />
              <AlertTitle>{t(resultErrorKey(entry.lastResult.status))}</AlertTitle>
              <AlertDescription className="flex flex-col gap-1">
                <p>
                  {t('remoteHealth.attemptMetadata', {
                    time: formatClockTime(entry.lastResult.checkedAt),
                    source: entry.lastResult.source.commandSetVersion,
                  })}
                </p>
                {entry.lastResult.error && (
                  <details>
                    <summary className="cursor-default text-xs">{t('common.errorDetails')}</summary>
                    <code className="mt-1 block break-all text-xs">{entry.lastResult.error}</code>
                  </details>
                )}
                {remoteSnapshot && <p>{t('remoteHealth.previousSnapshotRetained')}</p>}
              </AlertDescription>
            </Alert>
          )}

          {remoteSnapshot && statuses ? (
            <>
              <ResponsiveCardGrid
                columns={1}
                breakpoints={REMOTE_METRIC_BREAKPOINTS}
                gap="0.75rem"
              >
                <RemoteMetricCard
                  icon={CpuIcon}
                  label={t('workbench.monitor.cpu')}
                  value={`${remoteSnapshot.cpu.usagePercent.toFixed(1)}%`}
                  detail={t('remoteHealth.cpuDetail', { count: remoteSnapshot.system.cpuCount })}
                  status={statuses.cpu}
                />
                <RemoteMetricCard
                  icon={MemoryStickIcon}
                  label={t('workbench.monitor.memory')}
                  value={`${remoteSnapshot.memory.usagePercent.toFixed(1)}%`}
                  detail={`${formatBytes(remoteSnapshot.memory.usedBytes)} / ${formatBytes(remoteSnapshot.memory.totalBytes)}`}
                  status={statuses.memory}
                />
                <RemoteMetricCard
                  icon={HardDriveIcon}
                  label={t('workbench.monitor.disk')}
                  hint={remoteSnapshot.disk.mountPoint}
                  value={`${remoteSnapshot.disk.usagePercent.toFixed(1)}%`}
                  detail={`${formatBytes(remoteSnapshot.disk.usedBytes)} / ${formatBytes(remoteSnapshot.disk.totalBytes)}`}
                  status={statuses.disk}
                />
                <RemoteMetricCard
                  icon={Clock3Icon}
                  label={t('remoteHealth.load')}
                  value={remoteSnapshot.load.oneMinute.toFixed(2)}
                  detail={`${remoteSnapshot.load.fiveMinutes.toFixed(2)} · ${remoteSnapshot.load.fifteenMinutes.toFixed(2)}`}
                  status={statuses.load}
                />
              </ResponsiveCardGrid>

              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge variant="secondary" className={BADGE_TONES.neutral}>
                  {remoteSnapshot.system.osFamily} {remoteSnapshot.system.osVersion ?? ''}
                </Badge>
                <span>{remoteSnapshot.system.hostname}</span>
                <span>{remoteSnapshot.system.kernelVersion} · {remoteSnapshot.system.architecture}</span>
                <span>{t('remoteHealth.uptime', { value: formatUptime(remoteSnapshot.system.uptimeSecs) })}</span>
                {entry.snapshotCheckedAt !== undefined && (
                  <span>{t('remoteHealth.collectedAt', { time: formatClockTime(entry.snapshotCheckedAt) })}</span>
                )}
                {entry.snapshotSource && (
                  <span>
                    {t('remoteHealth.source', {
                      source: `${entry.snapshotSource.kind} · ${entry.snapshotSource.commandSetVersion}`,
                    })}
                  </span>
                )}
              </div>
            </>
          ) : profiles.length > 0 ? (
            <RemoteHealthEmptyState
              busy={busy}
              showMetrics
              title={entry?.phase === 'preparing'
                ? t('remoteHealth.preparing')
                : entry?.phase === 'cancelling'
                  ? t('remoteHealth.cancelling')
                  : entry?.phase === 'collecting'
                    ? t('remoteHealth.collecting')
                    : t('remoteHealth.empty')}
              description={t('remoteHealth.emptyDescription')}
            />
          ) : (
            <RemoteHealthEmptyState
              title={t('remoteHealth.noProfile')}
              description={t('remoteHealth.noProfileDescription')}
            />
          )}

        </CardContent>
      </Card>

      <AlertDialog
        open={Boolean(authorizationProfile)}
        onOpenChange={(open) => {
          if (!open && !authorizationPending) setAuthorizationProfileId(undefined);
        }}
      >
        <CompactAlertDialogContent className="max-w-md data-[size=default]:sm:max-w-md">
          <CompactAlertDialogHeader className="items-start pb-2">
            <AlertDialogMedia className="mt-0.5 mb-0 size-8 shrink-0 rounded-lg bg-muted text-foreground *:[svg:not([class*='size-'])]:size-4">
              <ShieldCheckIcon aria-hidden="true" />
            </AlertDialogMedia>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <CompactAlertDialogTitle>
                {t('remoteHealth.authorization.title')}
              </CompactAlertDialogTitle>
              <CompactAlertDialogDescription className="block min-w-0 max-w-full text-xs leading-5 wrap-anywhere">
                {t('remoteHealth.authorization.description')}
              </CompactAlertDialogDescription>
            </div>
          </CompactAlertDialogHeader>

          <CompactAlertDialogBody className="pt-1">
            <dl
              data-slot="remote-health-authorization-details"
              className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2.5 rounded-lg border border-app-border/80 bg-app-surface-muted/45 px-3 py-2.5 text-xs leading-5"
            >
              <dt className="whitespace-nowrap text-muted-foreground">
                {t('common.host')}
              </dt>
              <dd className="min-w-0 select-text font-mono font-medium tabular-nums text-foreground wrap-anywhere">
                {authorizationHost}
              </dd>

              <dt className="whitespace-nowrap text-muted-foreground">
                {t('remoteHealth.authorization.mode')}
              </dt>
              <dd className="min-w-0 font-medium text-foreground">
                {t('remoteHealth.authorization.scopeTitle')}
              </dd>

              <dt className="whitespace-nowrap text-muted-foreground">
                {t('remoteHealth.authorization.scopeLabel')}
              </dt>
              <dd className="min-w-0 text-foreground/85 wrap-anywhere">
                {t('remoteHealth.authorization.scope')}
              </dd>
            </dl>
          </CompactAlertDialogBody>

          <CompactAlertDialogFooter>
            <AlertDialogCancel size="sm" disabled={authorizationPending}>
              {t('common.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              size="sm"
              disabled={authorizationPending}
              aria-busy={authorizationPending}
              onClick={() => void confirmAuthorization()}
            >
              <StableContent
                className="place-items-center"
                active={authorizationPending ? 1 : 0}
                variants={[
                  t('remoteHealth.authorization.confirm'),
                  (
                    <span className="flex items-center gap-1">
                      <Spinner
                        className={authorizationPending ? undefined : 'animate-none'}
                        data-icon="inline-start"
                        aria-hidden="true"
                      />
                      {t('remoteHealth.preparing')}
                    </span>
                  ),
                ]}
              />
            </AlertDialogAction>
          </CompactAlertDialogFooter>
        </CompactAlertDialogContent>
      </AlertDialog>
    </section>
  );
}
