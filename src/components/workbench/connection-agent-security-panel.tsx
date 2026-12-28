import { useEffect, useState } from 'react';
import { BookmarkIcon, CheckCircle2Icon, InfoIcon, KeyRound, ShieldCheckIcon, TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useI18n } from '@/hooks/useI18n';
import {
  invokeGetProfileSandbox,
  invokeGetProfileSudoPolicy,
  invokeProfileApprovalRuleSummary,
  invokeProfileMemorySummary,
} from '@/lib/ipc/tauri';
import { AGENT_MEMORY_UPDATED_EVENT } from '@/components/ai/workspace/ai-memory-tool-card';
import type { SandboxMode, SandboxPolicy, SshTransportMode } from '@/types';
import type { ProfileApprovalRuleSummary, ProfileMemorySummary } from '@/types/agent-memory';
import {
  AGENT_APPROVAL_RULES_UPDATED_EVENT,
  ConnectionApprovalRulesDialog,
} from './connection-approval-rules-dialog';
import { ConnectionHostMemoryDialog } from './connection-host-memory-dialog';
import { ConnectionSandboxDialog } from './connection-sandbox-dialog';
import { ConnectionSudoPolicyDialog, type SudoPolicySummary } from './connection-sudo-policy-dialog';

export interface ConnectionAgentSecurityPanelProps {
  profileId: string;
  username: string;
  transportMode?: SshTransportMode;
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

type MemoryLoadState =
  | { status: 'loading'; summary: ProfileMemorySummary | null }
  | { status: 'ready'; summary: ProfileMemorySummary }
  | { status: 'error'; summary: ProfileMemorySummary | null };

type ApprovalRulesLoadState =
  | { status: 'loading'; summary: ProfileApprovalRuleSummary | null }
  | { status: 'ready'; summary: ProfileApprovalRuleSummary }
  | { status: 'error'; summary: ProfileApprovalRuleSummary | null };

export function ConnectionAgentSecurityPanel({
  profileId,
  username,
  transportMode = 'builtin',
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
  const [memoryState, setMemoryState] = useState<MemoryLoadState>({
    status: 'loading',
    summary: null,
  });
  const [approvalRulesState, setApprovalRulesState] = useState<ApprovalRulesLoadState>({
    status: 'loading',
    summary: null,
  });

  useEffect(() => {
    const handleUpdated = () => {
      setReloadVersion((value) => value + 1);
    };
    window.addEventListener(AGENT_MEMORY_UPDATED_EVENT, handleUpdated);
    window.addEventListener(AGENT_APPROVAL_RULES_UPDATED_EVENT, handleUpdated);
    return () => {
      window.removeEventListener(AGENT_MEMORY_UPDATED_EVENT, handleUpdated);
      window.removeEventListener(AGENT_APPROVAL_RULES_UPDATED_EVENT, handleUpdated);
    };
  }, []);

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
    setMemoryState((prev) => ({
      status: 'loading',
      summary: prev.summary,
    }));
    setApprovalRulesState((prev) => ({
      status: 'loading',
      summary: prev.summary,
    }));

    void Promise.allSettled([
      invokeGetProfileSandbox(profileId),
      invokeGetProfileSudoPolicy(profileId),
      invokeProfileMemorySummary(profileId),
      invokeProfileApprovalRuleSummary(profileId),
    ]).then(([sandboxResult, sudoResult, memoryResult, approvalRulesResult]) => {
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

      if (memoryResult.status === 'fulfilled') {
        setMemoryState({ status: 'ready', summary: memoryResult.value });
      } else {
        setMemoryState({ status: 'error', summary: null });
      }

      if (approvalRulesResult.status === 'fulfilled') {
        setApprovalRulesState({ status: 'ready', summary: approvalRulesResult.value });
      } else {
        setApprovalRulesState({ status: 'error', summary: null });
      }
    });

    return () => {
      active = false;
    };
  }, [initialSandboxMode, profileId, reloadVersion]);

