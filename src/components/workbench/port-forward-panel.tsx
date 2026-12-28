import React, { useEffect, useMemo, useState } from 'react';
import { Select as SelectPrimitive } from '@base-ui/react/select';
import {
  AlertCircleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CableIcon,
  ChevronDownIcon,
  Clock3Icon,
  EraserIcon,
  InfoIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchXIcon,
  ServerIcon,
  SquareIcon,
  Trash2Icon,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDeleteDialog } from '@/components/ui/confirm-delete-dialog';
import {
  Drawer,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';
import { PanelEmptyState, PanelLoadingState } from '@/components/ui/empty-state';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableRow } from '@/components/ui/table';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { getErrorMessage } from '@/lib/error';
import { cn, formatBytes, generateId } from '@/lib/utils';
import {
  buildRuleFromPortForwardRuntime,
  isPortForwardActive,
  type ManagedPortForwardRuntime,
  usePortForwardStore,
} from '@/stores/portForwardStore';
import { useProfileStore } from '@/stores/profileStore';
import { useToastStore } from '@/stores/toastStore';
import { useWorkbenchToolsStore } from '@/stores/workbenchToolsStore';
import type { ConnectionProfile, PortForwardKind, PortForwardRule } from '@/types';
import { IconActionButton } from './icon-action-button';
import { ManagementCard, ManagementCardIcon, ManagementCardText } from './management-card';
import {
  WorkbenchPage,
  WorkbenchPageContent,
  WorkbenchPageHeader,
  WorkbenchPageScrollArea,
  WorkbenchPageToolbar,
  WorkbenchSearchInput,
} from './workbench-page';
import {
  WORKBENCH_TABLE_ACTION_CELL_CLASS,
  WORKBENCH_TABLE_ACTION_GROUP_CLASS,
  WORKBENCH_TABLE_CELL_CLASS,
  WORKBENCH_TABLE_DESTRUCTIVE_ICON_BUTTON_CLASS,
  WORKBENCH_TABLE_ICON_BUTTON_CLASS,
  WORKBENCH_TABLE_LAYOUT_STORAGE_KEYS,
  WORKBENCH_TABLE_ROW_CLASS,
  WORKBENCH_TABLE_SORT_STORAGE_KEYS,
  WORKBENCH_TAG_TONES,
  WORKBENCH_VIEW_STORAGE_KEYS,
  WorkbenchTableFrame,
  WorkbenchViewModeToggle,
  useWorkbenchTableSort,
  useWorkbenchViewMode,
} from './workbench-view-mode';
import {
  WorkbenchInteractiveTableHeader,
  useWorkbenchTableColumns,
  type WorkbenchInteractiveColumnHeaderItem,
  type WorkbenchTableColumnDef,
} from './workbench-table-columns';

type StatusFilter = 'all' | 'active' | 'failed';
const PORT_FORWARD_SORT_COLUMNS = ['name', 'status', 'host'] as const;
type PortForwardSortColumn = typeof PORT_FORWARD_SORT_COLUMNS[number];
type PortForwardTableColumnId = 'name' | 'route' | 'host' | 'status' | 'traffic';

const PORT_FORWARD_TABLE_COLUMNS: readonly WorkbenchTableColumnDef<PortForwardTableColumnId>[] = [
  { id: 'name', defaultWeight: 25, minWidth: 120 },
  { id: 'route', defaultWeight: 26, minWidth: 120, responsiveClassName: 'hidden @min-[44rem]:table-cell' },
  { id: 'host', defaultWeight: 18, minWidth: 100, responsiveClassName: 'hidden @min-[52rem]:table-cell' },
  { id: 'status', defaultWeight: 12, minWidth: 84, responsiveClassName: 'hidden @min-[36rem]:table-cell' },
  { id: 'traffic', defaultWeight: 19, minWidth: 100, responsiveClassName: 'hidden @min-[62rem]:table-cell' },
];

interface RuleDraft {
  id?: string;
  profileId: string;
  name: string;
  kind: PortForwardKind;
  localPort: string;
  remoteHost: string;
  remotePort: string;
  autoStart: boolean;
}

interface PortForwardEntry {
  profile?: ConnectionProfile;
  profileId: string;
  rule: PortForwardRule;
  runtime?: ManagedPortForwardRuntime;
  active: boolean;
  temporary: boolean;
  canRetry: boolean;
}

function profileDisplayName(profile: ConnectionProfile): string {
  return profile.name.trim() || profile.host;
}

function profileOptionLabel(profile: ConnectionProfile): string {
  return `${profileDisplayName(profile)} · ${profile.username}@${profile.host}:${profile.port}`;
}

function createDraft(profileId: string, rule?: PortForwardRule): RuleDraft {
  return rule
    ? {
        id: rule.id,
        profileId,
        name: rule.name,
        kind: rule.kind,
        localPort: String(rule.localPort),
        remoteHost: rule.remoteHost,
        remotePort: String(rule.remotePort),
        autoStart: rule.autoStart,
      }
    : {
        profileId,
        name: '',
        kind: 'local',
        localPort: '',
        remoteHost: '127.0.0.1',
        remotePort: '',
        autoStart: false,
      };
}

function latestRuntime(
  runtimes: ManagedPortForwardRuntime[],
  profileId: string,
  ruleId: string,
): ManagedPortForwardRuntime | undefined {
  const matching = runtimes.filter(
    (runtime) => runtime.profileId === profileId && runtime.configId === ruleId,
  );
  return matching.find(isPortForwardActive) ?? matching[0];
}

function statusBadgeToneClass(
  status: ManagedPortForwardRuntime['status'] | undefined,
): string {
  if (status === 'running') return WORKBENCH_TAG_TONES.emerald;
  if (status === 'failed') return 'bg-destructive/10 text-destructive dark:bg-destructive/20';
  if (status === 'starting' || status === 'stopping') return WORKBENCH_TAG_TONES.amber;
  return 'bg-muted/80 text-muted-foreground';
}

const PORT_FORWARD_CARD_TAG_CLASS = 'h-5 rounded-md px-1.5 text-[11px] font-normal';

const PORT_FORWARD_KIND_TONE: Record<PortForwardKind, string> = {
  local: WORKBENCH_TAG_TONES.sky,
  remote: WORKBENCH_TAG_TONES.violet,
  dynamic: WORKBENCH_TAG_TONES.teal,
};

function statusDotClass(status: ManagedPortForwardRuntime['status'] | undefined): string {
  if (status === 'running') return 'bg-app-success';
  if (status === 'failed') return 'bg-destructive';
  if (status === 'starting' || status === 'stopping') return 'bg-app-warning';
  return 'bg-muted-foreground/40';
}

