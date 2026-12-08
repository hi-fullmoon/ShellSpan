import { describe, expect, it } from 'vitest';
import { getSftpCodeLanguage } from '../sftp-code-highlight';
import {
  countTextLines,
  countTextMatches,
  formatPrettyJson,
  injectMatchesIntoHighlightedHtml,
  splitHighlightedHtmlByLines,
} from '../sftp-preview-text';

describe('sftp-preview-text', () => {
  it('counts lines accurately including trailing newlines', () => {
    expect(countTextLines('')).toBe(0);
    expect(countTextLines('single')).toBe(1);
    expect(countTextLines('a\nb\nc')).toBe(3);
    expect(countTextLines('a\n')).toBe(2);
  });

  it('supports case-insensitive and case-sensitive match counting', () => {
    expect(countTextMatches('Alpha alpha ALPHA', 'alpha', false)).toBe(3);
    expect(countTextMatches('Alpha alpha ALPHA', 'alpha', true)).toBe(1);
  });

  it('injects marks inside highlighted HTML without breaking spans or entities', () => {
    const html = '<span class="hljs-keyword">const</span> msg = <span class="hljs-string">&quot;a &amp; b&quot;</span>;';
    const marked = injectMatchesIntoHighlightedHtml(html, 'const msg', 0, false);

    const container = document.createElement('div');
    container.innerHTML = marked;
    expect(container.textContent).toBe('const msg = "a & b";');
    expect(container.querySelector('.hljs-keyword')?.textContent).toBe('const');
    expect(container.querySelector('[data-preview-match="active"]')?.textContent).toBe('const');

    const entityMarked = injectMatchesIntoHighlightedHtml(html, 'a & b', 0, false);
    container.innerHTML = entityMarked;
    expect(container.textContent).toBe('const msg = "a & b";');
    expect(container.querySelector('[data-preview-match="active"]')?.textContent).toBe('a & b');
  });

  it('splits multiline spans cleanly across lines', () => {
    const html = '<span class="hljs-comment">/* line 1\nline 2\n*/</span>\n<span class="hljs-keyword">return</span> 1;';
    const lines = splitHighlightedHtmlByLines(html);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('<span class="hljs-comment">/* line 1</span>');
    expect(lines[1]).toBe('<span class="hljs-comment">line 2</span>');
    expect(lines[2]).toBe('<span class="hljs-comment">*/</span>');
    expect(lines[3]).toBe('<span class="hljs-keyword">return</span> 1;');
  });

  it('formats minified JSON and returns null for already-formatted or invalid JSON', () => {
    expect(formatPrettyJson('{"a":1,"b":[2,3]}')).toBe('{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}');
    expect(formatPrettyJson('{\n  "a": 1\n}')).toBeNull();
    expect(formatPrettyJson('{invalid')).toBeNull();
  });

  it('recognizes full Markdown fence language aliases and tolerates out-of-range numeric entities', () => {
    expect(getSftpCodeLanguage('snippet.typescript')).toBe('typescript');
    expect(getSftpCodeLanguage('snippet.javascript')).toBe('javascript');
    expect(getSftpCodeLanguage('snippet.python')).toBe('python');
    expect(getSftpCodeLanguage('snippet.rust')).toBe('rust');
    expect(getSftpCodeLanguage('snippet.shell')).toBe('bash');
    expect(getSftpCodeLanguage('snippet.dockerfile')).toBe('dockerfile');
    expect(() => injectMatchesIntoHighlightedHtml('bad &#99999999; entity', 'entity', 0, false)).not.toThrow();
  });
});
