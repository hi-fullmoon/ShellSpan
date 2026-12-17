export const STREAMING_MARKDOWN_CHUNK_TARGET = 2048;

/** Per-message cache; edits and late reference definitions invalidate the prefix. */
export function createStreamingMarkdownSplitter(targetSize = STREAMING_MARKDOWN_CHUNK_TARGET) {
  let previous = '';
  let chunks: string[] = [];
  let stableLength = 0;
  let referenceDefinition = false;
  return (content: string): string[] => {
    if (content === previous) return chunks;
    const appending = content.startsWith(previous);
    // Check the whole unfinished block: definitions can span lines and affect
    // links in already completed blocks.
    const referenceStart = appending ? stableLength : 0;
    referenceDefinition = (appending && referenceDefinition)
      || /^ {0,3}\[[^\]\n]+\]:\s*\S+/m.test(content.slice(referenceStart));
    if (!appending || referenceDefinition) stableLength = 0;
    const stable = stableLength > 0 ? chunks.slice(0, -1) : [];
    chunks = [...stable, ...splitStreamingMarkdown(content.slice(stableLength), targetSize)];
    stableLength = content.length - (chunks[chunks.length - 1]?.length ?? 0);
    previous = content;
    return chunks;
  };
}

type MarkdownBlockKind = 'list' | 'quote' | 'indentedCode' | 'other';

interface MarkdownLine {
  complete: boolean;
  start: number;
  end: number;
  text: string;
}

function markdownLines(content: string): MarkdownLine[] {
  const lines: MarkdownLine[] = [];
  let start = 0;
  while (start < content.length) {
    const newline = content.indexOf('\n', start);
    const end = newline === -1 ? content.length : newline + 1;
    const textEnd = newline === -1 ? end : newline;
    lines.push({
      complete: newline !== -1,
      start,
      end,
      text: content.slice(start, textEnd).replace(/\r$/, ''),
    });
    start = end;
  }
  return lines;
}

const MARKDOWN_FENCE_LANGUAGES = new Set(['markdown', 'md', 'mdx', 'mdown', 'mkd', 'mkdn']);

interface ParsedFenceLine {
  indentLength: number;
  marker: '`' | '~';
  length: number;
  language: string;
  isClosing: boolean;
  isOpening: boolean;
}

function parseFenceLine(line: string): ParsedFenceLine | null {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const [, indent, run, trailing] = match;
  const marker = run[0] as '`' | '~';
  const trimmed = trailing.trim();
  const isClosing = trimmed === '';
  // CommonMark §4.5: backtick info strings cannot contain backticks.
  const isOpening = marker === '~' || !trailing.includes('`');
  const language = isOpening && !isClosing
    ? (trimmed.split(/\s+/, 1)[0]?.toLowerCase() ?? '')
    : '';
  return {
    indentLength: indent.length,
    marker,
    length: run.length,
    language,
    isClosing,
    isOpening,
  };
}

/**
 * Upgrades outer Markdown fenced code blocks (```markdown / ```md / etc.) to a
 * longer fence when they wrap inner language-labelled same-marker fences
 * (such as ```sh ... ```) and have a matching outer closing fence.
 *
 * Unlabelled inner fences and unclosed blocks are intentionally left untouched
 * so ordinary prose after a closed block is never swallowed.
 */
export function normalizeNestedMarkdownFences(content: string): string {
  if (!content || (!content.includes('```') && !content.includes('~~~'))) return content;

  const lines = markdownLines(content);
  const replacements: Array<{ start: number; end: number; value: string }> = [];

  for (let index = 0; index < lines.length; index += 1) {
    const outer = parseFenceLine(lines[index].text);
    if (!outer || !outer.isOpening) continue;

    if (!MARKDOWN_FENCE_LANGUAGES.has(outer.language)) {
      for (let scan = index + 1; scan < lines.length; scan += 1) {
        const candidate = parseFenceLine(lines[scan].text);
        if (candidate && candidate.isClosing && candidate.marker === outer.marker && candidate.length >= outer.length) {
          index = scan;
          break;
        }
        if (scan === lines.length - 1) index = scan;
      }
      continue;
    }

    const nestedStack: Array<{ length: number; isMarkdown: boolean; hasBodyLine: boolean }> = [];
    let maxNestedRun = 0;
    let hadConflictNestedFence = false;
    let closeIndex = -1;
    let closeFenceLength = 0;
    let closeIndentLength = 0;
    let commonMarkCloseIndex = -1;

    for (let scan = index + 1; scan < lines.length; scan += 1) {
      const candidate = parseFenceLine(lines[scan].text);
      if (candidate && candidate.marker === outer.marker) {
        if (commonMarkCloseIndex === -1 && candidate.isClosing && candidate.length >= outer.length) {
          commonMarkCloseIndex = scan;
        }
        if (candidate.isClosing) {
          if (nestedStack.length > 0) {
            const top = nestedStack[nestedStack.length - 1];
            if (candidate.length >= top.length) {
              nestedStack.pop();
              if (!top.hasBodyLine) {
                if (nestedStack.length === 0 && candidate.length >= outer.length) {
                  closeIndex = scan;
                  closeFenceLength = candidate.length;
                  closeIndentLength = candidate.indentLength;
                  break;
                }
              } else {
                const runLength = Math.max(top.length, candidate.length);
                if (runLength >= outer.length) {
                  hadConflictNestedFence = true;
                  maxNestedRun = Math.max(maxNestedRun, runLength);
                }
              }
            } else {
              top.hasBodyLine = true;
            }
          } else if (candidate.length >= outer.length) {
            closeIndex = scan;
            closeFenceLength = candidate.length;
            closeIndentLength = candidate.indentLength;
            break;
          }
          continue;
        }

        if (candidate.isOpening) {
          const canNest = nestedStack.length === 0 || nestedStack[nestedStack.length - 1].isMarkdown;
          if (canNest) {
            if (nestedStack.length > 0) {
              nestedStack[nestedStack.length - 1].hasBodyLine = true;
            }
            nestedStack.push({
              length: candidate.length,
              isMarkdown: MARKDOWN_FENCE_LANGUAGES.has(candidate.language),
              hasBodyLine: false,
            });
          } else {
            nestedStack[nestedStack.length - 1].hasBodyLine = true;
          }
          continue;
        }
      }

      if (nestedStack.length > 0) {
        nestedStack[nestedStack.length - 1].hasBodyLine = true;
      }
    }

    if (closeIndex !== -1) {
      if (hadConflictNestedFence && maxNestedRun >= outer.length) {
        const targetLength = maxNestedRun + 1;
        const openStart = lines[index].start + outer.indentLength;
        const closeStart = lines[closeIndex].start + closeIndentLength;
        replacements.push(
          { start: openStart, end: openStart + outer.length, value: outer.marker.repeat(targetLength) },
          {
            start: closeStart,
            end: closeStart + closeFenceLength,
            value: outer.marker.repeat(Math.max(closeFenceLength, targetLength)),
          },
        );
      }
      index = closeIndex;
    } else {
      index = commonMarkCloseIndex !== -1 ? commonMarkCloseIndex : lines.length - 1;
    }
  }

  if (replacements.length === 0) return content;

  let result = '';
  let cursor = 0;
  for (const replacement of replacements) {
    result += content.slice(cursor, replacement.start) + replacement.value;
    cursor = replacement.end;
  }
  result += content.slice(cursor);
  return result;
}

