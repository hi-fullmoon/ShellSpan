import { describe, expect, it } from 'vitest';

import { formatSessionRelativeTime } from '@/lib/ai/session-relative-time';

describe('formatSessionRelativeTime', () => {
  const baseNow = Date.UTC(2026, 11, 29, 10, 0, 0);

  it('returns justNowLabel for timestamps under 60 seconds or slightly ahead of nowMs', () => {
    expect(formatSessionRelativeTime(new Date(baseNow + 5_000).toISOString(), 'zh-CN', '刚刚', baseNow)).toBe('刚刚');
    expect(formatSessionRelativeTime(new Date(baseNow).toISOString(), 'zh-CN', '刚刚', baseNow)).toBe('刚刚');
    expect(formatSessionRelativeTime(new Date(baseNow - 20_000).toISOString(), 'zh-CN', '刚刚', baseNow)).toBe('刚刚');
    expect(formatSessionRelativeTime(new Date(baseNow - 59_999).toISOString(), 'en-US', 'Just now', baseNow)).toBe('Just now');
  });

  it('formats minute, hour, and day thresholds without rounding up across unit boundaries', () => {
    const zh = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto', style: 'narrow' });
    expect(formatSessionRelativeTime(new Date(baseNow - 60_000).toISOString(), 'zh-CN', '刚刚', baseNow))
      .toBe(zh.format(-1, 'minute'));
    expect(formatSessionRelativeTime(new Date(baseNow - 3_599_000).toISOString(), 'zh-CN', '刚刚', baseNow))
      .toBe(zh.format(-59, 'minute'));
    expect(formatSessionRelativeTime(new Date(baseNow - 3_600_000).toISOString(), 'zh-CN', '刚刚', baseNow))
      .toBe(zh.format(-1, 'hour'));
    expect(formatSessionRelativeTime(new Date(baseNow - 86_399_000).toISOString(), 'zh-CN', '刚刚', baseNow))
      .toBe(zh.format(-23, 'hour'));
    expect(formatSessionRelativeTime(new Date(baseNow - 86_400_000).toISOString(), 'zh-CN', '刚刚', baseNow))
      .toBe(zh.format(-1, 'day'));
  });

  it('returns the raw string when the timestamp cannot be parsed', () => {
    expect(formatSessionRelativeTime('not-a-timestamp', 'en-US', 'Just now', baseNow)).toBe('not-a-timestamp');
  });
});
