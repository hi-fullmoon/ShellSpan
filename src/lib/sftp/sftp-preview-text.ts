export interface TextMatchRange {
  start: number;
  end: number;
}

export interface LineMatchSegment {
  readonly start: number;
  readonly end: number;
  readonly matchIndex: number;
  readonly isMatchStart: boolean;
}

export interface TextLineMatchIndex {
  readonly matchLines: readonly number[];
  readonly segmentsByLine: ReadonlyMap<number, readonly LineMatchSegment[]>;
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

/**
 * Indexes full-document match ranges onto 0-based line numbers so virtualized
 * views can jump directly to any match line and highlight only visible rows.
 */
export function buildTextLineMatchIndex(
  lines: readonly string[],
  ranges: readonly TextMatchRange[],
): TextLineMatchIndex {
  const matchLines: number[] = new Array<number>(ranges.length);
  const segmentsByLine = new Map<number, LineMatchSegment[]>();
  if (lines.length === 0 || ranges.length === 0) {
    return { matchLines, segmentsByLine };
  }

  let lineStart = 0;
  let rangeIdx = 0;
  for (let lineIdx = 0; lineIdx < lines.length && rangeIdx < ranges.length; lineIdx += 1) {
    const lineEnd = lineStart + lines[lineIdx].length;
    while (rangeIdx < ranges.length && ranges[rangeIdx].end <= lineStart) {
      rangeIdx += 1;
    }
    let cursorRange = rangeIdx;
    while (cursorRange < ranges.length && ranges[cursorRange].start < lineEnd) {
      const range = ranges[cursorRange];
      const segStart = Math.max(range.start, lineStart) - lineStart;
      const segEnd = Math.min(range.end, lineEnd) - lineStart;
      const isMatchStart = range.start >= lineStart && range.start <= lineEnd;
      if (isMatchStart) {
        matchLines[cursorRange] = lineIdx;
      }
      if (segEnd > segStart) {
        let bucket = segmentsByLine.get(lineIdx);
        if (!bucket) {
          bucket = [];
          segmentsByLine.set(lineIdx, bucket);
        }
        bucket.push({
          start: segStart,
          end: segEnd,
          matchIndex: cursorRange,
          isMatchStart,
        });
      }
      if (range.end <= lineEnd) {
        cursorRange += 1;
        rangeIdx = cursorRange;
      } else {
        break;
      }
    }
    // Account for the single '\n' delimiter; if a match starts directly on '\n', map it to this line.
    while (rangeIdx < ranges.length && ranges[rangeIdx].start === lineEnd) {
      if (matchLines[rangeIdx] === undefined) {
        matchLines[rangeIdx] = lineIdx;
      }
      if (ranges[rangeIdx].end <= lineEnd + 1) {
        rangeIdx += 1;
      } else {
        break;
      }
    }
    lineStart = lineEnd + 1;
  }

  return { matchLines, segmentsByLine };
}

/**
 * Injects `<mark>` tags into a single already-split highlighted HTML line
 * using precomputed line-local match segments.
 */
export function injectLineMatchesIntoHighlightedHtml(
  lineHtml: string,
  segments: readonly LineMatchSegment[],
  activeMatchIndex: number,
): string {
  if (!lineHtml || segments.length === 0) return lineHtml;
  const tokens = tokenizeHighlightedHtml(lineHtml);
  let segIndex = 0;
  let plainPos = 0;
  let markOpen = false;
  let activeEmitted = false;
  const out: string[] = [];

  const openMark = (segment: LineMatchSegment): void => {
    const isActiveMatch = segment.matchIndex === activeMatchIndex;
    const isActive = isActiveMatch && segment.isMatchStart && !activeEmitted;
    if (isActive) activeEmitted = true;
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
      if (wasOpen && segIndex < segments.length && plainPos < segments[segIndex].end) {
        openMark(segments[segIndex]);
      }
      continue;
    }

    const tokenLen = token.decoded.length;
    while (segIndex < segments.length && segments[segIndex].end <= plainPos) {
      closeMark();
      segIndex += 1;
    }

    const current = segments[segIndex];
    if (current && plainPos >= current.start && plainPos < current.end) {
      if (!markOpen) openMark(current);
    } else if (markOpen) {
      closeMark();
    }

    out.push(token.raw);
    plainPos += tokenLen;

    if (current && plainPos >= current.end) {
      closeMark();
      segIndex += 1;
    }
  }

  closeMark();
  return out.join('');
}

/**
 * Estimates the widest line's monospace column width (counting tabs as 4 and
 * CJK/wide code points as 2) so virtualized unwrapped views keep a stable
 * horizontal scrollbar width while scrolling vertically.
 */
export function estimateMaxLineColumns(lines: readonly string[]): number {
  let maxCols = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length * 4 <= maxCols) continue;
    let cols = 0;
    for (let j = 0; j < line.length; j += 1) {
      const code = line.charCodeAt(j);
      if (code === 9) cols += 4;
      else if (code >= 0x2e80) cols += 2;
      else cols += 1;
    }
    if (cols > maxCols) maxCols = cols;
  }
  return maxCols;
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
