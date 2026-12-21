import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCwIcon, Trash2Icon } from 'lucide-react';
import { toast } from 'sonner';
import { useI18n } from '@/hooks/useI18n';
import { formatBytes } from '@/lib/utils';
import {
  invokeCleanupStorage,
  invokeGetStorageOverview,
  invokeOpenStorageDataDir,
  isTauriRuntime,
  type StorageCategoryStats,
  type StorageCleanupCategory,
  type StorageOverview,
} from '@/lib/ipc/tauri';
import { clearTerminalWorkspace } from '@/lib/terminal/terminal-workspace-persistence';
import { clearSftpWorkspace } from '@/lib/sftp/sftp-workspace-persistence';
import { useAppStore } from '@/stores/appStore';
import { Button } from '@/components/ui/button';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { AiSessionRecordsDialog } from '@/components/ai/ai-session-records-dialog';
import { SettingRow, SettingsGroup } from './settings-layout';
import type { LocaleKey } from '@/locales';
import type { SettingsTarget } from '@/types';

const CACHE_CATEGORIES: readonly StorageCleanupCategory[] = [
  'remoteOpenCache',
  'tempFiles',
  'logs',
  'agentRuntimeCache',
  'sandboxWorkspaces',
];

const CATEGORY_COPY: Record<
  Exclude<StorageCleanupCategory, 'databaseMaintenance'>,
  {
    readonly targetId: SettingsTarget;
    readonly titleKey: LocaleKey;
    readonly descriptionKey: LocaleKey;
    readonly actionKey: LocaleKey;
  }
> = {
  remoteOpenCache: {
    targetId: 'storage-remote-open-cache',
    titleKey: 'settings.storage.category.remoteOpenCache.title',
    descriptionKey: 'settings.storage.category.remoteOpenCache.description',
    actionKey: 'settings.storage.action.clean',
  },
  tempFiles: {
    targetId: 'storage-temp-files',
    titleKey: 'settings.storage.category.tempFiles.title',
    descriptionKey: 'settings.storage.category.tempFiles.description',
    actionKey: 'settings.storage.action.clean',
  },
  logs: {
    targetId: 'storage-logs',
    titleKey: 'settings.storage.category.logs.title',
    descriptionKey: 'settings.storage.category.logs.description',
    actionKey: 'settings.storage.action.clearLogs',
  },
  agentRuntimeCache: {
    targetId: 'storage-agent-runtime-cache',
    titleKey: 'settings.storage.category.agentRuntimeCache.title',
    descriptionKey: 'settings.storage.category.agentRuntimeCache.description',
    actionKey: 'settings.storage.action.clean',
  },
  sandboxWorkspaces: {
    targetId: 'storage-sandbox-workspaces',
    titleKey: 'settings.storage.category.sandboxWorkspaces.title',
    descriptionKey: 'settings.storage.category.sandboxWorkspaces.description',
    actionKey: 'settings.storage.action.clean',
  },
};

type PendingConfirm =
  | { readonly kind: 'allCache' }
  | { readonly kind: 'category'; readonly category: Exclude<StorageCleanupCategory, 'databaseMaintenance'> }
  | { readonly kind: 'workspace' }
  | { readonly kind: 'database' };

interface ConfirmDialogSnapshot {
  readonly target: PendingConfirm;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly confirmVariant: 'warning';
}

export interface StorageSettingsSectionProps {
  readonly active: boolean;
}

