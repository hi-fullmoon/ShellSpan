import {
  AlertTriangleIcon,
  BanIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  LoaderCircleIcon,
  XCircleIcon,
} from 'lucide-react';
import { useI18n } from '@/hooks/useI18n';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  CompactDialogBody,
  CompactDialogContent,
  CompactDialogFooter,
  CompactDialogHeader,
} from '@/components/ui/compact-dialog';
import { Dialog } from '@/components/ui/dialog';
import type {
  ConnectionPreflightResult,
  ConnectionPreflightStep,
  ConnectionPreflightStepStatus,
} from '@/types';

interface ConnectionPreflightDialogProps {
  open: boolean;
  result?: ConnectionPreflightResult;
  error?: string;
  checking: boolean;
  onClose: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onTrust: (host: string, port: number, fingerprint?: string) => void;
}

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
  if (status === 'passed') return <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0 text-app-success" />;
  if (status === 'warning') return <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0 text-app-warning" />;
  if (status === 'failed') return <XCircleIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />;
  return <BanIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

function stepBadgeTone(status: ConnectionPreflightStepStatus): string | undefined {
  if (status === 'passed') return BADGE_TONES.emerald;
  if (status === 'warning') return BADGE_TONES.amber;
  if (status === 'failed') return undefined;
  return BADGE_TONES.neutral;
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

  return (
    <li className="grid grid-cols-[auto_1fr_auto] items-start gap-1 rounded-lg border border-app-border p-3">
      <StepIcon status={step.status} />
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">{t(STEP_LABELS[step.id])}</span>
          <Badge
            variant={step.status === 'failed' ? 'destructive' : 'secondary'}
            className={stepBadgeTone(step.status)}
          >
            {t(`connection.preflight.status.${step.status}`)}
          </Badge>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">{step.detail}</p>
        {step.host && (
          <p className="mt-1 font-mono text-[11px] text-muted-foreground">
            {step.host}:{step.port}
          </p>
        )}
        {step.fingerprint && (
          <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">
            {step.fingerprint}
          </p>
        )}
      </div>
      {canTrust && (
        <Button
          size="sm"
          variant="outline"
          disabled={trustDisabled}
          onClick={() => onTrust(step.host!, step.port!, step.fingerprint)}
      >
        {t('connection.preflight.trust')}
        </Button>
      )}
    </li>
  );
}

export function ConnectionPreflightDialog({
  open,
  result,
  error,
  checking,
  onClose,
  onCancel,
  onRetry,
  onTrust,
}: ConnectionPreflightDialogProps): React.JSX.Element {
  const { t } = useI18n();
  const destructive = Boolean(error || result?.status === 'failed');

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <CompactDialogContent>
        <CompactDialogHeader
          title={t('connection.preflight.title')}
          description={t('connection.preflight.description')}
        />

        <CompactDialogBody className="flex flex-col gap-3">
          {checking ? (
            <Alert>
              <LoaderCircleIcon className="animate-spin" />
              <AlertTitle>{t('connection.preflight.checking')}</AlertTitle>
              <AlertDescription>{t('connection.preflight.checkingHint')}</AlertDescription>
            </Alert>
          ) : (
            <Alert variant={destructive ? 'destructive' : 'default'}>
              {destructive ? <XCircleIcon /> : result?.status === 'passed' ? <CheckCircle2Icon /> : <CircleDashedIcon />}
              <AlertTitle>
                {error
                  ? t('connection.preflight.failed')
                  : t(`connection.preflight.result.${result?.status ?? 'cancelled'}`)}
              </AlertTitle>
              <AlertDescription>
                {error ?? t(`connection.preflight.resultHint.${result?.status ?? 'cancelled'}`)}
              </AlertDescription>
            </Alert>
          )}

          {result && (
            <div className="min-h-0">
              <ol className="flex flex-col gap-2">
                {result.steps.map((step) => (
                  <PreflightStepRow key={step.id} step={step} onTrust={onTrust} />
                ))}
              </ol>
              <p className="mt-3 text-[11px] text-muted-foreground">
                {t('connection.preflight.operation')}: {result.operationId}
              </p>
            </div>
          )}
        </CompactDialogBody>

        <CompactDialogFooter>
          {checking ? (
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
