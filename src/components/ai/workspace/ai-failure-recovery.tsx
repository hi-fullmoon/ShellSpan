import { createContext, useContext, useEffect, useState } from 'react';
import { useI18n } from '@/hooks/useI18n';
import type { AiFailureRecovery } from '@/lib/ai/failure-recovery';
import { AiNoticeAction } from './ai-notice-action';

export const AiFailureRecoveryContext = createContext<{
  recovery: AiFailureRecovery | null;
  busy: boolean;
  onRetry?: (turnId: string) => void;
  onSettings?: () => void;
  onInspectReadOnly?: () => void;
  inspectReadOnlyRemote?: boolean;
} | null>(null);

export function AiFailureRecoveryAction({ turnId }: { readonly turnId: string | null }): React.ReactNode {
  const context = useContext(AiFailureRecoveryContext);
  const { t } = useI18n();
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
    setNow(Date.now());
    if (retryAt === undefined || retryAt <= Date.now()) return;
    const timer = setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= retryAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [retryAt]);
  if (!context || !recovery) return null;
  if (recovery.kind === 'verify' || recovery.kind === 'input') {
    const showInspect = recovery.kind === 'verify'
      && Boolean(recovery.uncertainEffects)
      && Boolean(context.onInspectReadOnly);
    return (
      <>
        {showInspect && (
          <AiNoticeAction
            data-ai-inspect-readonly=""
            className="text-xs"
            disabled={context.busy}
            aria-busy={context.busy || undefined}
            onClick={context.onInspectReadOnly}
          >
            {t(context.inspectReadOnlyRemote === false
              ? 'ai.error.recovery.inspectReadOnlyLocal'
              : 'ai.error.recovery.inspectReadOnly')}
          </AiNoticeAction>
        )}
        <span className="block basis-full text-muted-foreground">
          {t(recovery.kind === 'verify' ? 'ai.error.recovery.verify' : 'ai.error.recovery.input')}
        </span>
      </>
    );
  }
  if (recovery.kind === 'settings') {
    return context.onSettings && <AiNoticeAction className="text-xs" disabled={context.busy} onClick={context.onSettings}>
      {t('ai.error.recovery.settings')}
    </AiNoticeAction>;
  }
  if (!context.onRetry) return null;
  const seconds = Math.max(0, Math.ceil(((retryAt ?? 0) - now) / 1000));
  const retryButton = (
    <AiNoticeAction className="text-xs" disabled={context.busy || seconds > 0}
      aria-busy={context.busy || undefined} onClick={() => context.onRetry?.(recovery.turnId)}>
      {context.busy
        ? t('ai.error.recovery.retrying')
        : seconds > 0
          ? t('ai.error.recovery.cooldown', { seconds })
          : t(recovery.hasPartialText ? 'ai.error.recovery.continueFromPartial' : 'common.retry')}
    </AiNoticeAction>
  );
  const showSettingsHint = Boolean(recovery.networkFailure && context.onSettings && !offline);
  if (!offline && !showSettingsHint) return retryButton;
  return (
    <>
      {retryButton}
      {showSettingsHint && (
        <AiNoticeAction
          data-ai-check-model=""
          className="text-xs text-muted-foreground hover:text-foreground"
          disabled={context.busy}
          onClick={context.onSettings}
        >
          {t('ai.error.recovery.checkModelOrProxy')}
        </AiNoticeAction>
      )}
      {offline && (
        <span data-ai-offline-hint="" className="block basis-full text-muted-foreground">
          {t('ai.error.recovery.offline')}
        </span>
      )}
    </>
  );
}
