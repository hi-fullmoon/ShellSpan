import { describe, expect, it } from 'vitest';
import { getSftpCodeLanguage } from '../sftp-code-highlight';
import {
  buildTextLineMatchIndex,
  countTextLines,
  countTextMatches,
  estimateMaxLineColumns,
  findTextMatchRanges,
  formatPrettyJson,
  injectLineMatchesIntoHighlightedHtml,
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

  it('indexes match ranges by line and injects per-line marks without re-scanning the whole file', () => {
    const content = 'const a = 1;\nconst b = "x & y";\nconst c = a + b;';
    const lines = content.split('\n');
    const ranges = findTextMatchRanges(content, 'const', false);
    const index = buildTextLineMatchIndex(lines, ranges);

    expect(index.matchLines).toEqual([0, 1, 2]);
    expect(index.segmentsByLine.get(1)).toEqual([
      { start: 0, end: 5, matchIndex: 1, isMatchStart: true },
    ]);

    const lineHtml = '<span class="hljs-keyword">const</span> b = <span class="hljs-string">&quot;x &amp; y&quot;</span>;';
    const activeHtml = injectLineMatchesIntoHighlightedHtml(lineHtml, index.segmentsByLine.get(1) ?? [], 1);
    const inactiveHtml = injectLineMatchesIntoHighlightedHtml(lineHtml, index.segmentsByLine.get(1) ?? [], 0);

    const container = document.createElement('div');
    container.innerHTML = activeHtml;
    expect(container.textContent).toBe('const b = "x & y";');
    expect(container.querySelector('[data-preview-match="active"]')?.textContent).toBe('const');

    container.innerHTML = inactiveHtml;
    expect(container.querySelector('[data-preview-match="active"]')).toBeNull();
    expect(container.querySelector('[data-preview-match="match"]')?.textContent).toBe('const');
  });

  it('estimates widest monospace column count across ASCII, tabs, and CJK characters', () => {
    expect(estimateMaxLineColumns(['short', '\t\tindented', '中文测试12'])).toBe(16);
    expect(estimateMaxLineColumns(['abc', '手术麻醉系统'])).toBe(12);
    expect(estimateMaxLineColumns(['12345678901234567890', '\t\t\t\t\t\t\t\t'])).toBe(32);
  });
});
