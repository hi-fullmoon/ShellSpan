import { createContext, useContext, useEffect, useState } from 'react';
import { useI18n } from '@/hooks/useI18n';
import type { AiFailureRecovery } from '@/lib/ai/failure-recovery';
import { cn } from '@/lib/utils';
import { AiNoticeAction } from './ai-notice-action';

export const AiFailureRecoveryContext = createContext<{
  recovery: AiFailureRecovery | null;
  busy: boolean;
  onRetry?: (turnId: string) => void;
  onSettings?: () => void;
  onInspectReadOnly?: () => void;
  inspectReadOnlyRemote?: boolean;
} | null>(null);

function useFailureRecoveryState(turnId: string | null, trackCooldown = false) {
  const context = useContext(AiFailureRecoveryContext);
  const [now, setNow] = useState(Date.now);
  const recovery = context?.recovery?.turnId === turnId ? context.recovery : null;
  const isRetry = recovery?.kind === 'retry';
  const retryAt = isRetry ? recovery.retryAt : undefined;
  const [offline, setOffline] = useState(() => (
    typeof navigator !== 'undefined' && navigator.onLine === false
  ));
  useEffect(() => {
    if (!isRetry) return;
    const syncOnline = () => setOffline(typeof navigator !== 'undefined' && navigator.onLine === false);
    syncOnline();
    window.addEventListener('online', syncOnline);
    window.addEventListener('offline', syncOnline);
    return () => {
      window.removeEventListener('online', syncOnline);
      window.removeEventListener('offline', syncOnline);
    };
  }, [isRetry]);
  useEffect(() => {
    if (!trackCooldown) return;
    setNow(Date.now());
    if (retryAt === undefined || retryAt <= Date.now()) return;
    const timer = setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= retryAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [retryAt, trackCooldown]);
  return { context, recovery, now, retryAt, offline };
}

export function AiFailureRecoveryHint({
  turnId,
  className,
}: {
  readonly turnId: string | null;
  readonly className?: string;
}): React.ReactNode {
  const { t } = useI18n();
  const { context, recovery, offline } = useFailureRecoveryState(turnId);
  if (!context || !recovery) return null;
  if (recovery.kind === 'verify' || recovery.kind === 'input') {
    return (
      <div data-ai-recovery-hint="" className={cn('text-xs leading-[18px] text-muted-foreground', className)}>
        {t(recovery.kind === 'verify' ? 'ai.error.recovery.verify' : 'ai.error.recovery.input')}
      </div>
    );
  }
  if (recovery.kind === 'retry' && context.onRetry && offline) {
    return (
      <div data-ai-offline-hint="" data-ai-recovery-hint="" className={cn('text-xs leading-[18px] text-muted-foreground', className)}>
        {t('ai.error.recovery.offline')}
      </div>
    );
  }
  return null;
}

export function AiFailureRecoveryButtons({ turnId }: { readonly turnId: string | null }): React.ReactNode {
  const { t } = useI18n();
  const { context, recovery, now, retryAt, offline } = useFailureRecoveryState(turnId, true);
  if (!context || !recovery) return null;
  if (recovery.kind === 'verify') {
    const showInspect = Boolean(recovery.uncertainEffects) && Boolean(context.onInspectReadOnly);
    if (!showInspect) return null;
    return (
      <AiNoticeAction
        data-ai-inspect-readonly=""
        className="text-xs text-foreground"
        disabled={context.busy}
        aria-busy={context.busy || undefined}
        onClick={context.onInspectReadOnly}
      >
        {t(context.inspectReadOnlyRemote === false
          ? 'ai.error.recovery.inspectReadOnlyLocal'
          : 'ai.error.recovery.inspectReadOnly')}
      </AiNoticeAction>
    );
  }
  if (recovery.kind === 'input') return null;
  if (recovery.kind === 'settings') {
    return context.onSettings && (
      <AiNoticeAction className="text-xs text-foreground" disabled={context.busy} onClick={context.onSettings}>
        {t('ai.error.recovery.settings')}
      </AiNoticeAction>
    );
  }
  if (!context.onRetry) return null;
  const seconds = Math.max(0, Math.ceil(((retryAt ?? 0) - now) / 1000));
  const retryButton = (
    <AiNoticeAction className="text-xs text-foreground" disabled={context.busy || seconds > 0}
      aria-busy={context.busy || undefined} onClick={() => context.onRetry?.(recovery.turnId)}>
      {context.busy
        ? t('ai.error.recovery.retrying')
        : seconds > 0
          ? t('ai.error.recovery.cooldown', { seconds })
          : t(recovery.hasPartialText ? 'ai.error.recovery.continueFromPartial' : 'common.retry')}
    </AiNoticeAction>
  );
  const showSettingsHint = Boolean(recovery.networkFailure && context.onSettings && !offline);
  if (!showSettingsHint) return retryButton;
  return (
    <>
      {retryButton}
      <AiNoticeAction
        data-ai-check-model=""
        className="text-xs text-muted-foreground hover:text-foreground"
        disabled={context.busy}
        onClick={context.onSettings}
      >
        {t('ai.error.recovery.checkModelOrProxy')}
      </AiNoticeAction>
    </>
  );
}

export function AiFailureRecoveryAction({ turnId }: { readonly turnId: string | null }): React.ReactNode {
  return (
    <>
      <AiFailureRecoveryButtons turnId={turnId} />
      <AiFailureRecoveryHint turnId={turnId} />
    </>
  );
}
