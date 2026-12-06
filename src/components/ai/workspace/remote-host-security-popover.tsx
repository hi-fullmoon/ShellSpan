import { useEffect, useState } from 'react';
import { ChevronRightIcon, KeyRound, ShieldAlertIcon, ShieldCheckIcon, ShieldOffIcon } from 'lucide-react';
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

export interface RemoteHostSecurityPopoverProps {
  readonly profile: ConnectionProfile;
  readonly disabled: boolean;
}

export function RemoteHostSecurityPopover({
  profile,
  disabled,
}: RemoteHostSecurityPopoverProps) {
  const { t } = useI18n();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [sandboxOpen, setSandboxOpen] = useState(false);
  const [sudoOpen, setSudoOpen] = useState(false);
  const [sandboxPolicy, setSandboxPolicy] = useState<SandboxPolicy | null>(() =>
    profile.sandboxMode ? { mode: profile.sandboxMode, workspace: '' } : null,
  );
  const [sudoSummary, setSudoSummary] = useState<SudoPolicySummary | null>(null);
  const [loading, setLoading] = useState(false);
  const aiSettingsInitialized = useAiSettingsStore((state) => state.initialized);
  const globalSandboxEnabled = useAiSettingsStore((state) => state.agentSandboxEnabled);

  useEffect(() => {
    setPopoverOpen(false);
    setSandboxOpen(false);
    setSudoOpen(false);
    setSandboxPolicy(profile.sandboxMode ? { mode: profile.sandboxMode, workspace: '' } : null);
    setSudoSummary(null);
    let active = true;
    void invokeGetProfileSudoPolicy(profile.id).then((value) => {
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
  }, [profile.id]);

  useEffect(() => {
    if (!profile.sandboxMode) {
      setSandboxPolicy(null);
    } else {
      setSandboxPolicy((prev) =>
        prev && prev.mode === profile.sandboxMode
          ? prev
          : { mode: profile.sandboxMode!, workspace: '' },
      );
    }
  }, [profile.sandboxMode]);

  useEffect(() => {
    if (!popoverOpen) return;
    let active = true;
    setLoading(true);
    void Promise.allSettled([
      invokeGetProfileSandbox(profile.id),
      invokeGetProfileSudoPolicy(profile.id),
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
  }, [popoverOpen, profile.id]);

  const isRootUser = profile.username.trim().toLowerCase() === 'root';
  const activeMode = sandboxPolicy?.mode ?? profile.sandboxMode;
  const isSudoDraftLock = Boolean(sudoSummary && sudoSummary.operationCount > 0 && !sudoSummary.runnerEnabled);
  const isSudoRunnerEmpty = Boolean(sudoSummary && sudoSummary.runnerEnabled && sudoSummary.operationCount === 0);
  const isSudoRunnerActive = Boolean(sudoSummary && sudoSummary.runnerEnabled && sudoSummary.operationCount > 0);
  const managedByOtherProfile = sudoSummary?.managedByOtherProfile ?? null;
  const isSudoBlocked = isSudoDraftLock || isSudoRunnerEmpty || (!isSudoRunnerActive && Boolean(managedByOtherProfile));
  const isSandboxGloballyBlocked = Boolean(activeMode && aiSettingsInitialized && !globalSandboxEnabled);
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
    ? t('ai.composer.remoteSecurity.sudoBlockedTooltip')
    : isSandboxGloballyBlocked
      ? t('ai.composer.remoteSecurity.sandboxGlobalOffTooltip')
      : isSudoRunnerActive
        ? t('ai.composer.remoteSecurity.runnerOnlyTooltip')
        : t(
          activeMode
            ? 'ai.composer.remoteSandbox.activeTooltip'
            : 'ai.composer.remoteSandbox.offTooltip',
        );
  const sudoBlockedHint = managedByOtherProfile
    ? t('connection.security.sudoOtherProfileHint', { profile: managedByOtherProfile })
    : isSudoRunnerEmpty
      ? t('connection.security.sudoRunnerEmptyHint')
      : isRootUser
        ? t('connection.security.sudoRootBlockingHint')
        : t('connection.security.sudoDraftBlockingHint');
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
        onSaved={(policy) => setSandboxPolicy(policy)}
      />

      <ConnectionSudoPolicyDialog
        key={`sudo-${profile.id}`}
        profileId={profile.id}
        open={sudoOpen}
        onOpenChange={setSudoOpen}
        renderTrigger={false}
        onSaved={(summary) => setSudoSummary(summary)}
      />
    </>
  );
}
