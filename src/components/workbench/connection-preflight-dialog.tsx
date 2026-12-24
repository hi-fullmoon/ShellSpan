import { useEffect, useState } from 'react';
import {
  AlertTriangleIcon,
  BanIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  LoaderCircleIcon,
  XCircleIcon,
} from 'lucide-react';
import { useI18n } from '@/hooks/useI18n';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  CompactDialogBody,
  CompactDialogContent,
  CompactDialogFooter,
  CompactDialogHeader,
} from '@/components/ui/compact-dialog';
import { Dialog } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import type {
  ConnectionPreflightResult,
  ConnectionPreflightStep,
  ConnectionPreflightStepId,
  ConnectionPreflightStepStatus,
} from '@/types';

export interface PreflightEndpoint {
  host: string;
  port: number;
}

interface ConnectionPreflightDialogProps {
  open: boolean;
  result?: ConnectionPreflightResult;
  error?: string;
  checking: boolean;
  useJumpHost?: boolean;
  operationId?: string;
  targetEndpoint?: PreflightEndpoint;
  jumpEndpoint?: PreflightEndpoint;
  onClose: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onTrust: (host: string, port: number, fingerprint?: string) => void;
}

const DIRECT_STEP_IDS: readonly ConnectionPreflightStepId[] = [
  'dns',
  'tcp',
  'hostKey',
  'authentication',
];

const JUMP_HOST_STEP_IDS: readonly ConnectionPreflightStepId[] = [
  'dns',
  'tcp',
  'jumpHostKey',
  'jumpAuthentication',
  'jumpTunnel',
  'hostKey',
  'authentication',
];

const STEP_LABELS = {
  dns: 'connection.preflight.step.dns',
  tcp: 'connection.preflight.step.tcp',
  jumpHostKey: 'connection.preflight.step.jumpHostKey',
  jumpAuthentication: 'connection.preflight.step.jumpAuthentication',
  jumpTunnel: 'connection.preflight.step.jumpTunnel',
  hostKey: 'connection.preflight.step.hostKey',
  authentication: 'connection.preflight.step.authentication',
} as const;

function StepIcon({ status }: { status: ConnectionPreflightStepStatus }): React.JSX.Element {
  if (status === 'passed') return <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-app-success" />;
  if (status === 'warning') return <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 text-app-warning" />;
  if (status === 'failed') return <XCircleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />;
  return <BanIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
}

function stepBadgeTone(status: ConnectionPreflightStepStatus): string | undefined {
  if (status === 'passed') return BADGE_TONES.emerald;
  if (status === 'warning') return BADGE_TONES.amber;
  if (status === 'failed') return undefined;
  return BADGE_TONES.neutral;
}

function resultBadgeTone(status: ConnectionPreflightResult['status']): string | undefined {
  if (status === 'passed') return BADGE_TONES.emerald;
  if (status === 'attention') return BADGE_TONES.amber;
  if (status === 'failed') return undefined;
  return BADGE_TONES.neutral;
}

function formatEndpoint(endpoint?: PreflightEndpoint): string | undefined {
  if (!endpoint?.host) return undefined;
  return `${endpoint.host}:${endpoint.port}`;
}

function expectedEndpointForStep(
  stepId: ConnectionPreflightStepId,
  useJumpHost: boolean,
  targetEndpoint?: PreflightEndpoint,
  jumpEndpoint?: PreflightEndpoint,
): string | undefined {
  if (stepId === 'dns' || stepId === 'tcp') {
    return formatEndpoint(useJumpHost ? jumpEndpoint : targetEndpoint);
  }
  if (stepId === 'jumpHostKey' || stepId === 'jumpAuthentication') {
    return formatEndpoint(jumpEndpoint);
  }
  return formatEndpoint(targetEndpoint);
}