export const StorageSettingsSection: React.FC<StorageSettingsSectionProps> = ({ active }) => {
  const { t } = useI18n();
  const setRestoreWorkspace = useAppStore((state) => state.setRestoreWorkspace);
  const [overview, setOverview] = useState<StorageOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmSnapshot, setConfirmSnapshot] = useState<ConfirmDialogSnapshot | null>(null);
  const [recordsOpen, setRecordsOpen] = useState(false);

  const mountedRef = useRef(true);
  const requestRevisionRef = useRef(0);
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadOverview = useCallback(async (showErrorToast = false): Promise<void> => {
    if (!isTauriRuntime()) {
      setOverview({
        dataDir: '',
        totalBytes: 0,
        reclaimableBytes: 0,
        categories: [],
        aiSessionsBytes: 0,
        aiSessionsCount: 0,
        aiArchivedSessionsCount: 0,
        coreDataBytes: 0,
      });
      setLoadFailed(false);
      return;
    }
    const revision = ++requestRevisionRef.current;
    setLoading(true);
    try {
      const next = await invokeGetStorageOverview();
      if (!mountedRef.current || revision !== requestRevisionRef.current) return;
      setOverview(next);
      setLoadFailed(false);
    } catch {
      if (!mountedRef.current || revision !== requestRevisionRef.current) return;
      setLoadFailed(true);
      if (showErrorToast) {
        toast.error(tRef.current('settings.storage.loadFailed'), { id: 'storage-load-failed' });
      }
    } finally {
      if (mountedRef.current && revision === requestRevisionRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void loadOverview(false);
  }, [active, loadOverview]);

  const categoryMap = useMemo(() => {
    const map = new Map<StorageCleanupCategory, StorageCategoryStats>();
    for (const item of overview?.categories ?? []) {
      map.set(item.id, item);
    }
    return map;
  }, [overview]);

  const reclaimableCacheCategories = useMemo(
    () => CACHE_CATEGORIES.filter((category) => {
      const stats = categoryMap.get(category);
      return stats !== undefined && stats.supported && (stats.reclaimableBytes > 0 || stats.reclaimableCount > 0);
    }),
    [categoryMap],
  );

  const visibleCacheCategories = useMemo(
    () => CACHE_CATEGORIES.filter((category) => {
      const stats = categoryMap.get(category);
      if (!stats) return category !== 'sandboxWorkspaces';
      return stats.supported;
    }),
    [categoryMap],
  );

  const databaseStats = categoryMap.get('databaseMaintenance');

  const handleOpenDataDir = async (): Promise<void> => {
    try {
      await invokeOpenStorageDataDir();
    } catch {
      toast.error(t('settings.storage.openDataDirFailed'), { id: 'storage-open-dir-failed' });
    }
  };

  const runCleanup = async (
    actionKey: string,
    categories: readonly StorageCleanupCategory[],
    isDatabaseMaintenance = false,
  ): Promise<void> => {
    if (busyAction !== null) return;
    setBusyAction(actionKey);
    try {
      const report = await invokeCleanupStorage(categories);
      if (!mountedRef.current) return;
      if (isDatabaseMaintenance) {
        toast.success(
          t('settings.storage.toast.databaseMaintained', {
            count: report.removedCount,
            size: formatBytes(report.freedBytes),
          }),
          { id: 'storage-cleanup-result' },
        );
      } else if (report.removedCount === 0 && report.freedBytes === 0 && report.skippedCount === 0) {
        toast.info(t('settings.storage.toast.cleanedNothing'), { id: 'storage-cleanup-result' });
      } else if (report.skippedCount > 0 || report.failedCount > 0) {
        toast.warning(
          t('settings.storage.toast.cleanedSkipped', {
            count: report.removedCount,
            size: formatBytes(report.freedBytes),
            skipped: report.skippedCount + report.failedCount,
          }),
          { id: 'storage-cleanup-result' },
        );
      } else {
        toast.success(
          t('settings.storage.toast.cleaned', {
            count: report.removedCount,
            size: formatBytes(report.freedBytes),
          }),
          { id: 'storage-cleanup-result' },
        );
      }
      await loadOverview(false);
    } catch {
      if (mountedRef.current) {
        toast.error(t('settings.storage.toast.cleanFailed'), { id: 'storage-cleanup-failed' });
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleClearWorkspace = async (): Promise<void> => {
    if (busyAction !== null) return;
    setBusyAction('workspace');
    try {
      setRestoreWorkspace(false);
      await Promise.all([clearTerminalWorkspace(), clearSftpWorkspace()]);
      if (!mountedRef.current) return;
      toast.success(t('settings.storage.toast.workspaceCleared'), { id: 'storage-workspace-cleared' });
      await loadOverview(false);
    } catch {
      if (mountedRef.current) {
        toast.error(t('settings.storage.toast.cleanFailed'), { id: 'storage-cleanup-failed' });
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const openConfirm = (target: PendingConfirm): void => {
    if (target.kind === 'allCache') {
      setConfirmSnapshot({
        target,
        title: t('settings.storage.confirm.cleanAllTitle'),
        description: t('settings.storage.confirm.cleanAllDescription', {
          size: formatBytes(overview?.reclaimableBytes ?? 0),
        }),
        confirmLabel: t('settings.storage.confirm.cleanAllAction'),
        confirmVariant: 'warning',
      });
    } else if (target.kind === 'category') {
      const stats = categoryMap.get(target.category);
      const name = t(CATEGORY_COPY[target.category].titleKey);
      const description = target.category === 'logs'
        ? t('settings.storage.confirm.logsDescription', {
            size: formatBytes(stats?.reclaimableBytes ?? 0),
          })
        : t('settings.storage.confirm.categoryDescription', {
            size: formatBytes(stats?.reclaimableBytes ?? 0),
            count: stats?.reclaimableCount ?? 0,
          });
      setConfirmSnapshot({
        target,
        title: t('settings.storage.confirm.categoryTitle', { name }),
        description,
        confirmLabel: t(CATEGORY_COPY[target.category].actionKey),
        confirmVariant: 'warning',
      });
    } else if (target.kind === 'workspace') {
      setConfirmSnapshot({
        target,
        title: t('settings.storage.confirm.workspaceTitle'),
        description: t('settings.storage.confirm.workspaceDescription'),
        confirmLabel: t('settings.storage.action.clearWorkspace'),
        confirmVariant: 'warning',
      });
    } else {
      setConfirmSnapshot({
        target,
        title: t('settings.storage.confirm.databaseTitle'),
        description: t('settings.storage.confirm.databaseDescription', {
          count: databaseStats?.itemCount ?? 0,
        }),
        confirmLabel: t('settings.storage.action.compactDb'),
        confirmVariant: 'warning',
      });
    }
    setConfirmOpen(true);
  };

  const handleConfirm = (): void => {
    if (!confirmOpen || !confirmSnapshot) return;
    const { target } = confirmSnapshot;
    // Keep confirmSnapshot intact while the dialog plays its exit transition so
    // the title, description, and action button do not collapse mid-fadeout.
    setConfirmOpen(false);
    if (target.kind === 'allCache') {
      void runCleanup('allCache', reclaimableCacheCategories);
      return;
    }
    if (target.kind === 'category') {
      void runCleanup(target.category, [target.category]);
      return;
    }
    if (target.kind === 'workspace') {
      void handleClearWorkspace();
      return;
    }
    void runCleanup('databaseMaintenance', ['databaseMaintenance'], true);
  };

  const isBusy = busyAction !== null;

  return (
    <div data-slot="storage-settings" className="flex min-w-0 flex-col gap-3">
      <SettingsGroup
        title={t('settings.storage.overviewTitle')}
        titleId="storage-overview-heading"
        action={(
          <div className="flex items-center gap-2">
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('settings.storage.refresh')}
                    disabled={loading || isBusy}
                    onClick={() => void loadOverview(true)}
                  />
                )}
              >
                {loading ? <Spinner /> : <RefreshCwIcon className="size-3.5" />}
              </TooltipTrigger>
              <TooltipContent>{t('settings.storage.refresh')}</TooltipContent>
            </Tooltip>
            <Button
              type="button"
              variant="soft"
              size="sm"
              disabled={!isTauriRuntime() || isBusy}
              onClick={() => void handleOpenDataDir()}
            >
              {t('settings.storage.openDataDir')}
            </Button>
          </div>
        )}
      >
        <SettingRow
          targetId="storage-overview"
          label={t('settings.storage.summaryLabel')}
          description={
            loading && overview === null
              ? t('settings.storage.loading')
              : loadFailed && overview === null
                ? t('settings.storage.loadFailed')
                : t('settings.storage.summaryDetail', {
                    total: formatBytes(overview?.totalBytes ?? 0),
                    reclaimable: formatBytes(overview?.reclaimableBytes ?? 0),
                  })
          }
        >
          <Button
            type="button"
            className="w-full @min-[32rem]:w-auto"
            variant="soft"
            size="sm"
            disabled={loading || isBusy || reclaimableCacheCategories.length === 0}
            onClick={() => openConfirm({ kind: 'allCache' })}
          >
            {busyAction === 'allCache' ? (
              <>
                <Spinner />
                {t('settings.storage.cleaning')}
              </>
            ) : t('settings.storage.cleanAllCache')}
          </Button>
        </SettingRow>
        {overview?.dataDir && (
          <SettingRow
            label={t('settings.storage.dataDirLabel')}
            description={(
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <span className="block max-w-full truncate font-mono text-xs text-muted-foreground" />
                  )}
                >
                  {overview.dataDir}
                </TooltipTrigger>
                <TooltipContent>{overview.dataDir}</TooltipContent>
              </Tooltip>
            )}
          />
        )}
      </SettingsGroup>

      <SettingsGroup
        title={t('settings.storage.cacheGroupTitle')}
        titleId="storage-cache-group-heading"
      >
        {visibleCacheCategories.map((category) => {
          const typedCategory = category as Exclude<StorageCleanupCategory, 'databaseMaintenance'>;
          const copy = CATEGORY_COPY[typedCategory];
          const stats = categoryMap.get(category);
          const canClean = stats !== undefined && (stats.reclaimableBytes > 0 || stats.reclaimableCount > 0);
          const statsLine = loading && overview === null
            ? t('settings.storage.loading')
            : !canClean
              ? t('settings.storage.category.statsEmpty', {
                  total: formatBytes(stats?.totalBytes ?? 0),
                })
              : stats.totalBytes === stats.reclaimableBytes
                ? t('settings.storage.category.statsAllReclaimable', {
                    reclaimable: formatBytes(stats.reclaimableBytes),
                    count: stats.reclaimableCount,
                  })
                : t('settings.storage.category.statsPartialReclaimable', {
                    total: formatBytes(stats.totalBytes),
                    reclaimable: formatBytes(stats.reclaimableBytes),
                    count: stats.reclaimableCount,
                  });

          return (
            <SettingRow
              key={category}
              targetId={copy.targetId}
              label={t(copy.titleKey)}
              description={t(copy.descriptionKey)}
            >
              <div className="flex w-full items-center justify-between gap-3 @min-[32rem]:w-auto @min-[32rem]:justify-end">
                <span className="text-xs tabular-nums text-muted-foreground">{statsLine}</span>
                <Button
                  type="button"
                  className="shrink-0"
                  variant="soft"
                  size="sm"
                  disabled={loading || isBusy || !canClean}
                  onClick={() => openConfirm({ kind: 'category', category: typedCategory })}
                >
                  {busyAction === category ? (
                    <>
                      <Spinner />
                      {t('settings.storage.cleaning')}
                    </>
                  ) : t(copy.actionKey)}
                </Button>
              </div>
            </SettingRow>
          );
        })}
      </SettingsGroup>

      <SettingsGroup
        title={t('settings.storage.historyGroupTitle')}
        titleId="storage-history-group-heading"
      >
        <SettingRow
          targetId="storage-ai-sessions"
          label={t('settings.storage.aiSessions.title')}
          description={t('settings.storage.aiSessions.description')}
        >
          <div className="flex w-full items-center justify-between gap-3 @min-[32rem]:w-auto @min-[32rem]:justify-end">
            <span className="text-xs tabular-nums text-muted-foreground">
              {t('settings.storage.aiSessions.stats', {
                count: overview?.aiSessionsCount ?? 0,
                size: formatBytes(overview?.aiSessionsBytes ?? 0),
              })}
            </span>
            <Button
              type="button"
              className="shrink-0"
              variant="soft"
              size="sm"
              disabled={isBusy}
              onClick={() => setRecordsOpen(true)}
            >
              {t('settings.storage.action.manageRecords')}
            </Button>
          </div>
        </SettingRow>
        <SettingRow
          targetId="storage-workspace-state"
          label={t('settings.storage.workspaceState.title')}
          description={t('settings.storage.workspaceState.description')}
        >
          <Button
            type="button"
            className="w-full @min-[32rem]:w-auto"
            variant="soft"
            size="sm"
            disabled={isBusy}
            onClick={() => openConfirm({ kind: 'workspace' })}
          >
            {busyAction === 'workspace' ? (
              <>
                <Spinner />
                {t('settings.storage.cleaning')}
              </>
            ) : t('settings.storage.action.clearWorkspace')}
          </Button>
        </SettingRow>
        <SettingRow
          targetId="storage-database-maintenance"
          label={t('settings.storage.databaseMaintenance.title')}
          description={t('settings.storage.databaseMaintenance.description')}
        >
          <div className="flex w-full items-center justify-between gap-3 @min-[32rem]:w-auto @min-[32rem]:justify-end">
            <span className="text-xs tabular-nums text-muted-foreground">
              {t('settings.storage.databaseMaintenance.stats', {
                count: databaseStats?.itemCount ?? 0,
                size: formatBytes(databaseStats?.totalBytes ?? 0),
              })}
            </span>
            <Button
              type="button"
              className="shrink-0"
              variant="soft"
              size="sm"
              disabled={!isTauriRuntime() || loading || isBusy}
              onClick={() => openConfirm({ kind: 'database' })}
            >
              {busyAction === 'databaseMaintenance' ? (
                <>
                  <Spinner />
                  {t('settings.storage.cleaning')}
                </>
              ) : t('settings.storage.action.compactDb')}
            </Button>
          </div>
        </SettingRow>
      </SettingsGroup>

      <p
        data-slot="storage-protected-notice"
        className="rounded-lg border border-border/50 bg-muted/25 px-4 py-2.5 text-xs leading-relaxed text-muted-foreground"
      >
        {t('settings.storage.protectedNotice', {
          size: formatBytes(overview?.coreDataBytes ?? 0),
        })}
      </p>

      {recordsOpen && (
        <AiSessionRecordsDialog
          onOpenChange={(nextOpen) => {
            setRecordsOpen(nextOpen);
            if (!nextOpen) {
              void loadOverview(false);
            }
          }}
        />
      )}

      <ConfirmationDialog
        textOnlyActions
        open={confirmOpen}
        onOpenChange={(nextOpen) => {
          setConfirmOpen(nextOpen);
        }}
        title={confirmSnapshot?.title ?? ''}
        description={confirmSnapshot?.description ?? ''}
        confirmLabel={confirmSnapshot?.confirmLabel ?? ''}
        confirmVariant={confirmSnapshot?.confirmVariant ?? 'warning'}
        media={<Trash2Icon />}
        mediaVariant="warning"
        buttonSize="sm"
        onConfirm={handleConfirm}
      />
    </div>
  );
};