function ruleRouteSummary(rule: PortForwardRule): string {
  if (rule.localPort <= 0) return '—';
  if (rule.kind === 'dynamic') return `SOCKS5 · 127.0.0.1:${rule.localPort}`;
  if (rule.kind === 'local') return `127.0.0.1:${rule.localPort} → ${rule.remoteHost}:${rule.remotePort}`;
  return `${rule.remoteHost}:${rule.remotePort} → 127.0.0.1:${rule.localPort}`;
}

export const PortForwardPanel: React.FC = () => {
  const { t, locale } = useI18n();
  const profiles = useProfileStore((state) => state.profiles);
  const profilesInitialized = useProfileStore((state) => state.initialized);
  const allRuntimes = usePortForwardStore((state) => state.runtimes);
  const selectedProfileId = useWorkbenchToolsStore((state) => state.portForwardProfileId);
  const selectProfile = useWorkbenchToolsStore((state) => state.selectPortForwardProfile);
  const pendingDraft = useWorkbenchToolsStore((state) => state.pendingPortForwardDraft);
  const consumeDraft = useWorkbenchToolsStore((state) => state.consumePortForwardDraft);

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [viewMode, setViewMode] = useWorkbenchViewMode(WORKBENCH_VIEW_STORAGE_KEYS.portForwards);
  const [tableSort, handleTableSort] = useWorkbenchTableSort(
    WORKBENCH_TABLE_SORT_STORAGE_KEYS.portForwards,
    PORT_FORWARD_SORT_COLUMNS,
  );
  const {
    orderedColumns: orderedTableColumns,
    columnOrder: tableColumnOrder,
    weights: tableColumnWeights,
    reorderColumns: reorderTableColumns,
    setWeights: setTableColumnWeights,
    resetAdjacentWeights: resetTableAdjacentWeights,
  } = useWorkbenchTableColumns(WORKBENCH_TABLE_LAYOUT_STORAGE_KEYS.portForwards, PORT_FORWARD_TABLE_COLUMNS);

  const tableHeaderColumns = useMemo<
    WorkbenchInteractiveColumnHeaderItem<PortForwardTableColumnId, PortForwardSortColumn>[]
  >(
    () =>
      orderedTableColumns.map((column) => {
        switch (column.id) {
          case 'name':
            return { ...column, label: t('portForward.table.name'), sortColumn: 'name' };
          case 'route':
            return { ...column, label: t('portForward.table.route') };
          case 'host':
            return { ...column, label: t('portForward.table.host'), sortColumn: 'host' };
          case 'status':
            return { ...column, label: t('portForward.table.status'), sortColumn: 'status' };
          case 'traffic':
            return { ...column, label: t('portForward.table.traffic') };
        }
      }),
    [orderedTableColumns, t],
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [draft, setDraft] = useState<RuleDraft>();
  const [showValidation, setShowValidation] = useState(false);
  const [deleting, setDeleting] = useState<{
    profile: ConnectionProfile;
    rule: PortForwardRule;
    active: boolean;
  }>();
  const [saving, setSaving] = useState(false);

  const effectiveProfileFilter = useMemo(() => {
    if (selectedProfileId === 'all') return 'all';
    return profiles.some((profile) => profile.id === selectedProfileId)
      ? selectedProfileId
      : 'all';
  }, [profiles, selectedProfileId]);

  useEffect(() => {
    if (selectedProfileId !== 'all' && effectiveProfileFilter === 'all') {
      selectProfile('all');
    }
  }, [effectiveProfileFilter, selectProfile, selectedProfileId]);

  useEffect(() => {
    if (!pendingDraft) return;
    const target = profiles.find((profile) => profile.id === pendingDraft.profileId);
    if (!target) {
      consumeDraft(pendingDraft.token);
      return;
    }
    setDraft({
      profileId: target.id,
      name: pendingDraft.draft.name,
      kind: pendingDraft.draft.kind,
      localPort: String(pendingDraft.draft.localPort),
      remoteHost: pendingDraft.draft.kind === 'dynamic'
        ? ''
        : (pendingDraft.draft.remoteHost ?? '127.0.0.1'),
      remotePort: pendingDraft.draft.kind === 'dynamic'
        ? ''
        : String(pendingDraft.draft.remotePort ?? ''),
      autoStart: Boolean(pendingDraft.draft.autoStart),
    });
    setShowValidation(false);
    setDrawerOpen(true);
    consumeDraft(pendingDraft.token);
  }, [consumeDraft, pendingDraft, profiles]);

  const filterHostItems = useMemo(
    () => [
      { value: 'all', label: t('portForward.allHosts') },
      ...profiles.map((profile) => ({
        value: profile.id,
        label: profileDisplayName(profile),
      })),
    ],
    [profiles, t],
  );

  const formHostItems = useMemo(
    () => profiles.map((profile) => ({
      value: profile.id,
      label: profileOptionLabel(profile),
    })),
    [profiles],
  );

  const scopedRuntimes = useMemo(
    () => (
      effectiveProfileFilter === 'all'
        ? allRuntimes
        : allRuntimes.filter((runtime) => runtime.profileId === effectiveProfileFilter)
    ),
    [allRuntimes, effectiveProfileFilter],
  );

  const { configuredCount, scopedEntries } = useMemo(() => {
    const visibleProfiles = effectiveProfileFilter === 'all'
      ? profiles
      : profiles.filter((profile) => profile.id === effectiveProfileFilter);
    const profilesById = new Map(profiles.map((profile) => [profile.id, profile]));
    const configuredKeys = new Set<string>();

    const configuredEntries: PortForwardEntry[] = visibleProfiles.flatMap((profile) => (
      (profile.portForwards ?? []).map((rule) => {
        configuredKeys.add(`${profile.id}:${rule.id}`);
        const runtime = latestRuntime(allRuntimes, profile.id, rule.id);
        return {
          profile,
          profileId: profile.id,
          rule,
          runtime,
          active: runtime ? isPortForwardActive(runtime) : false,
          temporary: false,
          canRetry: true,
        };
      })
    ));

    const seenTemporaryKeys = new Set<string>();
    const temporaryEntries: PortForwardEntry[] = [];
    for (const candidate of scopedRuntimes) {
      const key = `${candidate.profileId}:${candidate.configId}`;
      if (configuredKeys.has(key) || seenTemporaryKeys.has(key)) continue;
      seenTemporaryKeys.add(key);

      const runtime = latestRuntime(scopedRuntimes, candidate.profileId, candidate.configId);
      if (!runtime || (!isPortForwardActive(runtime) && runtime.status !== 'failed')) {
        continue;
      }

      const profile = profilesById.get(runtime.profileId);
      const derivedRule = buildRuleFromPortForwardRuntime(runtime);
      const rule: PortForwardRule = derivedRule ?? {
        id: runtime.configId,
        name: runtime.name,
        kind: runtime.kind,
        localPort: runtime.localPort ?? 0,
        remoteHost: runtime.remoteHost ?? '',
        remotePort: runtime.remotePort ?? 0,
        autoStart: false,
      };
      temporaryEntries.push({
        profile,
        profileId: runtime.profileId,
        rule,
        runtime,
        active: isPortForwardActive(runtime),
        temporary: true,
        canRetry: Boolean(profile && derivedRule),
      });
    }

    return {
      configuredCount: configuredEntries.length,
      scopedEntries: [...configuredEntries, ...temporaryEntries],
    };
  }, [allRuntimes, effectiveProfileFilter, profiles, scopedRuntimes]);

  const activeCount = useMemo(
    () => scopedRuntimes.filter(isPortForwardActive).length,
    [scopedRuntimes],
  );

  const hasFinishedHistory = useMemo(
    () => scopedEntries.some((entry) => entry.runtime && !isPortForwardActive(entry.runtime)),
    [scopedEntries],
  );

  const normalizedQuery = query.trim().toLowerCase();

  const filteredEntries = useMemo(() => {
    return scopedEntries.filter((entry) => {
      if (statusFilter === 'active' && !entry.active) return false;
      if (statusFilter === 'failed' && entry.runtime?.status !== 'failed') return false;
      if (!normalizedQuery) return true;
      const haystack = [
        entry.rule.name,
        entry.rule.kind,
        entry.rule.localPort > 0 ? String(entry.rule.localPort) : '',
        entry.rule.remoteHost,
        entry.rule.remotePort > 0 ? String(entry.rule.remotePort) : '',
        entry.profile?.name,
        entry.profile?.host,
        entry.profile?.username,
        entry.temporary ? t('portForward.mode.temporary') : '',
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [normalizedQuery, scopedEntries, statusFilter, t]);

  const tableEntries = useMemo(() => {
    if (viewMode !== 'table' || !tableSort) return filteredEntries;
    const collator = new Intl.Collator(locale || 'en-US', { numeric: true, sensitivity: 'base' });
    const direction = tableSort.direction === 'asc' ? 1 : -1;
    return [...filteredEntries].sort((left, right) => {
      if (tableSort.column === 'name') {
        return direction * collator.compare(left.rule.name, right.rule.name);
      }
      if (tableSort.column === 'status') {
        const leftStatus = t(`portForward.status.${left.runtime?.status ?? 'idle'}`);
        const rightStatus = t(`portForward.status.${right.runtime?.status ?? 'idle'}`);
        return direction * collator.compare(leftStatus, rightStatus);
      }
      const leftHostName = left.profile ? profileDisplayName(left.profile) : left.profileId;
      const rightHostName = right.profile ? profileDisplayName(right.profile) : right.profileId;
      const hostCompare = collator.compare(leftHostName, rightHostName);
      if (hostCompare !== 0) return direction * hostCompare;
      return direction * collator.compare(
        left.profile?.host ?? left.profileId,
        right.profile?.host ?? right.profileId,
      );
    });
  }, [filteredEntries, locale, t, tableSort, viewMode]);

  const fieldErrors = useMemo(() => {
    const errors: Partial<Record<'profileId' | 'name' | 'localPort' | 'remoteHost' | 'remotePort', string>> = {};
    if (!draft) return errors;
    if (!draft.profileId || !profiles.some((profile) => profile.id === draft.profileId)) {
      errors.profileId = t('portForward.validation.profile');
    }
    if (!draft.name.trim()) {
      errors.name = t('portForward.validation.name');
    }
    const localPort = Number(draft.localPort);
    if (!draft.localPort.trim() || !Number.isInteger(localPort) || localPort < 1 || localPort > 65_535) {
      errors.localPort = t('portForward.validation.port');
    }
    if (draft.kind !== 'dynamic') {
      if (!draft.remoteHost.trim()) {
        errors.remoteHost = t('portForward.validation.host');
      } else if (draft.kind === 'remote' && !['127.0.0.1', 'localhost', '::1'].includes(draft.remoteHost.trim())) {
        errors.remoteHost = t('portForward.validation.remoteLoopback');
      }
      const remotePort = Number(draft.remotePort);
      if (!draft.remotePort.trim() || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65_535) {
        errors.remotePort = t('portForward.validation.port');
      }
    }
    return errors;
  }, [draft, profiles, t]);

  const hasValidationErrors = Object.keys(fieldErrors).length > 0;

  const openCreate = (): void => {
    const defaultProfileId = effectiveProfileFilter !== 'all'
      ? effectiveProfileFilter
      : (profiles[0]?.id ?? '');
    if (!defaultProfileId) return;
    setDraft(createDraft(defaultProfileId));
    setShowValidation(false);
    setDrawerOpen(true);
  };

  const closeDrawer = (): void => {
    if (saving) return;
    setShowValidation(false);
    setDrawerOpen(false);
  };

  const saveDraft = async (): Promise<void> => {
    if (!draft) return;
    if (hasValidationErrors) {
      setShowValidation(true);
      const firstKey = Object.keys(fieldErrors)[0] as keyof typeof fieldErrors | undefined;
      if (firstKey) {
        const controlIds: Record<keyof typeof fieldErrors, string> = {
          profileId: 'port-forward-host',
          name: 'port-forward-name',
          localPort: 'port-forward-local-port',
          remoteHost: 'port-forward-remote-host',
          remotePort: 'port-forward-remote-port',
        };
        window.requestAnimationFrame(() => {
          document.getElementById(controlIds[firstKey])?.focus();
        });
      }
      return;
    }
    const targetProfile = profiles.find((profile) => profile.id === draft.profileId);
    if (!targetProfile) return;

    const existingRules = targetProfile.portForwards ?? [];
    const nextRule: PortForwardRule = {
      id: draft.id ?? generateId(),
      name: draft.name.trim(),
      kind: draft.kind,
      localPort: Number(draft.localPort),
      remoteHost: draft.kind === 'dynamic' ? '' : draft.remoteHost.trim(),
      remotePort: draft.kind === 'dynamic' ? 0 : Number(draft.remotePort),
      autoStart: draft.autoStart,
    };
    const nextRules = draft.id
      ? existingRules.map((rule) => (rule.id === draft.id ? nextRule : rule))
      : [...existingRules, nextRule];

    setSaving(true);
    try {
      await useProfileStore.getState().updateProfile(targetProfile.id, { portForwards: nextRules });
      setShowValidation(false);
      setDrawerOpen(false);
    } catch (error) {
      useToastStore.getState().addToast(getErrorMessage(error), 'error');
    } finally {
      setSaving(false);
    }
  };

  const removeRule = async (profile: ConnectionProfile, rule: PortForwardRule): Promise<void> => {
    const runtime = latestRuntime(allRuntimes, profile.id, rule.id);
    if (runtime && isPortForwardActive(runtime)) {
      await usePortForwardStore
        .getState()
        .stop(runtime.operationId)
        .catch(() => {});
    }
    const existingRules = profile.portForwards ?? [];
    try {
      await useProfileStore.getState().updateProfile(profile.id, {
        portForwards: existingRules.filter((item) => item.id !== rule.id),
      });
      if (draft?.id === rule.id && draft.profileId === profile.id) {
        setDrawerOpen(false);
      }
      setDeleting(undefined);
    } catch (error) {
      useToastStore.getState().addToast(getErrorMessage(error), 'error');
    }
  };

  const selectedProfile = effectiveProfileFilter === 'all'
    ? undefined
    : profiles.find((profile) => profile.id === effectiveProfileFilter);

  return (
    <TooltipProvider>
      <WorkbenchPage>
        <WorkbenchPageHeader
          icon={CableIcon}
          title={t('portForward.title')}
          titleMeta={(
            <Popover>
              <PopoverTrigger
                render={(
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="size-5 text-muted-foreground"
                    aria-label={t('portForward.help')}
                  />
                )}
              >
                <InfoIcon />
              </PopoverTrigger>
              <PopoverContent align="start" className="max-w-[calc(100vw-2rem)]">
                <PopoverTitle>{t('portForward.help')}</PopoverTitle>
                <div className="flex flex-col gap-2 text-xs text-muted-foreground">
                  <p>{t('portForward.privacyNote')}</p>
                  <p>{t('portForward.form.description')}</p>
                </div>
              </PopoverContent>
            </Popover>
          )}
          description={selectedProfile
            ? `${profileDisplayName(selectedProfile)} · ${t('portForward.summary', { configured: configuredCount, active: activeCount })}`
            : t('portForward.summary', { configured: configuredCount, active: activeCount })}
          actions={(
            <>
              <WorkbenchSearchInput
                data-slot="input-group-control"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onClear={() => setQuery('')}
                clearLabel={t('common.clear')}
                placeholder={t('portForward.searchPlaceholder')}
                aria-label={t('portForward.searchPlaceholder')}
              />
              {hasFinishedHistory && (
                <Button
                  variant="soft"
                  size="sm"
                  onClick={() => usePortForwardStore.getState().clearFinished(
                    effectiveProfileFilter === 'all' ? undefined : effectiveProfileFilter,
                  )}
                >
                  <EraserIcon data-icon="inline-start" />
                  {t('portForward.clearHistory')}
                </Button>
              )}
              <Button
                variant="default"
                size="sm"
                onClick={openCreate}
                disabled={profiles.length === 0}
              >
                <PlusIcon data-icon="inline-start" />
                {t('portForward.create')}
              </Button>
            </>
          )}
        />

        {(profiles.length > 0 || scopedEntries.length > 0) && (
          <WorkbenchPageToolbar className="flex-row flex-wrap items-center gap-1.5">
            {(['all', 'active', 'failed'] as const).map((filter) => (
              <Button
                key={filter}
                variant="ghost"
                size="xs"
                className={cn(statusFilter === filter && 'bg-accent text-accent-foreground')}
                onClick={() => setStatusFilter(filter)}
              >
                {t(`portForward.filter.${filter}`)}
              </Button>
            ))}
            <Separator orientation="vertical" aria-hidden="true" className="mx-0.5 h-3 data-vertical:self-center" />
            <Select
              items={filterHostItems}
              value={effectiveProfileFilter}
              onValueChange={(value) => selectProfile(value ?? 'all')}
            >
              <SelectPrimitive.Trigger
                render={<Button variant="ghost" size="xs" />}
                className={cn(
                  'min-w-0 max-w-48 shrink focus-visible:bg-accent data-popup-open:bg-accent',
                  effectiveProfileFilter !== 'all' && 'bg-accent text-accent-foreground',
                )}
                aria-label={t('portForward.hostFilter')}
              >
                <SelectValue />
                <SelectPrimitive.Icon>
                  <ChevronDownIcon aria-hidden data-icon="inline-end" />
                </SelectPrimitive.Icon>
              </SelectPrimitive.Trigger>
              <SelectContent align="start" alignItemWithTrigger={false}>
                <SelectGroup>
                  {filterHostItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <WorkbenchViewModeToggle value={viewMode} onChange={setViewMode} />
          </WorkbenchPageToolbar>
        )}

        <WorkbenchPageScrollArea
          viewportClassName={viewMode === 'table' && filteredEntries.length > 0 ? 'scroll-pt-8' : undefined}
        >
          <WorkbenchPageContent
            className={cn(
              viewMode === 'table' && filteredEntries.length > 0 && 'p-0',
            )}
          >
            {!profilesInitialized && profiles.length === 0 ? (
              <PanelLoadingState />
            ) : profiles.length === 0 && scopedEntries.length === 0 ? (
              <PanelEmptyState
                icon={<ServerIcon className="size-5" />}
                title={t('portForward.noProfilesTitle')}
                description={t('portForward.noProfilesDescription')}
              />
            ) : scopedEntries.length === 0 ? (
              <PanelEmptyState
                icon={<CableIcon className="size-5" />}
                title={t('portForward.emptyTitle')}
                description={t('portForward.emptyDescription')}
              />
            ) : filteredEntries.length === 0 ? (
              <PanelEmptyState
                icon={<SearchXIcon className="size-5" />}
                title={t('portForward.filteredEmpty')}
                description={t('common.noSearchResults')}
              />
            ) : viewMode === 'table' ? (
              <WorkbenchTableFrame slot="port-forward-table">
                <Table
                  aria-label={t('workbench.portForwards.title')}
                  containerClassName="overflow-visible"
                  className="table-fixed text-xs"
                >
                  <WorkbenchInteractiveTableHeader
                    columns={tableHeaderColumns}
                    weights={tableColumnWeights}
                    sort={tableSort}
                    onSort={handleTableSort}
                    onReorder={reorderTableColumns}
                    onWeightsChange={setTableColumnWeights}
                    onResetAdjacentWeights={resetTableAdjacentWeights}
                    actionLabel={t('portForward.table.actions')}
                  />
                  <TableBody className="[&_tr:last-child]:border-b">
                    {tableEntries.map(({ profile, profileId, rule, runtime, active, temporary, canRetry }) => (
                      <TableRow
                        key={`${profileId}:${rule.id}`}
                        data-slot="port-forward-table-row"
                        className={WORKBENCH_TABLE_ROW_CLASS}
                      >
                        {tableColumnOrder.map((columnId) => {
                          switch (columnId) {
                            case 'name':
                              return (
                                <TableCell key="name" className={WORKBENCH_TABLE_CELL_CLASS}>
                                  <div className="flex min-w-0 items-center gap-2">
                                    <CableIcon
                                      className="size-4 shrink-0 text-muted-foreground/75 transition-colors group-hover:text-foreground"
                                      aria-hidden
                                    />
                                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                      <div className="flex min-w-0 items-center gap-1.5">
                                        <ManagementCardText
                                          text={rule.name}
                                          className="text-[13px] font-medium text-foreground"
                                        />
                                        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground @min-[36rem]:hidden">
                                          <span className={cn('size-1.5 rounded-full', statusDotClass(runtime?.status))} aria-hidden />
                                          {t(`portForward.status.${runtime?.status ?? 'idle'}`)}
                                        </span>
                                      </div>
                                      <span className="truncate font-mono text-[11px] tabular-nums text-muted-foreground @min-[44rem]:hidden">
                                        {ruleRouteSummary(rule)}
                                      </span>
                                      {runtime?.lastError ? (
                                        <Tooltip>
                                          <TooltipTrigger
                                            render={
                                              <div
                                                role="alert"
                                                tabIndex={0}
                                                className="flex min-w-0 items-center gap-1 text-[11px] leading-4 text-destructive"
                                              />
                                            }
                                          >
                                            <AlertCircleIcon className="size-3 shrink-0" aria-hidden />
                                            <span className="min-w-0 truncate">
                                              {runtime.errorCategory === 'portInUse'
                                                ? t('portForward.error.portInUseTitle')
                                                : runtime.lastError}
                                            </span>
                                          </TooltipTrigger>
                                          <TooltipContent className="max-w-sm whitespace-pre-wrap break-words">
                                            <div className="font-medium">
                                              {runtime.errorCategory === 'portInUse'
                                                ? t('portForward.error.portInUseTitle')
                                                : t('portForward.error.title')}
                                            </div>
                                            <div>{runtime.lastError}</div>
                                          </TooltipContent>
                                        </Tooltip>
                                      ) : null}
                                    </div>
                                  </div>
                                </TableCell>
                              );
                            case 'route':
                              return (
                                <TableCell key="route" className={cn(WORKBENCH_TABLE_CELL_CLASS, 'hidden @min-[44rem]:table-cell')}>
                                  <div className="flex min-w-0 flex-col gap-0.5">
                                    <ManagementCardText
                                      text={ruleRouteSummary(rule)}
                                      className="font-mono text-xs tabular-nums text-foreground/85"
                                    />
                                    <span className="truncate text-[11px] text-muted-foreground/80">
                                      {t(`portForward.kind.${rule.kind}`)} · {temporary
                                        ? t('portForward.mode.temporary')
                                        : (rule.autoStart ? t('portForward.mode.auto') : t('portForward.mode.manual'))}
                                    </span>
                                  </div>
                                </TableCell>
                              );
                            case 'host':
                              return (
                                <TableCell key="host" className={cn(WORKBENCH_TABLE_CELL_CLASS, 'hidden @min-[52rem]:table-cell')}>
                                  <div className="flex min-w-0 flex-col gap-0.5">
                                    <ManagementCardText
                                      text={profile ? profileDisplayName(profile) : profileId}
                                      className="text-xs text-foreground/85"
                                    />
                                    {profile ? (
                                      <span className="truncate font-mono text-[11px] tabular-nums text-muted-foreground/80">
                                        {profile.host}:{profile.port}
                                      </span>
                                    ) : null}
                                  </div>
                                </TableCell>
                              );
                            case 'status':
                              return (
                                <TableCell key="status" className={cn(WORKBENCH_TABLE_CELL_CLASS, 'hidden @min-[36rem]:table-cell')}>
                                  <span
                                    className={cn(
                                      'inline-flex items-center gap-1.5 text-xs',
                                      runtime?.status === 'running'
                                        ? 'font-medium text-foreground'
                                        : runtime?.status === 'failed'
                                          ? 'text-destructive'
                                          : 'text-muted-foreground',
                                    )}
                                  >
                                    <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass(runtime?.status))} aria-hidden />
                                    <span className="truncate">{t(`portForward.status.${runtime?.status ?? 'idle'}`)}</span>
                                  </span>
                                </TableCell>
                              );
                            case 'traffic':
                              return (
                                <TableCell key="traffic" className={cn(WORKBENCH_TABLE_CELL_CLASS, 'hidden @min-[62rem]:table-cell')}>
                                  {runtime && (runtime.startedAt || runtime.bytesSent > 0 || runtime.bytesReceived > 0) ? (
                                    <div data-slot="port-forward-metrics" className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
                                      {runtime.transportMode === 'systemOpenSsh' ? (
                                        <span className="truncate text-[11px] text-muted-foreground">
                                          {t('portForward.systemOpenSshManaged')}
                                        </span>
                                      ) : (
                                      <div className="flex min-w-0 items-center gap-2 font-mono tabular-nums">
                                        <Tooltip>
                                          <TooltipTrigger
                                            render={
                                              <span
                                                aria-label={`${t('portForward.sent')}: ${formatBytes(runtime.bytesSent)}`}
                                                className="inline-flex items-center gap-1 rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
                                                tabIndex={0}
                                              />
                                            }
                                          >
                                            <ArrowUpIcon className="size-3 shrink-0 text-muted-foreground/70" aria-hidden />
                                            <span className={cn(active && 'font-medium text-foreground/90')}>
                                              {formatBytes(runtime.bytesSent)}
                                            </span>
                                          </TooltipTrigger>
                                          <TooltipContent>
                                            {t('portForward.sent')}: {formatBytes(runtime.bytesSent)}
                                          </TooltipContent>
                                        </Tooltip>
                                        <Tooltip>
                                          <TooltipTrigger
                                            render={
                                              <span
                                                aria-label={`${t('portForward.received')}: ${formatBytes(runtime.bytesReceived)}`}
                                                className="inline-flex items-center gap-1 rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
                                                tabIndex={0}
                                              />
                                            }
                                          >
                                            <ArrowDownIcon className="size-3 shrink-0 text-muted-foreground/70" aria-hidden />
                                            <span className={cn(active && 'font-medium text-foreground/90')}>
                                              {formatBytes(runtime.bytesReceived)}
                                            </span>
                                          </TooltipTrigger>
                                          <TooltipContent>
                                            {t('portForward.received')}: {formatBytes(runtime.bytesReceived)}
                                          </TooltipContent>
                                        </Tooltip>
                                      </div>
                                      )}
                                      {runtime.startedAt ? (
                                        <span className="inline-flex items-center gap-1 truncate font-mono text-[11px] tabular-nums text-muted-foreground/75">
                                          <Clock3Icon className="size-3 shrink-0 opacity-70" aria-hidden />
                                          <span className="truncate">{new Date(runtime.startedAt).toLocaleTimeString()}</span>
                                        </span>
                                      ) : null}
                                    </div>
                                  ) : (
                                    <span className="text-muted-foreground/40" aria-hidden="true">—</span>
                                  )}
                                </TableCell>
                              );
                          }
                        })}
                        <TableCell className={WORKBENCH_TABLE_ACTION_CELL_CLASS}>
                          <div className={WORKBENCH_TABLE_ACTION_GROUP_CLASS}>
                            {active && runtime ? (
                              <IconActionButton
                                className={WORKBENCH_TABLE_DESTRUCTIVE_ICON_BUTTON_CLASS}
                                disabled={runtime.status === 'stopping'}
                                onClick={() => void usePortForwardStore.getState().stop(runtime.operationId)}
                                aria-label={t('portForward.stop')}
                                tooltip={t('portForward.stop')}
                              >
                                <SquareIcon data-icon="inline-start" />
                              </IconActionButton>
                            ) : runtime?.status === 'failed' && (!temporary || canRetry) ? (
                              <IconActionButton
                                className={WORKBENCH_TABLE_ICON_BUTTON_CLASS}
                                onClick={() => void usePortForwardStore.getState().retry(runtime.operationId)}
                                aria-label={t('portForward.retry')}
                                tooltip={t('portForward.retry')}
                              >
                                <RotateCcwIcon data-icon="inline-start" />
                              </IconActionButton>
                            ) : !temporary && profile ? (
                              <IconActionButton
                                className={WORKBENCH_TABLE_ICON_BUTTON_CLASS}
                                onClick={() => void usePortForwardStore.getState().startRule(profile, rule, 'manual')}
                                aria-label={t('portForward.start')}
                                tooltip={t('portForward.start')}
                              >
                                <PlayIcon data-icon="inline-start" />
                              </IconActionButton>
                            ) : null}
                            {!temporary && profile ? (
                              <>
                                <IconActionButton
                                  className={WORKBENCH_TABLE_ICON_BUTTON_CLASS}
                                  onClick={() => {
                                    setDraft(createDraft(profile.id, rule));
                                    setShowValidation(false);
                                    setDrawerOpen(true);
                                  }}
                                  disabled={active}
                                  aria-label={t('common.edit')}
                                  tooltip={t('common.edit')}
                                >
                                  <PencilIcon data-icon="inline-start" />
                                </IconActionButton>
                                <IconActionButton
                                  className={WORKBENCH_TABLE_DESTRUCTIVE_ICON_BUTTON_CLASS}
                                  onClick={() => setDeleting({ profile, rule, active })}
                                  aria-label={t('common.delete')}
                                  tooltip={t('common.delete')}
                                >
                                  <Trash2Icon data-icon="inline-start" />
                                </IconActionButton>
                              </>
                            ) : null}
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </WorkbenchTableFrame>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-3">
                {filteredEntries.map(({ profile, profileId, rule, runtime, active, temporary, canRetry }) => (
                  <ManagementCard key={`${profileId}:${rule.id}`} className="gap-2">
                    <div className="flex items-center gap-2">
                      <ManagementCardIcon>
                        <CableIcon aria-hidden />
                      </ManagementCardIcon>
                      <div className="flex min-w-0 flex-1 flex-col">
                        <div className="flex min-w-0 items-center justify-between gap-2">
                          <ManagementCardText
                            text={rule.name}
                            className="flex-1 text-sm font-medium text-app-text"
                          />
                          <Badge
                            variant="secondary"
                            className={cn(
                              PORT_FORWARD_CARD_TAG_CLASS,
                              'shrink-0 font-medium',
                              statusBadgeToneClass(runtime?.status),
                            )}
                          >
                            <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass(runtime?.status))} aria-hidden />
                            {t(`portForward.status.${runtime?.status ?? 'idle'}`)}
                          </Badge>
                        </div>
                        <ManagementCardText
                          text={ruleRouteSummary(rule)}
                          className="font-mono text-xs text-muted-foreground"
                        />
                      </div>
                    </div>

                    <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                      <ServerIcon className="size-3.5 shrink-0" aria-hidden />
                      <ManagementCardText
                        text={profile ? `${profileDisplayName(profile)} · ${profile.host}:${profile.port}` : profileId}
                        className="flex-1 text-xs text-muted-foreground"
                      />
                    </div>

                    {runtime && (active || runtime.startedAt || runtime.bytesSent > 0 || runtime.bytesReceived > 0) ? (
                      <div
                        data-slot="port-forward-metrics"
                        className="flex h-4 min-w-0 items-center justify-between gap-2 text-xs leading-4 text-muted-foreground"
                      >
                        {runtime.transportMode === 'systemOpenSsh' ? (
                          <span className="truncate text-[11px] text-muted-foreground">
                            {t('portForward.systemOpenSshManaged')}
                          </span>
                        ) : (
                        <div className="flex min-w-0 items-center gap-2 font-mono tabular-nums">
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <span
                                  aria-label={`${t('portForward.sent')}: ${formatBytes(runtime.bytesSent)}`}
                                  className="inline-flex items-center gap-1 rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
                                  tabIndex={0}
                                />
                              }
                            >
                              <ArrowUpIcon className="size-3 shrink-0 text-muted-foreground/80" aria-hidden />
                              <span className={cn(active && 'font-medium text-app-text')}>
                                {formatBytes(runtime.bytesSent)}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {t('portForward.sent')}: {formatBytes(runtime.bytesSent)}
                            </TooltipContent>
                          </Tooltip>
                          <span aria-hidden className="h-2.5 w-px shrink-0 bg-app-border/70" />
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <span
                                  aria-label={`${t('portForward.received')}: ${formatBytes(runtime.bytesReceived)}`}
                                  className="inline-flex items-center gap-1 rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
                                  tabIndex={0}
                                />
                              }
                            >
                              <ArrowDownIcon className="size-3 shrink-0 text-muted-foreground/80" aria-hidden />
                              <span className={cn(active && 'font-medium text-app-text')}>
                                {formatBytes(runtime.bytesReceived)}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {t('portForward.received')}: {formatBytes(runtime.bytesReceived)}
                            </TooltipContent>
                          </Tooltip>
                        </div>
                        )}
                        {runtime.startedAt ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <span
                                  aria-label={`${t('portForward.started')}: ${new Date(runtime.startedAt).toLocaleTimeString()}`}
                                  className="inline-flex min-w-0 items-center gap-1 rounded-sm font-mono tabular-nums outline-none focus-visible:ring-1 focus-visible:ring-ring"
                                  tabIndex={0}
                                />
                              }
                            >
                              <Clock3Icon className="size-3 shrink-0 text-muted-foreground/80" aria-hidden />
                              <span className="truncate">{new Date(runtime.startedAt).toLocaleTimeString()}</span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {t('portForward.started')}: {new Date(runtime.startedAt).toLocaleString()} · {t('portForward.runMode')}: {t(`portForward.mode.${runtime.mode}`)}
                            </TooltipContent>
                          </Tooltip>
                        ) : null}
                      </div>
                    ) : !runtime?.lastError ? (
                      <div aria-hidden data-slot="port-forward-metrics-spacer" className="h-4 shrink-0" />
                    ) : null}

                    {runtime?.lastError ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <div
                              role="alert"
                              tabIndex={0}
                              className="flex min-w-0 items-center gap-1 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-0.5 text-[11px] leading-4 text-destructive"
                            />
                          }
                        >
                          <AlertCircleIcon className="size-3 shrink-0" aria-hidden />
                          <span className="shrink-0 font-medium">
                            {runtime.errorCategory === 'portInUse'
                              ? t('portForward.error.portInUseTitle')
                              : t('portForward.error.title')}
                          </span>
                          <span aria-hidden className="shrink-0 opacity-60">·</span>
                          <span className="min-w-0 flex-1 truncate text-destructive/85">
                            {runtime.lastError}
                          </span>
                        </TooltipTrigger>
                        <TooltipContent className="max-w-sm whitespace-pre-wrap break-words">
                          <div className="font-medium">
                            {runtime.errorCategory === 'portInUse'
                              ? t('portForward.error.portInUseTitle')
                              : t('portForward.error.title')}
                          </div>
                          <div>{runtime.lastError}</div>
                        </TooltipContent>
                      </Tooltip>
                    ) : null}

                    <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <Badge
                          variant="secondary"
                          className={cn(PORT_FORWARD_CARD_TAG_CLASS, PORT_FORWARD_KIND_TONE[rule.kind])}
                        >
                          {t(`portForward.kind.${rule.kind}`)}
                        </Badge>
                        <Badge
                          variant="secondary"
                          className={cn(
                            PORT_FORWARD_CARD_TAG_CLASS,
                            temporary
                              ? WORKBENCH_TAG_TONES.amber
                              : rule.autoStart
                                ? WORKBENCH_TAG_TONES.emerald
                                : 'bg-muted/80 text-muted-foreground',
                          )}
                        >
                          {temporary
                            ? t('portForward.mode.temporary')
                            : rule.autoStart
                              ? t('portForward.mode.auto')
                              : t('portForward.mode.manual')}
                        </Badge>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {active && runtime ? (
                          <IconActionButton
                            disabled={runtime.status === 'stopping'}
                            onClick={() => void usePortForwardStore.getState().stop(runtime.operationId)}
                            aria-label={t('portForward.stop')}
                            tooltip={t('portForward.stop')}
                          >
                            <SquareIcon data-icon="inline-start" className="text-destructive" />
                          </IconActionButton>
                        ) : runtime?.status === 'failed' && (!temporary || canRetry) ? (
                          <IconActionButton
                            onClick={() => void usePortForwardStore.getState().retry(runtime.operationId)}
                            aria-label={t('portForward.retry')}
                            tooltip={t('portForward.retry')}
                          >
                            <RotateCcwIcon data-icon="inline-start" className="text-app-primary" />
                          </IconActionButton>
                        ) : !temporary && profile ? (
                          <IconActionButton
                            onClick={() => void usePortForwardStore.getState().startRule(profile, rule, 'manual')}
                            aria-label={t('portForward.start')}
                            tooltip={t('portForward.start')}
                          >
                            <PlayIcon data-icon="inline-start" />
                          </IconActionButton>
                        ) : null}
                        {!temporary && profile ? (
                          <>
                            <IconActionButton
                              onClick={() => {
                                setDraft(createDraft(profile.id, rule));
                                setShowValidation(false);
                                setDrawerOpen(true);
                              }}
                              disabled={active}
                              aria-label={t('common.edit')}
                              tooltip={t('common.edit')}
                            >
                              <PencilIcon data-icon="inline-start" />
                            </IconActionButton>
                            <IconActionButton
                              onClick={() => setDeleting({ profile, rule, active })}
                              aria-label={t('common.delete')}
                              tooltip={t('common.delete')}
                            >
                              <Trash2Icon data-icon="inline-start" className="text-destructive" />
                            </IconActionButton>
                          </>
                        ) : null}
                      </div>
                    </div>
                  </ManagementCard>
                ))}
              </div>
            )}
          </WorkbenchPageContent>
        </WorkbenchPageScrollArea>
      </WorkbenchPage>

      <Drawer open={drawerOpen} onOpenChange={(open) => { if (!open) closeDrawer(); }}>
        <DrawerContent className="min-h-0 w-100 gap-0 p-0">
          <DrawerHeader className="shrink-0 border-b border-app-border px-4 py-4 pr-12">
            <DrawerTitle>{draft?.id ? t('portForward.edit') : t('portForward.create')}</DrawerTitle>
            <p className="text-xs text-muted-foreground">{t('portForward.form.description')}</p>
          </DrawerHeader>

          {draft && (
            <>
              <ScrollArea className="min-h-0 flex-1">
                <FieldGroup className="gap-4 px-4 py-4">
                  <Field data-invalid={(showValidation && Boolean(fieldErrors.profileId)) || undefined}>
                    <FieldLabel htmlFor="port-forward-host">{t('portForward.form.host')}</FieldLabel>
                    <Select
                      items={formHostItems}
                      value={draft.profileId}
                      disabled={Boolean(draft.id)}
                      onValueChange={(value) => {
                        if (value) setDraft({ ...draft, profileId: value });
                      }}
                    >
                      <SelectTrigger
                        id="port-forward-host"
                        className="w-full"
                        aria-label={t('portForward.form.host')}
                      >
                        <SelectValue placeholder={t('portForward.form.hostPlaceholder')} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {formHostItems.map((item) => (
                            <SelectItem key={item.value} value={item.value}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                    <FieldError>{showValidation ? fieldErrors.profileId : undefined}</FieldError>
                  </Field>

                  <Field data-invalid={(showValidation && Boolean(fieldErrors.name)) || undefined}>
                    <FieldLabel htmlFor="port-forward-name">{t('portForward.form.name')}</FieldLabel>
                    <Input
                      id="port-forward-name"
                      autoFocus
                      aria-invalid={(showValidation && Boolean(fieldErrors.name)) || undefined}
                      placeholder={
                        draft.kind === 'dynamic'
                          ? t('portForward.form.namePlaceholderDynamic')
                          : t('portForward.form.namePlaceholder')
                      }
                      value={draft.name}
                      onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                    />
                    <FieldError>{showValidation ? fieldErrors.name : undefined}</FieldError>
                  </Field>

                  <Field>
                    <FieldLabel>{t('portForward.form.kind')}</FieldLabel>
                    <ToggleGroup
                      value={[draft.kind]}
                      onValueChange={(value) => {
                        const kind = value[0] as PortForwardKind | undefined;
                        if (!kind) return;
                        setDraft({
                          ...draft,
                          kind,
                          remoteHost: kind === 'remote' ? '127.0.0.1' : draft.remoteHost,
                        });
                      }}
                      variant="surface"
                      spacing={0.5}
                      className="grid h-8 w-full grid-cols-3 rounded-lg data-[variant=surface]:bg-foreground/[0.06] dark:data-[variant=surface]:bg-muted/50"
                      aria-label={t('portForward.form.kind')}
                    >
                      <ToggleGroupItem value="local" className="h-7 w-full rounded-md text-xs">
                        {t('portForward.kind.local')}
                      </ToggleGroupItem>
                      <ToggleGroupItem value="remote" className="h-7 w-full rounded-md text-xs">
                        {t('portForward.kind.remote')}
                      </ToggleGroupItem>
                      <ToggleGroupItem value="dynamic" className="h-7 w-full rounded-md text-xs">
                        {t('portForward.kind.dynamic')}
                      </ToggleGroupItem>
                    </ToggleGroup>
                    <FieldDescription>{t(`portForward.kind.${draft.kind}Detail`)}</FieldDescription>
                  </Field>

                  <Field data-invalid={(showValidation && Boolean(fieldErrors.localPort)) || undefined}>
                    <FieldLabel htmlFor="port-forward-local-port">
                      {draft.kind === 'remote' ? t('portForward.form.localTargetPort') : t('portForward.form.listenPort')}
                    </FieldLabel>
                    <Input
                      id="port-forward-local-port"
                      inputMode="numeric"
                      aria-invalid={(showValidation && Boolean(fieldErrors.localPort)) || undefined}
                      placeholder={draft.kind === 'dynamic' ? '1080' : draft.kind === 'remote' ? '3000' : '8080'}
                      value={draft.localPort}
                      onChange={(event) => setDraft({ ...draft, localPort: event.target.value })}
                    />
                    <FieldError>{showValidation ? fieldErrors.localPort : undefined}</FieldError>
                  </Field>

                  {draft.kind !== 'dynamic' && (
                    <div className="grid grid-cols-3 gap-2">
                      <Field
                        className="col-span-2"
                        data-invalid={(showValidation && Boolean(fieldErrors.remoteHost)) || undefined}
                      >
                        <FieldLabel htmlFor="port-forward-remote-host">
                          {draft.kind === 'local'
                            ? t('portForward.form.remoteTargetHost')
                            : t('portForward.form.remoteListenHost')}
                        </FieldLabel>
                        <Input
                          id="port-forward-remote-host"
                          disabled={draft.kind === 'remote'}
                          aria-invalid={(showValidation && Boolean(fieldErrors.remoteHost)) || undefined}
                          placeholder="127.0.0.1"
                          value={draft.remoteHost}
                          onChange={(event) => setDraft({ ...draft, remoteHost: event.target.value })}
                        />
                        <FieldError>{showValidation ? fieldErrors.remoteHost : undefined}</FieldError>
                      </Field>
                      <Field data-invalid={(showValidation && Boolean(fieldErrors.remotePort)) || undefined}>
                        <FieldLabel htmlFor="port-forward-remote-port">
                          {draft.kind === 'local'
                            ? t('portForward.form.remoteTargetPort')
                            : t('portForward.form.remoteListenPort')}
                        </FieldLabel>
                        <Input
                          id="port-forward-remote-port"
                          inputMode="numeric"
                          aria-invalid={(showValidation && Boolean(fieldErrors.remotePort)) || undefined}
                          placeholder={draft.kind === 'remote' ? '8080' : '5432'}
                          value={draft.remotePort}
                          onChange={(event) => setDraft({ ...draft, remotePort: event.target.value })}
                        />
                        <FieldError>{showValidation ? fieldErrors.remotePort : undefined}</FieldError>
                      </Field>
                    </div>
                  )}

                  <Field className="flex-row items-center justify-between gap-3 rounded-lg border border-app-border px-3.5 py-3">
                    <div className="min-w-0">
                      <FieldLabel htmlFor="port-forward-auto-start">{t('portForward.form.autoStart')}</FieldLabel>
                      <FieldDescription>{t('portForward.form.autoStartDetail')}</FieldDescription>
                    </div>
                    <Switch
                      id="port-forward-auto-start"
                      checked={draft.autoStart}
                      onCheckedChange={(checked) => setDraft({ ...draft, autoStart: checked })}
                    />
                  </Field>
                </FieldGroup>
              </ScrollArea>

              <DrawerFooter className="shrink-0 flex-row justify-end gap-2 px-4 pb-4 pt-3">
                <Button variant="outline" size="sm" onClick={closeDrawer} disabled={saving}>
                  {t('common.cancel')}
                </Button>
                <Button
                  size="sm"
                  disabled={saving}
                  onClick={() => void saveDraft()}
                >
                  {t('common.save')}
                </Button>
              </DrawerFooter>
            </>
          )}
        </DrawerContent>
      </Drawer>

      <ConfirmDeleteDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open) setDeleting(undefined);
        }}
        title={t('portForward.deleteTitle')}
        description={
          deleting
            ? t(
                deleting.active ? 'portForward.deleteConfirmActive' : 'portForward.deleteConfirm',
                { name: deleting.rule.name },
              )
            : ''
        }
        onConfirm={() => {
          if (deleting) void removeRule(deleting.profile, deleting.rule);
        }}
      />
    </TooltipProvider>
  );
};
