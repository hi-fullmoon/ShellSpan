import { useEffect, useRef, useState } from 'react';

const DEFAULT_REFRESH_INTERVAL_MS = 30_000;

/**
 * Provides a stable wall-clock timestamp that refreshes on a coarse interval
 * (and on page visibility restore) so relative labels advance over time
 * without jumping on unrelated re-renders.
 */
export function useRelativeTimeNow(
  enabled = true,
  intervalMs = DEFAULT_REFRESH_INTERVAL_MS,
): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const wasEnabledRef = useRef(enabled);

  useEffect(() => {
    if (!enabled) {
      wasEnabledRef.current = false;
      return;
    }
    if (!wasEnabledRef.current) {
      wasEnabledRef.current = true;
      setNowMs(Date.now());
    }
    const refresh = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      setNowMs(Date.now());
    };
    const timer = window.setInterval(refresh, intervalMs);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', refresh);
    }
    return () => {
      window.clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', refresh);
      }
    };
  }, [enabled, intervalMs]);

  return nowMs;
}