  const isRootUser = username.trim().toLowerCase() === 'root';
  const isSystemOpenSsh = transportMode === 'systemOpenSsh';
  const activeSandboxPolicy = sandboxState.policy;
  const activeSudoSummary = sudoState.summary;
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
        <Alert variant="warning" surface="soft" size="sm" data-testid="connection-security-unsaved-alert">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription className="flex flex-col gap-2">
            <span>{t('connection.security.unsavedChangesHint')}</span>
            <Button
              type="button"
              size="xs"
              variant="soft"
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
              <Badge variant="secondary" size="sm" className={BADGE_TONES.emerald}>
                {t(`connection.sandbox.badge.${activeSandboxPolicy.mode}`)}
              </Badge>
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
              disabled={hasUnsavedConnectionChanges || isSystemOpenSsh}
              triggerLabel={t('connection.security.configure')}
              triggerAriaLabel={t('connection.sandbox.manage')}
              triggerClassName="shrink-0"
              onSaved={(policy) => setSandboxState({ status: 'ready', policy })}
            />
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-xs text-muted-foreground">
          <p>{t('connection.security.sandboxSummary')}</p>
          {isSystemOpenSsh && (
            <Alert surface="soft" size="sm" data-testid="connection-security-sandbox-openssh-alert">
              <InfoIcon aria-hidden="true" />
              <AlertDescription>{t('connection.security.sandboxSystemOpenSshHint')}</AlertDescription>
            </Alert>
          )}
          {activeSandboxPolicy?.workspace && (
            <div className="flex min-w-0 items-center gap-1 rounded-md border border-app-border bg-muted/40 px-2 py-1.5">
              <span className="shrink-0 text-muted-foreground">{t('connection.security.workspaceLabel')}</span>
              <code className="min-w-0 truncate font-mono text-[11px] text-foreground">
                {activeSandboxPolicy.workspace}
              </code>
            </div>
          )}
          {sandboxState.status === 'error' && (
            <div className="flex items-center justify-between gap-2 text-destructive">
              <span>{t('connection.sandbox.loadFailed')}</span>
              <Button
                type="button"
                size="xs"
                variant="soft"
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
            <Alert variant="warning" surface="soft" size="sm" role="alert" data-testid="connection-security-sudo-blocking-alert">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>{sudoBlockedHint}</AlertDescription>
            </Alert>
          )}
          {isRootUser && !isSudoBlocked && (
            <Alert variant="info" surface="soft" size="sm" role="note" data-testid="connection-security-root-hint">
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
                variant="soft"
                onClick={() => setReloadVersion((value) => value + 1)}
              >
                {t('common.retry')}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card size="sm" radius="compact" variant="outline" data-testid="connection-security-memory-card">
        <CardHeader>
          <CardTitle className="flex items-center gap-1">
            <BookmarkIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{t('connection.security.memoryTitle')}</span>
          </CardTitle>
          <CardDescription className="flex flex-wrap items-center gap-1 pt-0.5">
            {memoryState.status === 'loading' && !memoryState.summary ? (
              <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                {t('common.loading')}
              </Badge>
            ) : memoryState.summary && (
              memoryState.summary.activeRuleCount > 0
              || memoryState.summary.activeFactCount > 0
              || memoryState.summary.staleCount > 0
              || memoryState.summary.pendingProposalCount > 0
            ) ? (
              <>
                {memoryState.summary.activeRuleCount > 0 && (
                  <Badge variant="secondary" size="sm" className={BADGE_TONES.emerald}>
                    {t('connection.security.memoryRuleCount', { count: memoryState.summary.activeRuleCount })}
                  </Badge>
                )}
                {memoryState.summary.activeFactCount > 0 && (
                  <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                    {t('connection.security.memoryFactCount', { count: memoryState.summary.activeFactCount })}
                  </Badge>
                )}
                {memoryState.summary.pendingProposalCount > 0 && (
                  <Badge variant="secondary" size="sm" className={BADGE_TONES.sky}>
                    {t('connection.security.memoryPendingCount', { count: memoryState.summary.pendingProposalCount })}
                  </Badge>
                )}
                {memoryState.summary.staleCount > 0 && (
                  <Badge variant="secondary" size="sm" className={BADGE_TONES.amber}>
                    {t('connection.security.memoryStaleCount', { count: memoryState.summary.staleCount })}
                  </Badge>
                )}
              </>
            ) : (
              <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                {t('connection.security.memoryEmpty')}
              </Badge>
            )}
          </CardDescription>
          <CardAction>
            <ConnectionHostMemoryDialog
              key={profileId}
              profileId={profileId}
              disabled={hasUnsavedConnectionChanges}
              triggerLabel={t('connection.security.manage')}
              triggerAriaLabel={t('connection.memory.manage')}
              triggerClassName="shrink-0"
              onChanged={(summary) => setMemoryState({ status: 'ready', summary })}
            />
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-xs text-muted-foreground">
          <p>{t('connection.security.memorySummary')}</p>
        </CardContent>
      </Card>

      <Card size="sm" radius="compact" variant="outline" data-testid="connection-security-approval-rules-card">
        <CardHeader>
          <CardTitle className="flex items-center gap-1">
            <CheckCircle2Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{t('connection.security.approvalRulesTitle')}</span>
          </CardTitle>
          <CardDescription className="flex flex-wrap items-center gap-1 pt-0.5">
            {approvalRulesState.status === 'loading' && !approvalRulesState.summary ? (
              <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                {t('common.loading')}
              </Badge>
            ) : approvalRulesState.summary && approvalRulesState.summary.allowedCount > 0 ? (
              <>
                <Badge variant="secondary" size="sm" className={BADGE_TONES.emerald}>
                  {t('connection.security.approvalRulesCount', { count: approvalRulesState.summary.allowedCount })}
                </Badge>
                {approvalRulesState.summary.totalAutoHits > 0 && (
                  <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                    {t('connection.security.approvalRulesAutoHits', { count: approvalRulesState.summary.totalAutoHits })}
                  </Badge>
                )}
              </>
            ) : (
              <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                {t('connection.security.approvalRulesEmpty')}
              </Badge>
            )}
          </CardDescription>
          <CardAction>
            <ConnectionApprovalRulesDialog
              key={profileId}
              profileId={profileId}
              disabled={hasUnsavedConnectionChanges}
              triggerLabel={t('connection.security.manage')}
              triggerAriaLabel={t('connection.approvalRules.manage')}
              triggerClassName="shrink-0"
              onChanged={(summary) => setApprovalRulesState({ status: 'ready', summary })}
            />
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-xs text-muted-foreground">
          <p>{t('connection.security.approvalRulesSummary')}</p>
        </CardContent>
      </Card>
    </div>
  );
}