function blockKind(line: string): MarkdownBlockKind {
  if (/^\s*>/.test(line)) return 'quote';
  if (/^ {0,3}(?:[-+*]|\d+[.)])\s+/.test(line)) return 'list';
  if (/^(?:\t| {4})/.test(line)) return 'indentedCode';
  return 'other';
}

function fenceRun(line: string): string | undefined {
  const run = /^ {0,3}(`+|~+)/.exec(line)?.[1];
  return run && run.length >= 3 ? run : undefined;
}

function continuesAcrossBlankLine(
  currentKind: MarkdownBlockKind | null,
  nextLine: string,
): boolean {
  const nextKind = blockKind(nextLine);
  if (currentKind === 'list') {
    return nextKind === 'list' || /^(?:\t| {2,})\S/.test(nextLine);
  }
  if (currentKind === 'quote') return nextKind === 'quote';
  if (currentKind === 'indentedCode') return nextKind === 'indentedCode';
  return false;
}

/**
 * Splits a growing Markdown document at completed top-level block boundaries.
 * Existing chunks stay byte-for-byte stable as new tail content arrives, so
 * memoized renderers only need to parse the final growing chunk.
 */
export function splitStreamingMarkdown(
  content: string,
  targetSize = STREAMING_MARKDOWN_CHUNK_TARGET,
): string[] {
  if (!content) return [];
  if (!Number.isFinite(targetSize) || targetSize <= 0) return [content];
  // Reference definitions can resolve links in earlier blocks and therefore
  // must stay in the same Markdown syntax tree as their consumers.
  if (/^ {0,3}\[[^\]\n]+\]:\s*\S+/m.test(content)) return [content];

  const lines = markdownLines(content);
  const chunks: string[] = [];
  let chunkStart = 0;
  let currentKind: MarkdownBlockKind | null = null;
  let openFence: { marker: string; length: number } | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const run = fenceRun(line.text);

    if (openFence) {
      if (
        run
        && run[0] === openFence.marker
        && run.length >= openFence.length
        && line.text.slice(line.text.indexOf(run) + run.length).trim() === ''
      ) {
        openFence = null;
      }
      continue;
    }

    if (run) {
      currentKind ??= 'other';
      openFence = { marker: run[0], length: run.length };
      continue;
    }

    if (line.text.trim() !== '') {
      currentKind ??= blockKind(line.text);
      continue;
    }

    let lastBlankIndex = index;
    while (
      lastBlankIndex + 1 < lines.length
      && lines[lastBlankIndex + 1].text.trim() === ''
    ) {
      lastBlankIndex += 1;
    }
    const nextLine = lines[lastBlankIndex + 1];
    // Wait for the look-ahead line to finish before classifying it. A partial
    // "-" or "1." can still become a continuation of the preceding list.
    if (!nextLine?.complete) break;

    const continuesBlock = continuesAcrossBlankLine(currentKind, nextLine.text);
    const boundary = lines[lastBlankIndex].end;
    if (!continuesBlock) {
      if (boundary - chunkStart >= targetSize) {
        chunks.push(content.slice(chunkStart, boundary));
        chunkStart = boundary;
      }
      currentKind = null;
    }
    index = lastBlankIndex;
  }

  if (chunkStart < content.length) chunks.push(content.slice(chunkStart));
  return chunks.length > 0 ? chunks : [content];
}
