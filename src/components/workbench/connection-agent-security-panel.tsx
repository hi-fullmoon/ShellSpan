import { useEffect, useState } from 'react';
import { InfoIcon, KeyRound, ShieldCheckIcon, TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useI18n } from '@/hooks/useI18n';
import { invokeGetProfileSandbox, invokeGetProfileSudoPolicy } from '@/lib/ipc/tauri';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import type { SandboxMode, SandboxPolicy } from '@/types';
import { ConnectionSandboxDialog } from './connection-sandbox-dialog';
import { ConnectionSudoPolicyDialog, type SudoPolicySummary } from './connection-sudo-policy-dialog';

export interface ConnectionAgentSecurityPanelProps {
  profileId: string;
  username: string;
  initialSandboxMode?: SandboxMode;
  hasUnsavedConnectionChanges: boolean;
  savingConnection: boolean;
  onSaveConnection: () => void;
}

type SandboxLoadState =
  | { status: 'loading'; policy: SandboxPolicy | null }
  | { status: 'ready'; policy: SandboxPolicy | null }
  | { status: 'error'; policy: SandboxPolicy | null };

type SudoLoadState =
  | { status: 'loading'; summary: SudoPolicySummary | null }
  | { status: 'ready'; summary: SudoPolicySummary }
  | { status: 'error'; summary: SudoPolicySummary | null };

