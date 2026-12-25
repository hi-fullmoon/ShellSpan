import { afterEach, describe, expect, it } from 'vitest';
import {
  clearCodeHighlightCacheForTests,
  getCachedCodeBlockHtml,
  HIGHLIGHT_CODE_LIMIT,
  highlightCodeBlockSync,
  resolveCodeHighlightLanguage,
  scheduleCodeBlockHighlight,
} from '../code-highlight';

afterEach(() => {
  clearCodeHighlightCacheForTests();
});

describe('code-highlight', () => {
  it('resolves aliases and caches synchronous highlights', () => {
    expect(resolveCodeHighlightLanguage('vue')).toBe('xml');
    expect(resolveCodeHighlightLanguage('dotenv')).toBe('ini');
    expect(resolveCodeHighlightLanguage('unknown-custom-lang')).toBeNull();

    const code = 'const answer = 42;\n';
    expect(getCachedCodeBlockHtml('javascript', code)).toBeUndefined();
    const html = highlightCodeBlockSync('javascript', code);
    expect(html).toContain('hljs-keyword');
    expect(getCachedCodeBlockHtml('javascript', code)).toBe(html);
  });

  it('highlights large code blocks asynchronously and supports cancellation', async () => {
    const code = Array.from({ length: 160 }, (_, index) => `const value_${index} = ${index};`).join('\n');
    let cancelledResult: string | null | undefined;
    const cancel = scheduleCodeBlockHighlight('typescript', code, (html) => {
      cancelledResult = html;
    });
    cancel();

    const result = await new Promise<string | null>((resolve) => {
      scheduleCodeBlockHighlight('typescript', code, resolve);
    });
    expect(cancelledResult).toBeUndefined();
    expect(result).toContain('hljs-keyword');
    expect(getCachedCodeBlockHtml('typescript', code)).toBe(result);
  });

  it('skips code blocks beyond the highlight byte limit', () => {
    const oversized = 'x'.repeat(HIGHLIGHT_CODE_LIMIT + 1);
    expect(highlightCodeBlockSync('typescript', oversized)).toBeNull();
    let invoked = false;
    scheduleCodeBlockHighlight('typescript', oversized, () => {
      invoked = true;
    });
    expect(invoked).toBe(false);
  });
});
