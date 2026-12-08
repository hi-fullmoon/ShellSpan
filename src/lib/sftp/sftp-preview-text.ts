export interface TextMatchRange {
  start: number;
  end: number;
}

const MATCH_MARK_BASE_CLASS = 'rounded-[2px] text-inherit';
const MATCH_MARK_ACTIVE_CLASS = `${MATCH_MARK_BASE_CLASS} bg-app-warning/75 ring-1 ring-app-warning`;
const MATCH_MARK_INACTIVE_CLASS = `${MATCH_MARK_BASE_CLASS} bg-app-warning/30`;

export function countTextLines(content: string): number {
  if (!content) return 0;
  let count = 1;
  let index = content.indexOf('\n');
  while (index !== -1) {
    count += 1;
    index = content.indexOf('\n', index + 1);
  }
  return count;
}

export function findTextMatchRanges(
  content: string,
  query: string,
  caseSensitive = false,
): TextMatchRange[] {
  if (!query || !content) return [];
  const haystack = caseSensitive ? content : content.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const ranges: TextMatchRange[] = [];
  let offset = 0;
  while (offset <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, offset);
    if (found === -1) break;
    ranges.push({ start: found, end: found + needle.length });
    offset = found + needle.length;
  }
  return ranges;
}

export function countTextMatches(
  content: string,
  query: string,
  caseSensitive = false,
): number {
  return findTextMatchRanges(content, query, caseSensitive).length;
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

function decodeHtmlEntity(entity: string): string {
  if (entity.startsWith('&#x') || entity.startsWith('&#X')) {
    const code = Number.parseInt(entity.slice(3, -1), 16);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  }
  if (entity.startsWith('&#')) {
    const code = Number.parseInt(entity.slice(2, -1), 10);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  }
  const name = entity.slice(1, -1);
  return NAMED_HTML_ENTITIES[name] ?? entity;
}

interface HtmlToken {
  kind: 'tag' | 'text';
  raw: string;
  decoded: string;
}

function tokenizeHighlightedHtml(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  let index = 0;
  while (index < html.length) {
    const ch = html[index];
    if (ch === '<') {
      const close = html.indexOf('>', index + 1);
      if (close !== -1) {
        tokens.push({ kind: 'tag', raw: html.slice(index, close + 1), decoded: '' });
        index = close + 1;
        continue;
      }
    }
    if (ch === '&') {
      const semi = html.indexOf(';', index + 1);
      if (semi !== -1 && semi - index <= 12) {
        const candidate = html.slice(index, semi + 1);
        if (/^&(?:#\d+|#x[\da-fA-F]+|[a-zA-Z]+);$/.test(candidate)) {
          tokens.push({ kind: 'text', raw: candidate, decoded: decodeHtmlEntity(candidate) });
          index = semi + 1;
          continue;
        }
      }
    }
    tokens.push({ kind: 'text', raw: ch, decoded: ch });
    index += 1;
  }
  return tokens;
}

/**
 * Injects `<mark>` elements into escaped highlight.js HTML while preserving all
 * syntax `<span>` tags and keeping valid nesting even across token boundaries.
 */
export function injectMatchesIntoHighlightedHtml(
  html: string,
  query: string,
  activeMatchIndex: number,
  caseSensitive = false,
): string {
  if (!query || !html) return html;
  const tokens = tokenizeHighlightedHtml(html);
  const plain = tokens.map((token) => token.decoded).join('');
  const ranges = findTextMatchRanges(plain, query, caseSensitive);
  if (ranges.length === 0) return html;

  let rangeIndex = 0;
  let plainPos = 0;
  let markOpen = false;
  let activeEmitted = false;
  const out: string[] = [];

  const openMark = (idx: number): void => {
    const isActive = idx === activeMatchIndex && !activeEmitted;
    if (isActive) activeEmitted = true;
    const isActiveMatch = idx === activeMatchIndex;
    const attr = isActive ? 'active' : 'match';
    const cls = isActiveMatch ? MATCH_MARK_ACTIVE_CLASS : MATCH_MARK_INACTIVE_CLASS;
    out.push(`<mark data-preview-match="${attr}" class="${cls}">`);
    markOpen = true;
  };

  const closeMark = (): void => {
    if (!markOpen) return;
    out.push('</mark>');
    markOpen = false;
  };

  for (const token of tokens) {
    if (token.kind === 'tag') {
      const wasOpen = markOpen;
      if (wasOpen) closeMark();
      out.push(token.raw);
      if (wasOpen && rangeIndex < ranges.length && plainPos < ranges[rangeIndex].end) {
        openMark(rangeIndex);
      }
      continue;
    }

    const tokenLen = token.decoded.length;
    while (rangeIndex < ranges.length && ranges[rangeIndex].end <= plainPos) {
      closeMark();
      rangeIndex += 1;
    }

    const current = ranges[rangeIndex];
    if (current && plainPos >= current.start && plainPos < current.end) {
      if (!markOpen) openMark(rangeIndex);
    } else if (markOpen) {
      closeMark();
    }

    out.push(token.raw);
    plainPos += tokenLen;

    if (current && plainPos >= current.end) {
      closeMark();
      rangeIndex += 1;
    }
  }

  closeMark();
  return out.join('');
}

function getClosingTag(openTag: string): string {
  const match = /^<([a-zA-Z0-9-]+)/.exec(openTag);
  return match ? `</${match[1]}>` : '';
}

/**
 * Splits highlighted HTML (optionally containing `<mark>` tags) by newline
 * characters while balancing open tags across line boundaries.
 */
export function splitHighlightedHtmlByLines(html: string): string[] {
  if (!html) return [];
  const lines: string[] = [];
  const openTags: string[] = [];
  let current: string[] = [];
  let index = 0;

  while (index < html.length) {
    const ch = html[index];
    if (ch === '<') {
      const close = html.indexOf('>', index + 1);
      if (close !== -1) {
        const tag = html.slice(index, close + 1);
        if (tag.startsWith('</')) {
          openTags.pop();
        } else if (!tag.endsWith('/>')) {
          openTags.push(tag);
        }
        current.push(tag);
        index = close + 1;
        continue;
      }
    }
    if (ch === '\n') {
      for (let i = openTags.length - 1; i >= 0; i -= 1) {
        current.push(getClosingTag(openTags[i]));
      }
      lines.push(current.join(''));
      // Strip data-preview-match="active" on reopened mark tags so only the first
      // segment of a multiline match carries the active scroll target.
      current = openTags.map((tag) => tag.replace('data-preview-match="active"', 'data-preview-match="match"'));
      index += 1;
      continue;
    }
    current.push(ch);
    index += 1;
  }

  lines.push(current.join(''));
  return lines;
}

export function formatPrettyJson(content: string): string | null {
  try {
    const parsed: unknown = JSON.parse(content);
    const formatted = JSON.stringify(parsed, null, 2);
    return formatted !== content ? formatted : null;
  } catch {
    return null;
  }
}