export function ConnectionAgentSecurityPanel({
  profileId,
  username,
  initialSandboxMode,
  hasUnsavedConnectionChanges,
  savingConnection,
  onSaveConnection,
}: ConnectionAgentSecurityPanelProps) {
  const { t } = useI18n();
  const [reloadVersion, setReloadVersion] = useState(0);
  const [sandboxState, setSandboxState] = useState<SandboxLoadState>(() => ({
    status: 'loading',
    policy: initialSandboxMode ? { mode: initialSandboxMode, workspace: '' } : null,
  }));
  const [sudoState, setSudoState] = useState<SudoLoadState>({
    status: 'loading',
    summary: null,
  });
  const aiSettingsInitialized = useAiSettingsStore((state) => state.initialized);
  const globalSandboxEnabled = useAiSettingsStore((state) => state.agentSandboxEnabled);

  useEffect(() => {
    let active = true;
    setSandboxState((prev) => ({
      status: 'loading',
      policy: prev.policy ?? (initialSandboxMode ? { mode: initialSandboxMode, workspace: '' } : null),
    }));
    setSudoState((prev) => ({
      status: 'loading',
      summary: prev.summary,
    }));

    void Promise.allSettled([
      invokeGetProfileSandbox(profileId),
      invokeGetProfileSudoPolicy(profileId),
    ]).then(([sandboxResult, sudoResult]) => {
      if (!active) return;

      if (sandboxResult.status === 'fulfilled') {
        setSandboxState({ status: 'ready', policy: sandboxResult.value.policy });
      } else {
        setSandboxState({
          status: 'error',
          policy: initialSandboxMode ? { mode: initialSandboxMode, workspace: '' } : null,
        });
      }

      if (sudoResult.status === 'fulfilled') {
        setSudoState({
          status: 'ready',
          summary: {
            operationCount: sudoResult.value.operations.length,
            runnerEnabled: sudoResult.value.runner !== null,
            managedByOtherProfile: sudoResult.value.managedByOtherProfile ?? null,
          },
        });
      } else {
        setSudoState({ status: 'error', summary: null });
      }
    });

    return () => {
      active = false;
    };
  }, [initialSandboxMode, profileId, reloadVersion]);

  const isRootUser = username.trim().toLowerCase() === 'root';
  const activeSandboxPolicy = sandboxState.policy;
  const activeSudoSummary = sudoState.summary;
  const isSandboxGloballyBlocked = Boolean(activeSandboxPolicy && aiSettingsInitialized && !globalSandboxEnabled);
  const isSudoDraftLock = Boolean(
    activeSudoSummary && activeSudoSummary.operationCount > 0 && !activeSudoSummary.runnerEnabled,
  );
  const isSudoRunnerEmpty = Boolean(
    activeSudoSummary && activeSudoSummary.runnerEnabled && activeSudoSummary.operationCount === 0,
  );
  const isSudoRunnerActive = Boolean(
    activeSudoSummary && activeSudoSummary.runnerEnabled && activeSudoSummary.operationCount > 0,
  );
  const managedByOtherProfile = activeSudoSummary?.managedByOtherProfile ?? null;
  const isSudoBlocked = isSudoDraftLock || isSudoRunnerEmpty || (!isSudoRunnerActive && Boolean(managedByOtherProfile));
  const sudoBlockedHint = managedByOtherProfile
    ? t('connection.security.sudoOtherProfileHint', { profile: managedByOtherProfile })
    : isSudoRunnerEmpty
      ? t('connection.security.sudoRunnerEmptyHint')
      : isRootUser
        ? t('connection.security.sudoRootBlockingHint')
        : t('connection.security.sudoDraftBlockingHint');

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">{t('connection.security.intro')}</p>

      {hasUnsavedConnectionChanges && (
        <Alert variant="warning" size="sm" data-testid="connection-security-unsaved-alert">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription className="flex flex-col gap-2">
            <span>{t('connection.security.unsavedChangesHint')}</span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="self-start"
              disabled={savingConnection}
              onClick={onSaveConnection}
            >
              {t('connection.security.saveConnectionFirst')}
            </Button>
          </AlertDescription>
        </Alert>
      )}

      <Card size="sm" radius="compact" variant="outline" data-testid="connection-security-sandbox-card">
        <CardHeader>
          <CardTitle className="flex items-center gap-1">
            <ShieldCheckIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{t('connection.security.sandboxTitle')}</span>
          </CardTitle>
          <CardDescription className="flex flex-wrap items-center gap-1 pt-0.5">
            {activeSandboxPolicy ? (
              <>
                <Badge
                  variant="secondary"
                  size="sm"
                  className={isSandboxGloballyBlocked ? BADGE_TONES.amber : BADGE_TONES.emerald}
                >
                  {t(`connection.sandbox.badge.${activeSandboxPolicy.mode}`)}
                </Badge>
                {isSandboxGloballyBlocked && (
                  <Badge variant="secondary" size="sm" className={BADGE_TONES.amber}>
                    {t('connection.security.sandboxGlobalDisabledBadge')}
                  </Badge>
                )}
              </>
            ) : sandboxState.status === 'loading' ? (
              <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                {t('common.loading')}
              </Badge>
            ) : (
              <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                {t('connection.security.status.disabled')}
              </Badge>
            )}
          </CardDescription>
          <CardAction>
            <ConnectionSandboxDialog
              key={profileId}
              profileId={profileId}
              disabled={hasUnsavedConnectionChanges}
              triggerLabel={t('connection.security.configure')}
              triggerAriaLabel={t('connection.sandbox.manage')}
              triggerClassName="shrink-0"
              onSaved={(policy) => setSandboxState({ status: 'ready', policy })}
            />
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-xs text-muted-foreground">
          <p>{t('connection.security.sandboxSummary')}</p>
          {activeSandboxPolicy?.workspace && (
            <div className="flex min-w-0 items-center gap-1 rounded-md border border-app-border bg-muted/40 px-2 py-1.5">
              <span className="shrink-0 text-muted-foreground">{t('connection.security.workspaceLabel')}</span>
              <code className="min-w-0 truncate font-mono text-[11px] text-foreground">
                {activeSandboxPolicy.workspace}
              </code>
            </div>
          )}
          {isSandboxGloballyBlocked && (
            <Alert variant="warning" size="sm" role="alert" data-testid="connection-security-sandbox-global-off-alert">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>{t('connection.security.sandboxGlobalDisabledHint')}</AlertDescription>
            </Alert>
          )}
          {sandboxState.status === 'error' && (
            <div className="flex items-center justify-between gap-2 text-destructive">
              <span>{t('connection.sandbox.loadFailed')}</span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setReloadVersion((value) => value + 1)}
              >
                {t('common.retry')}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card size="sm" radius="compact" variant="outline" data-testid="connection-security-sudo-card">
        <CardHeader>
          <CardTitle className="flex items-center gap-1">
            <KeyRound className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{t('connection.security.sudoTitle')}</span>
          </CardTitle>
          <CardDescription className="flex flex-wrap items-center gap-1 pt-0.5">
            {sudoState.status === 'loading' && !activeSudoSummary ? (
              <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                {t('common.loading')}
              </Badge>
            ) : activeSudoSummary && activeSudoSummary.operationCount > 0 ? (
              <Badge
                variant="secondary"
                size="sm"
                className={isSudoBlocked ? BADGE_TONES.amber : BADGE_TONES.emerald}
              >
                {t('connection.security.sudoCount', { count: activeSudoSummary.operationCount })}
              </Badge>
            ) : isSudoBlocked ? (
              <Badge variant="secondary" size="sm" className={BADGE_TONES.amber}>
                {t('connection.security.status.blockingTools')}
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
            {activeSudoSummary?.runnerEnabled && activeSudoSummary.operationCount > 0 && (
              <Badge variant="secondary" size="sm" className={BADGE_TONES.sky}>
                {t('connection.security.sudoRunnerBadge')}
              </Badge>
            )}
            {isSudoBlocked && activeSudoSummary && activeSudoSummary.operationCount > 0 && (
              <Badge variant="secondary" size="sm" className={BADGE_TONES.amber}>
                {t('connection.security.status.blockingTools')}
              </Badge>
            )}
          </CardDescription>
          <CardAction>
            <ConnectionSudoPolicyDialog
              key={profileId}
              profileId={profileId}
              disabled={hasUnsavedConnectionChanges}
              triggerLabel={t('connection.security.manage')}
              triggerAriaLabel={t('connection.sudo.manage')}
              triggerClassName="shrink-0"
              onSaved={(summary) => setSudoState({ status: 'ready', summary })}
            />
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-xs text-muted-foreground">
          <p>{t('connection.security.sudoSummary')}</p>
          {isSudoBlocked && (
            <Alert variant="warning" size="sm" role="alert" data-testid="connection-security-sudo-blocking-alert">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>{sudoBlockedHint}</AlertDescription>
            </Alert>
          )}
          {isRootUser && !isSudoBlocked && (
            <Alert variant="info" size="sm" role="note" data-testid="connection-security-root-hint">
              <InfoIcon aria-hidden="true" />
              <AlertDescription>{t('connection.security.rootAccountHint')}</AlertDescription>
            </Alert>
          )}
          {sudoState.status === 'error' && (
            <div className="flex items-center justify-between gap-2 text-destructive">
              <span>{t('connection.sudo.loadFailed')}</span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setReloadVersion((value) => value + 1)}
              >
                {t('common.retry')}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
