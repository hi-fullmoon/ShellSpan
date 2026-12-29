const relativeTimeFormatterCache = new Map<string, Intl.RelativeTimeFormat>();

function getRelativeTimeFormatter(locale: string): Intl.RelativeTimeFormat {
  let formatter = relativeTimeFormatterCache.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' });
    relativeTimeFormatterCache.set(locale, formatter);
  }
  return formatter;
}

/**
 * Format a session timestamp at minute+ granularity so recent rows stay
 * calm ("Just now" under 60s) instead of jumping second-by-second on re-render.
 */
export function formatSessionRelativeTime(
  timestamp: string,
  locale: string,
  justNowLabel: string,
  nowMs: number = Date.now(),
): string {
  const then = Date.parse(timestamp);
  if (!Number.isFinite(then)) return timestamp;
  const elapsedMs = nowMs - then;
  if (elapsedMs < 60_000) return justNowLabel;
  const elapsedSeconds = Math.floor(elapsedMs / 1_000);
  const [value, unit]: [number, Intl.RelativeTimeFormatUnit] = elapsedSeconds < 3_600
    ? [-Math.floor(elapsedSeconds / 60), 'minute']
    : elapsedSeconds < 86_400
      ? [-Math.floor(elapsedSeconds / 3_600), 'hour']
      : [-Math.floor(elapsedSeconds / 86_400), 'day'];
  return getRelativeTimeFormatter(locale).format(value, unit);
}
