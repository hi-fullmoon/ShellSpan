import { useCallback, useEffect, useState } from 'react';
import { ChevronRightIcon, KeyRound, ShieldAlertIcon, ShieldCheckIcon, ShieldOffIcon, TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';
import { AiControlTooltip } from '../ai-control-tooltip';
import { AiNoticeAction } from './ai-notice-action';
import { AI_NOTICE_ACTION_ROW_CLASS, AI_NOTICE_COPY_CLASS, AI_NOTICE_COPY_WITH_ACTION_CLASS } from './ai-style-classes';
import { ConnectionSandboxDialog } from '@/components/workbench/connection-sandbox-dialog';
import {
  ConnectionSudoPolicyDialog,
  type SudoPolicySummary,
} from '@/components/workbench/connection-sudo-policy-dialog';
import { useI18n } from '@/hooks/useI18n';
import { invokeGetProfileSandbox, invokeGetProfileSudoPolicy } from '@/lib/ipc/tauri';
import { cn } from '@/lib/utils';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import type { ConnectionProfile, SandboxPolicy } from '@/types';

export interface RemoteHostSecurityState {
  readonly profile: ConnectionProfile;
  readonly sandboxPolicy: SandboxPolicy | null;
  readonly sudoSummary: SudoPolicySummary | null;
  readonly loading: boolean;
  readonly sandboxOpen: boolean;
  readonly setSandboxOpen: (open: boolean) => void;
  readonly sudoOpen: boolean;
  readonly setSudoOpen: (open: boolean) => void;
  readonly sudoDialogProfileId: string;
  readonly isRootUser: boolean;
  readonly activeMode: ConnectionProfile['sandboxMode'];
  readonly isSudoRunnerActive: boolean;
  readonly isSudoBlocked: boolean;
  readonly isSandboxGloballyBlocked: boolean;
  readonly sudoBlockedHint: string;
  readonly refresh: () => void;
  readonly openSandboxDialog: () => void;
  readonly openSudoDialog: () => void;
  readonly handleSandboxSaved: (policy: SandboxPolicy | null) => void;
  readonly handleSudoSaved: (summary: SudoPolicySummary) => void;
}

export function useRemoteHostSecurity(
  profile: ConnectionProfile | null | undefined,
  options?: { readonly profiles?: readonly ConnectionProfile[] },
): RemoteHostSecurityState | null {
  const { t } = useI18n();
  const [sandboxOpen, setSandboxOpen] = useState(false);
  const [sudoOpen, setSudoOpen] = useState(false);
  const [sandboxPolicy, setSandboxPolicy] = useState<SandboxPolicy | null>(() =>
    profile?.sandboxMode ? { mode: profile.sandboxMode, workspace: '' } : null,
  );
  const [sudoSummary, setSudoSummary] = useState<SudoPolicySummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshRequest, setRefreshRequest] = useState<{ profileId: string; tick: number } | null>(null);
  const aiSettingsInitialized = useAiSettingsStore((state) => state.initialized);
  const globalSandboxEnabled = useAiSettingsStore((state) => state.agentSandboxEnabled);

  const profileId = profile?.id ?? null;
  const profileSandboxMode = profile?.sandboxMode;

  useEffect(() => {
    setSandboxOpen(false);
    setSudoOpen(false);
    setRefreshRequest(null);
    setSandboxPolicy(profileSandboxMode ? { mode: profileSandboxMode, workspace: '' } : null);
    setSudoSummary(null);
    if (!profileId) return;
    let active = true;
    void invokeGetProfileSudoPolicy(profileId).then((value) => {
      if (!active || !value) return;
      setSudoSummary({
        operationCount: value.operations?.length ?? 0,
        runnerEnabled: value.runner !== null,
        managedByOtherProfile: value.managedByOtherProfile ?? null,
      });
    }, () => {
      // Ignore outside Tauri runtime or transient background fetch failures;
      // opening the popover retries both policies explicitly.
    });
    return () => {
      active = false;
    };
  }, [profileId]);

  useEffect(() => {
    if (!profileId) {
      setSandboxPolicy(null);
      return;
    }
    if (!profileSandboxMode) {
      setSandboxPolicy(null);
    } else {
      setSandboxPolicy((prev) =>
        prev && prev.mode === profileSandboxMode
          ? prev
          : { mode: profileSandboxMode, workspace: '' },
      );
    }
  }, [profileId, profileSandboxMode]);

  useEffect(() => {
    if (!profileId || !refreshRequest || refreshRequest.profileId !== profileId) return;
    let active = true;
    setLoading(true);
    void Promise.allSettled([
      invokeGetProfileSandbox(profileId),
      invokeGetProfileSudoPolicy(profileId),
    ]).then(([sandboxResult, sudoResult]) => {
      if (!active) return;
      if (sandboxResult.status === 'fulfilled' && sandboxResult.value) {
        setSandboxPolicy(sandboxResult.value.policy ?? null);
      }
      if (sudoResult.status === 'fulfilled' && sudoResult.value) {
        setSudoSummary({
          operationCount: sudoResult.value.operations?.length ?? 0,
          runnerEnabled: sudoResult.value.runner !== null,
          managedByOtherProfile: sudoResult.value.managedByOtherProfile ?? null,
        });
      }
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [profileId, refreshRequest]);

  const refresh = useCallback(() => {
    if (!profileId) return;
    setRefreshRequest((prev) => ({
      profileId,
      tick: (prev && prev.profileId === profileId ? prev.tick : 0) + 1,
    }));
  }, [profileId]);

  const openSandboxDialog = useCallback(() => {
    setSandboxOpen(true);
  }, []);

  const openSudoDialog = useCallback(() => {
    setSudoOpen(true);
  }, []);

  const handleSandboxSaved = useCallback((policy: SandboxPolicy | null) => {
    setSandboxPolicy(policy);
  }, []);

  const isSudoDraftLock = Boolean(sudoSummary && sudoSummary.operationCount > 0 && !sudoSummary.runnerEnabled);
  const isSudoRunnerEmpty = Boolean(sudoSummary && sudoSummary.runnerEnabled && sudoSummary.operationCount === 0);
  const isSudoRunnerActive = Boolean(sudoSummary && sudoSummary.runnerEnabled && sudoSummary.operationCount > 0);
  const managedByOtherProfile = sudoSummary?.managedByOtherProfile ?? null;
  const lockedOnlyByOtherProfile = !isSudoDraftLock && !isSudoRunnerEmpty && !isSudoRunnerActive && Boolean(managedByOtherProfile);
  const managingProfile = profile && lockedOnlyByOtherProfile && options?.profiles
    ? options.profiles.find((candidate) =>
        candidate.id !== profile.id
        && candidate.name === managedByOtherProfile
        && candidate.host.toLowerCase() === profile.host.toLowerCase(),
      )
    : undefined;
  const sudoDialogProfileId = managingProfile?.id ?? profile?.id ?? '';

  const handleSudoSaved = useCallback((summary: SudoPolicySummary) => {
    if (profileId && sudoDialogProfileId === profileId) {
      setSudoSummary(summary);
    } else if (profileId) {
      setRefreshRequest((prev) => ({
        profileId,
        tick: (prev && prev.profileId === profileId ? prev.tick : 0) + 1,
      }));
    }
  }, [profileId, sudoDialogProfileId]);

  if (!profile) return null;

  const isRootUser = profile.username.trim().toLowerCase() === 'root';
  const activeMode = sandboxPolicy?.mode ?? profile.sandboxMode;
  const isSudoBlocked = isSudoDraftLock || isSudoRunnerEmpty || lockedOnlyByOtherProfile;
  const isSandboxGloballyBlocked = Boolean(activeMode && aiSettingsInitialized && !globalSandboxEnabled);
  const sudoBlockedHint = lockedOnlyByOtherProfile && managedByOtherProfile
    ? t('connection.security.sudoOtherProfileHint', { profile: managedByOtherProfile })
    : isSudoRunnerEmpty
      ? t('connection.security.sudoRunnerEmptyHint')
      : isRootUser
        ? t('connection.security.sudoRootBlockingHint')
        : t('connection.security.sudoDraftBlockingHint');

  return {
    profile,
    sandboxPolicy,
    sudoSummary,
    loading,
    sandboxOpen,
    setSandboxOpen,
    sudoOpen,
    setSudoOpen,
    sudoDialogProfileId,
    isRootUser,
    activeMode,
    isSudoRunnerActive,
    isSudoBlocked,
    isSandboxGloballyBlocked,
    sudoBlockedHint,
    refresh,
    openSandboxDialog,
    openSudoDialog,
    handleSandboxSaved,
    handleSudoSaved,
  };
}

export interface RemoteHostSecurityNoticeProps {
  readonly security: RemoteHostSecurityState | null;
  readonly disabled?: boolean;
  readonly onOpenAiSettings?: () => void;
}

export function RemoteHostSecurityNotice({
  security,
  disabled = false,
  onOpenAiSettings,
}: RemoteHostSecurityNoticeProps): React.ReactNode {
  const { t } = useI18n();
  if (!security || (!security.isSudoBlocked && !security.isSandboxGloballyBlocked)) {
    return null;
  }

  const message = security.isSudoBlocked
    ? security.sudoBlockedHint
    : t('connection.security.sandboxGlobalDisabledHint');
  const action = security.isSudoBlocked
    ? {
        label: t('connection.sudo.manage'),
        disabled,
        onClick: security.openSudoDialog,
      }
    : onOpenAiSettings
      ? {
          label: t('ai.workspace.status.openSettings'),
          disabled: false,
          onClick: onOpenAiSettings,
        }
      : {
          label: t('connection.sandbox.manage'),
          disabled,
          onClick: security.openSandboxDialog,
        };

  return (
    <Alert
      variant="warning"
      size="sm"
      role="status"
      data-slot="remote-security-blocked-notice"
      className="[--alert-icon-inset:--spacing(1)]"
    >
      <TriangleAlertIcon aria-hidden="true" />
      <AlertDescription className={AI_NOTICE_ACTION_ROW_CLASS}>
        <span className={cn(AI_NOTICE_COPY_CLASS, AI_NOTICE_COPY_WITH_ACTION_CLASS)}>{message}</span>
        <AiNoticeAction disabled={action.disabled} onClick={action.onClick}>
          {action.label}
        </AiNoticeAction>
      </AlertDescription>
    </Alert>
  );
}

export interface RemoteHostSecurityPopoverProps {
  readonly profile: ConnectionProfile;
  readonly disabled: boolean;
  readonly security?: RemoteHostSecurityState | null;
}

export function RemoteHostSecurityPopover({
  profile,
  disabled,
  security: controlledSecurity,
}: RemoteHostSecurityPopoverProps) {
  const { t } = useI18n();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const internalSecurity = useRemoteHostSecurity(controlledSecurity === undefined ? profile : null);
  const security = controlledSecurity ?? internalSecurity;

  useEffect(() => {
    setPopoverOpen(false);
  }, [profile.id]);

  const refresh = security?.refresh;
  useEffect(() => {
    if (!popoverOpen || !refresh) return;
    refresh();
  }, [popoverOpen, refresh]);

  if (!security) return null;

  const {
    sandboxPolicy,
    sudoSummary,
    loading,
    sandboxOpen,
    setSandboxOpen,
    sudoOpen,
    setSudoOpen,
    sudoDialogProfileId,
    isRootUser,
    activeMode,
    isSudoRunnerActive,
    isSudoBlocked,
    isSandboxGloballyBlocked,
    sudoBlockedHint,
    handleSandboxSaved,
    handleSudoSaved,
  } = security;

  const triggerLabel = isSudoBlocked
    ? t('ai.composer.remoteSecurity.sudoBlocked')
    : isSandboxGloballyBlocked
      ? t('ai.composer.remoteSecurity.sandboxGlobalOff')
      : isSudoRunnerActive
        ? t('ai.composer.remoteSecurity.runnerOnly')
        : activeMode
          ? t(`connection.sandbox.badge.${activeMode}`)
          : t('ai.composer.remoteSandbox.off');
  const triggerTooltip = isSudoBlocked
    ? sudoBlockedHint
    : isSandboxGloballyBlocked
      ? t('ai.composer.remoteSecurity.sandboxGlobalOffTooltip')
      : isSudoRunnerActive
        ? t('ai.composer.remoteSecurity.runnerOnlyTooltip')
        : t(
          activeMode
            ? 'ai.composer.remoteSandbox.activeTooltip'
            : 'ai.composer.remoteSandbox.offTooltip',
        );
  const hostDisplay = profile.host.includes(':') ? `[${profile.host}]` : profile.host;

  return (
    <>
      <Popover open={popoverOpen} onOpenChange={(next) => { if (!disabled) setPopoverOpen(next); }}>
        <AiControlTooltip
          controlDisabled={disabled}
          menuOpen={popoverOpen}
          label={triggerTooltip}
        >
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="ai-sandbox-trigger h-7 shrink-0 gap-1 px-[7px]"
                disabled={disabled}
                aria-label={triggerLabel}
                data-slot="ai-composer-remote-sandbox-trigger"
              />
            }
          >
            {isSudoBlocked || isSandboxGloballyBlocked
              ? <ShieldAlertIcon data-icon="inline-start" className="text-amber-600 dark:text-amber-400" strokeWidth={1.75} />
              : isSudoRunnerActive
                ? <KeyRound data-icon="inline-start" className="text-sky-600 dark:text-sky-400" strokeWidth={1.75} />
                : activeMode
                  ? <ShieldCheckIcon data-icon="inline-start" className="text-emerald-600 dark:text-emerald-400" strokeWidth={1.75} />
                  : <ShieldOffIcon data-icon="inline-start" className="text-muted-foreground" strokeWidth={1.75} />}
            <span className="ai-sandbox-trigger-label truncate">{triggerLabel}</span>
          </PopoverTrigger>
        </AiControlTooltip>

        <PopoverContent
          side="top"
          align="start"
          sideOffset={8}
          className="ai-remote-security-popover w-[296px] max-w-[calc(100vw-16px)] gap-0 overflow-hidden p-0"
        >
          <PopoverHeader className="gap-0.5 px-3 pt-2.5 pb-2">
            <PopoverTitle className="text-xs font-medium leading-4 text-foreground">
              {t('connection.form.tab.agentSecurity')}
            </PopoverTitle>
            <PopoverDescription className="truncate font-mono text-[11px] leading-4">
              {profile.username}@{hostDisplay}:{profile.port}
            </PopoverDescription>
          </PopoverHeader>

          <Separator className="opacity-70" />

          <div className="flex flex-col gap-0.5 p-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ai-remote-security-row group/row h-auto min-h-9 w-full min-w-0 cursor-default justify-between gap-1.5 px-2 py-1.5 text-left font-normal whitespace-normal focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-hidden"
              aria-label={t('connection.sandbox.manage')}
              data-slot="remote-security-sandbox-row"
              onClick={() => {
                setPopoverOpen(false);
                setSandboxOpen(true);
              }}
            >
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex min-w-0 items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1 text-[13px] font-medium leading-4 text-foreground">
                    {isSandboxGloballyBlocked ? (
                      <ShieldAlertIcon
                        aria-hidden="true"
                        className="shrink-0 text-amber-600 dark:text-amber-400"
                        strokeWidth={1.75}
                      />
                    ) : activeMode ? (
                      <ShieldCheckIcon
                        aria-hidden="true"
                        className="shrink-0 text-emerald-600 dark:text-emerald-400"
                        strokeWidth={1.75}
                      />
                    ) : (
                      <ShieldOffIcon
                        aria-hidden="true"
                        className="shrink-0 text-muted-foreground"
                        strokeWidth={1.75}
                      />
                    )}
                    <span className="truncate">{t('connection.security.sandboxTitle')}</span>
                  </span>
                  <Badge
                    variant="secondary"
                    size="sm"
                    className={cn(
                      'shrink-0',
                      isSandboxGloballyBlocked
                        ? BADGE_TONES.amber
                        : activeMode
                          ? BADGE_TONES.emerald
                          : BADGE_TONES.neutral,
                    )}
                  >
                    {activeMode
                      ? t(`connection.sandbox.badge.${activeMode}`)
                      : t('connection.security.status.disabled')}
                  </Badge>
                </span>
                {sandboxPolicy?.workspace && (
                  <code className="truncate pl-[18px] font-mono text-[11px] leading-4 text-muted-foreground">
                    {sandboxPolicy.workspace}
                  </code>
                )}
                {isSandboxGloballyBlocked && (
                  <span className="flex flex-col gap-1 pl-[18px] pt-0.5">
                    <Badge variant="secondary" size="sm" className={cn('self-start', BADGE_TONES.amber)}>
                      {t('connection.security.sandboxGlobalDisabledBadge')}
                    </Badge>
                    <span className="text-[11px] leading-4 text-muted-foreground">
                      {t('connection.security.sandboxGlobalDisabledHint')}
                    </span>
                  </span>
                )}
              </span>
              <ChevronRightIcon
                aria-hidden="true"
                className="shrink-0 text-muted-foreground/60 transition-colors group-hover/row:text-foreground"
              />
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ai-remote-security-row group/row h-auto min-h-9 w-full min-w-0 cursor-default justify-between gap-1.5 px-2 py-1.5 text-left font-normal whitespace-normal focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-hidden"
              aria-label={t('connection.sudo.manage')}
              data-slot="remote-security-sudo-row"
              onClick={() => {
                setPopoverOpen(false);
                setSudoOpen(true);
              }}
            >
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex min-w-0 items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1 text-[13px] font-medium leading-4 text-foreground">
                    <KeyRound
                      aria-hidden="true"
                      className={cn(
                        'shrink-0',
                        isSudoBlocked
                          ? 'text-amber-600 dark:text-amber-400'
                          : isSudoRunnerActive
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-muted-foreground',
                      )}
                      strokeWidth={1.75}
                    />
                    <span className="truncate">{t('connection.security.sudoTitle')}</span>
                  </span>
                  {loading && !sudoSummary ? (
                    <Badge variant="secondary" size="sm" className={cn('shrink-0', BADGE_TONES.neutral)}>
                      {t('common.loading')}
                    </Badge>
                  ) : sudoSummary && sudoSummary.operationCount > 0 ? (
                    <Badge
                      variant="secondary"
                      size="sm"
                      className={cn('shrink-0', isSudoBlocked ? BADGE_TONES.amber : BADGE_TONES.emerald)}
                    >
                      {t('connection.security.sudoCount', { count: sudoSummary.operationCount })}
                    </Badge>
                  ) : isSudoBlocked ? (
                    <Badge variant="secondary" size="sm" className={cn('shrink-0', BADGE_TONES.amber)}>
                      {t('connection.security.status.blockingTools')}
                    </Badge>
                  ) : isRootUser ? (
                    <Badge variant="secondary" size="sm" className={cn('shrink-0', BADGE_TONES.neutral)}>
                      {t('connection.security.status.rootNotNeeded')}
                    </Badge>
                  ) : (
                    <Badge variant="secondary" size="sm" className={cn('shrink-0', BADGE_TONES.neutral)}>
                      {t('connection.security.status.notConfigured')}
                    </Badge>
                  )}
                </span>
                {isSudoRunnerActive && (
                  <span className="flex pl-[18px] pt-0.5">
                    <Badge variant="secondary" size="sm" className={BADGE_TONES.sky}>
                      {t('connection.security.sudoRunnerBadge')}
                    </Badge>
                  </span>
                )}
                {isSudoBlocked && (
                  <span className="flex flex-col gap-1 pl-[18px] pt-0.5">
                    {sudoSummary && sudoSummary.operationCount > 0 && (
                      <Badge variant="secondary" size="sm" className={cn('self-start', BADGE_TONES.amber)}>
                        {t('connection.security.status.blockingTools')}
                      </Badge>
                    )}
                    <span className="text-[11px] leading-4 text-muted-foreground">
                      {sudoBlockedHint}
                    </span>
                  </span>
                )}
              </span>
              <ChevronRightIcon
                aria-hidden="true"
                className="shrink-0 text-muted-foreground/60 transition-colors group-hover/row:text-foreground"
              />
            </Button>
          </div>
        </PopoverContent>
      </Popover>

      <ConnectionSandboxDialog
        key={`sandbox-${profile.id}`}
        profileId={profile.id}
        open={sandboxOpen}
        onOpenChange={setSandboxOpen}
        renderTrigger={false}
        onSaved={handleSandboxSaved}
      />

      <ConnectionSudoPolicyDialog
        key={`sudo-${sudoDialogProfileId}`}
        profileId={sudoDialogProfileId}
        open={sudoOpen}
        onOpenChange={setSudoOpen}
        renderTrigger={false}
        onSaved={handleSudoSaved}
      />
    </>
  );
}
