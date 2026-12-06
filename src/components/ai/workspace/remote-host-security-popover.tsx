import { useEffect, useState } from 'react';
import { KeyRound, ShieldCheckIcon, ShieldOffIcon } from 'lucide-react';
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
import { AiControlTooltip } from '../ai-control-tooltip';
import { ConnectionSandboxDialog } from '@/components/workbench/connection-sandbox-dialog';
import {
  ConnectionSudoPolicyDialog,
  type SudoPolicySummary,
} from '@/components/workbench/connection-sudo-policy-dialog';
import { useI18n } from '@/hooks/useI18n';
import { invokeGetProfileSandbox, invokeGetProfileSudoPolicy } from '@/lib/ipc/tauri';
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

  useEffect(() => {
    setPopoverOpen(false);
    setSandboxOpen(false);
    setSudoOpen(false);
    setSandboxPolicy(profile.sandboxMode ? { mode: profile.sandboxMode, workspace: '' } : null);
    setSudoSummary(null);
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
  const triggerLabel = activeMode
    ? t(`connection.sandbox.badge.${activeMode}`)
    : t('ai.composer.remoteSandbox.off');
  const hostDisplay = profile.host.includes(':') ? `[${profile.host}]` : profile.host;

  return (
    <>
      <Popover open={popoverOpen} onOpenChange={(next) => { if (!disabled) setPopoverOpen(next); }}>
        <AiControlTooltip
          controlDisabled={disabled}
          label={t(
            activeMode
              ? 'ai.composer.remoteSandbox.activeTooltip'
              : 'ai.composer.remoteSandbox.offTooltip',
          )}
        >
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="h-7 shrink-0 gap-1 px-[7px]"
                disabled={disabled}
                aria-label={triggerLabel}
                data-slot="ai-composer-remote-sandbox-trigger"
              />
            }
          >
            {activeMode
              ? <ShieldCheckIcon data-icon="inline-start" className="text-emerald-600 dark:text-emerald-400" strokeWidth={1.75} />
              : <ShieldOffIcon data-icon="inline-start" className="text-muted-foreground" strokeWidth={1.75} />}
            <span className="truncate">{triggerLabel}</span>
          </PopoverTrigger>
        </AiControlTooltip>

        <PopoverContent side="top" align="start" className="w-80 gap-2.5 p-3">
          <PopoverHeader>
            <PopoverTitle className="flex items-center gap-1 text-xs font-medium">
              <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
              <span>{t('connection.form.tab.agentSecurity')}</span>
            </PopoverTitle>
            <PopoverDescription className="truncate font-mono text-[11px]">
              {profile.username}@{hostDisplay}:{profile.port}
            </PopoverDescription>
          </PopoverHeader>

          <div className="flex flex-col gap-2">
            <div className="flex items-start justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-2">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-1">
                  <ShieldCheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="text-xs font-medium text-foreground">{t('connection.security.sandboxTitle')}</span>
                  <Badge
                    variant="secondary"
                    size="sm"
                    className={activeMode ? BADGE_TONES.emerald : BADGE_TONES.neutral}
                  >
                    {activeMode
                      ? t(`connection.sandbox.badge.${activeMode}`)
                      : t('connection.security.status.disabled')}
                  </Badge>
                </div>
                {sandboxPolicy?.workspace && (
                  <code className="truncate font-mono text-[11px] text-muted-foreground">
                    {sandboxPolicy.workspace}
                  </code>
                )}
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="shrink-0"
                aria-label={t('connection.sandbox.manage')}
                onClick={() => {
                  setPopoverOpen(false);
                  setSandboxOpen(true);
                }}
              >
                {t('connection.security.configure')}
              </Button>
            </div>

            <div className="flex items-start justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-2">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-1">
                  <KeyRound aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="text-xs font-medium text-foreground">{t('connection.security.sudoTitle')}</span>
                  {loading && !sudoSummary ? (
                    <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                      {t('common.loading')}
                    </Badge>
                  ) : sudoSummary && sudoSummary.operationCount > 0 ? (
                    <Badge variant="secondary" size="sm" className={BADGE_TONES.emerald}>
                      {t('connection.security.sudoCount', { count: sudoSummary.operationCount })}
                    </Badge>
                  ) : isRootUser ? (
                    <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                      {t('connection.security.status.rootNotNeeded')}
                    </Badge>
                  ) : (
                    <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                      {t('connection.security.status.notConfigured')}
                    </Badge>
                  )}
                  {sudoSummary?.runnerEnabled && (
                    <Badge variant="secondary" size="sm" className={BADGE_TONES.sky}>
                      {t('connection.security.sudoRunnerBadge')}
                    </Badge>
                  )}
                </div>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="shrink-0"
                aria-label={t('connection.sudo.manage')}
                onClick={() => {
                  setPopoverOpen(false);
                  setSudoOpen(true);
                }}
              >
                {t('connection.security.manage')}
              </Button>
            </div>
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