export function PreflightStepRow({
  step,
  onTrust,
  trustDisabled,
}: {
  step: ConnectionPreflightStep;
  onTrust: (host: string, port: number, fingerprint?: string) => void;
  trustDisabled?: boolean;
}): React.JSX.Element {
  const { t } = useI18n();
  const canTrust = step.trustable && step.host && step.port !== undefined;
  const endpoint = step.host && step.port !== undefined ? `${step.host}:${step.port}` : undefined;

  return (
    <li
      className={cn(
        'flex flex-col gap-1 px-3 py-2.5',
        step.status === 'failed' && 'bg-destructive/5',
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="flex shrink-0 items-center gap-1">
            <StepIcon status={step.status} />
            <span className="text-xs leading-5 font-medium text-foreground">
              {t(STEP_LABELS[step.id])}
            </span>
          </span>
          {endpoint && (
            <span className="min-w-0 truncate font-mono text-[11px] leading-5 text-muted-foreground">
              {endpoint}
            </span>
          )}
        </div>
        <Badge
          variant={step.status === 'failed' ? 'destructive' : 'secondary'}
          size="sm"
          className={cn('shrink-0', stepBadgeTone(step.status))}
        >
          {t(`connection.preflight.status.${step.status}`)}
        </Badge>
      </div>
      <p className="pl-4.5 text-xs leading-4 text-muted-foreground">{step.detail}</p>
      {step.fingerprint && (
        <p className="pl-4.5 font-mono text-[11px] leading-4 text-muted-foreground wrap-anywhere">
          {step.fingerprint}
        </p>
      )}
      {canTrust && (
        <div className="pt-1 pl-4.5">
          <Button
            size="sm"
            variant="outline"
            disabled={trustDisabled}
            onClick={() => onTrust(step.host!, step.port!, step.fingerprint)}
          >
            {t('connection.preflight.trust')}
          </Button>
        </div>
      )}
    </li>
  );
}

function PreflightPendingStepRow({
  stepId,
  endpoint,
}: {
  stepId: ConnectionPreflightStepId;
  endpoint?: string;
}): React.JSX.Element {
  const { t } = useI18n();
  const hasFingerprintSlot = stepId === 'hostKey' || stepId === 'jumpHostKey';

  return (
    <li className="flex flex-col gap-1 px-3 py-2.5" data-preflight-step-state="pending">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="flex shrink-0 items-center gap-1">
            <CircleDashedIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/50" />
            <span className="text-xs leading-5 font-medium text-foreground">
              {t(STEP_LABELS[stepId])}
            </span>
          </span>
          {endpoint && (
            <span className="min-w-0 truncate font-mono text-[11px] leading-5 text-muted-foreground">
              {endpoint}
            </span>
          )}
        </div>
        <Badge
          variant="secondary"
          size="sm"
          className={cn('shrink-0', BADGE_TONES.neutral)}
        >
          {t('connection.preflight.status.pending')}
        </Badge>
      </div>
      <div className="flex h-4 items-center pl-4.5">
        <span aria-hidden="true" className="block h-2.5 w-44 max-w-full rounded-full bg-muted" />
      </div>
      {hasFingerprintSlot && (
        <div className="flex h-4 items-center pl-4.5">
          <span aria-hidden="true" className="block h-2.5 w-64 max-w-full rounded-full bg-muted/70" />
        </div>
      )}
    </li>
  );
}

interface PreflightDialogViewState {
  result?: ConnectionPreflightResult;
  error?: string;
  checking: boolean;
  useJumpHost: boolean;
  operationId?: string;
  targetEndpoint?: PreflightEndpoint;
  jumpEndpoint?: PreflightEndpoint;
}

export function ConnectionPreflightDialog({
  open,
  result,
  error,
  checking,
  useJumpHost = false,
  operationId,
  targetEndpoint,
  jumpEndpoint,
  onClose,
  onCancel,
  onRetry,
  onTrust,
}: ConnectionPreflightDialogProps): React.JSX.Element {
  const { t } = useI18n();
  const [lastOpenState, setLastOpenState] = useState<PreflightDialogViewState>(() => ({
    result,
    error,
    checking,
    useJumpHost,
    operationId,
    targetEndpoint,
    jumpEndpoint,
  }));

  useEffect(() => {
    if (open) {
      setLastOpenState({
        result,
        error,
        checking,
        useJumpHost,
        operationId,
        targetEndpoint,
        jumpEndpoint,
      });
    }
  }, [open, result, error, checking, useJumpHost, operationId, targetEndpoint, jumpEndpoint]);

  const view: PreflightDialogViewState = open
    ? { result, error, checking, useJumpHost, operationId, targetEndpoint, jumpEndpoint }
    : lastOpenState;

  const expectedSteps = view.useJumpHost ? JUMP_HOST_STEP_IDS : DIRECT_STEP_IDS;
  const destructive = !view.checking && Boolean(view.error || view.result?.status === 'failed');
  const attention = !view.checking && !destructive && view.result?.status === 'attention';
  const passed = !view.checking && !destructive && view.result?.status === 'passed';
  const displayedOperationId = view.checking
    ? (view.operationId ?? view.result?.operationId)
    : (view.result?.operationId ?? view.operationId);
  const passedCount = view.result
    ? view.result.steps.filter((step) => step.status === 'passed').length
    : 0;
  const showStepList = Boolean(view.result || (view.checking && !view.error));
  const summaryTitle = view.checking
    ? t('connection.preflight.checking')
    : view.error
      ? t('connection.preflight.failed')
      : t(`connection.preflight.result.${view.result?.status ?? 'cancelled'}`);
  const summaryHint = view.checking
    ? t('connection.preflight.checkingHint')
    : (view.error ?? t(`connection.preflight.resultHint.${view.result?.status ?? 'cancelled'}`));

  return (
    <Dialog
      open={open}
      disablePointerDismissal={checking}
      onOpenChange={(nextOpen) => !nextOpen && onClose()}
    >
      <CompactDialogContent>
        <CompactDialogHeader
          title={t('connection.preflight.title')}
          description={t('connection.preflight.description')}
        />

        <CompactDialogBody className="flex-1" aria-busy={view.checking || undefined}>
          <div
            data-slot="preflight-card"
            className="shrink-0 overflow-hidden rounded-lg border border-app-border bg-card"
          >
            <div
              role="status"
              aria-live="polite"
              className={cn(
                'flex items-start justify-between gap-2 px-3 py-2.5',
                view.checking
                  ? 'bg-muted/35 text-foreground'
                  : destructive
                    ? 'bg-destructive/10 text-destructive'
                    : passed
                      ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                      : attention
                        ? 'bg-app-warning/10 text-app-warning'
                        : 'bg-muted/40 text-muted-foreground',
              )}
            >
              <div className="flex min-w-0 items-start gap-1">
                {view.checking ? (
                  <LoaderCircleIcon aria-hidden="true" className="mt-[3px] size-3.5 shrink-0 animate-spin text-primary" />
                ) : destructive ? (
                  <XCircleIcon aria-hidden="true" className="mt-[3px] size-3.5 shrink-0" />
                ) : passed ? (
                  <CheckCircle2Icon aria-hidden="true" className="mt-[3px] size-3.5 shrink-0" />
                ) : attention ? (
                  <AlertTriangleIcon aria-hidden="true" className="mt-[3px] size-3.5 shrink-0" />
                ) : (
                  <CircleDashedIcon aria-hidden="true" className="mt-[3px] size-3.5 shrink-0" />
                )}
                <div className="min-w-0">
                  <p className="text-xs leading-5 font-medium">{summaryTitle}</p>
                  <p className="text-xs leading-4 text-muted-foreground">{summaryHint}</p>
                </div>
              </div>
              {showStepList && (
                <Badge
                  variant={
                    !view.checking && view.result?.status === 'failed'
                      ? 'destructive'
                      : 'secondary'
                  }
                  size="sm"
                  className={cn(
                    'mt-0.5 shrink-0 tabular-nums',
                    view.checking || !view.result
                      ? BADGE_TONES.neutral
                      : resultBadgeTone(view.result.status),
                  )}
                >
                  {view.checking || !view.result
                    ? t('connection.preflight.stepCount', {
                        count: view.result ? view.result.steps.length : expectedSteps.length,
                      })
                    : t('connection.preflight.progress', {
                        passed: passedCount,
                        total: view.result.steps.length,
                      })}
                </Badge>
              )}
            </div>

            {showStepList && (
              <ol
                className={cn(
                  'divide-y divide-app-border/60 border-t border-app-border transition-opacity duration-150',
                  view.checking && view.result && 'opacity-60',
                )}
              >
                {view.result
                  ? view.result.steps.map((step) => (
                      <PreflightStepRow
                        key={step.id}
                        step={step}
                        onTrust={onTrust}
                        trustDisabled={view.checking}
                      />
                    ))
                  : expectedSteps.map((stepId) => (
                      <PreflightPendingStepRow
                        key={stepId}
                        stepId={stepId}
                        endpoint={expectedEndpointForStep(
                          stepId,
                          view.useJumpHost,
                          view.targetEndpoint,
                          view.jumpEndpoint,
                        )}
                      />
                    ))}
              </ol>
            )}
          </div>

          {displayedOperationId && (
            <p className="shrink-0 text-[11px] leading-4 text-muted-foreground">
              {t('connection.preflight.operation')}:{' '}
              <span className="font-mono">{displayedOperationId}</span>
            </p>
          )}
        </CompactDialogBody>

        <CompactDialogFooter>
          {view.checking ? (
            <Button variant="outline" size="sm" onClick={onCancel}>
              {t('common.cancel')}
            </Button>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={onClose}>
                {t('common.close')}
              </Button>
              <Button size="sm" onClick={onRetry}>
                {t('connection.preflight.retry')}
              </Button>
            </>
          )}
        </CompactDialogFooter>
      </CompactDialogContent>
    </Dialog>
  );
}
