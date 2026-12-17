import { describe, expect, it } from 'vitest';
import {
  createStreamingMarkdownSplitter,
  normalizeNestedMarkdownFences,
  splitStreamingMarkdown,
} from '@/lib/streaming-markdown';

describe('splitStreamingMarkdown', () => {
  it('keeps completed chunks stable as the tail grows', () => {
    const blocks = Array.from(
      { length: 10 },
      (_, index) => `## Section ${index}\n\nParagraph ${index} with **Markdown**.\n\n`,
    ).join('');
    const initial = `${blocks}Tail`;
    const initialChunks = splitStreamingMarkdown(initial, 120);
    const nextChunks = splitStreamingMarkdown(`${initial} continues.`, 120);

    expect(initialChunks.length).toBeGreaterThan(1);
    expect(Math.max(...initialChunks.map((chunk) => chunk.length))).toBeLessThan(180);
    expect(nextChunks.slice(0, -1)).toEqual(initialChunks.slice(0, -1));
    expect(nextChunks.join('')).toBe(`${initial} continues.`);
  });

  it('does not split inside fenced code or a loose list', () => {
    const fenced = `\`\`\`bash\n${'echo hello\n'.repeat(40)}\`\`\`\n\nAfter.\n`;
    const looseList = `${Array.from(
      { length: 12 },
      (_, index) => `${index + 1}. Item ${index}\n\n`,
    ).join('')}After list.\n`;

    expect(splitStreamingMarkdown(fenced, 80)[0]).toContain('```bash');
    expect(splitStreamingMarkdown(fenced, 80)[0]).toContain('```\n');
    expect(splitStreamingMarkdown(looseList, 80)[0]).toContain('12. Item 11');
  });

  it('keeps reference definitions in the same syntax tree as their links', () => {
    const content = `${'Long paragraph.\n\n'.repeat(20)}See [the docs][docs].\n\n[docs]: https://example.com\n`;

    expect(splitStreamingMarkdown(content, 80)).toEqual([content]);
  });
});

describe('normalizeNestedMarkdownFences', () => {
  it('upgrades outer markdown fences that wrap labelled inner code blocks', () => {
    const input = [
      'Intro.',
      '',
      '```markdown',
      '## Step 1',
      '```bash',
      'cd $REMOTE_BASE',
      'mv web-new web',
      '```',
      '',
      '## Step 2',
      '```json',
      '{"ok": true}',
      '```',
      'Done.',
      '```',
      '',
      'After block.',
    ].join('\n');

    const normalized = normalizeNestedMarkdownFences(input);
    expect(normalized).toContain('````markdown\n## Step 1');
    expect(normalized).toContain('Done.\n````\n\nAfter block.');
    expect(normalizeNestedMarkdownFences(normalized)).toBe(normalized);
  });

  it('preserves CRLF endings and handles multi-level nested markdown fences', () => {
    const input = [
      '```md',
      '````markdown',
      '```sh',
      'echo hi',
      '```',
      '````',
      '```',
    ].join('\r\n');

    const normalized = normalizeNestedMarkdownFences(input);
    expect(normalized).toBe([
      '`````md',
      '````markdown',
      '```sh',
      'echo hi',
      '```',
      '````',
      '`````',
    ].join('\r\n'));
  });

  it('leaves safe fences, non-markdown blocks, unclosed fences, and empty fence examples untouched', () => {
    const alreadyLonger = '````markdown\n```bash\necho hi\n```\n````\n';
    const tildeOuter = '~~~markdown\n```bash\necho hi\n```\n~~~\n';
    const nonMarkdown = '```ts\nconst a = "```bash\\necho hi\\n```";\n```\n';
    const unclosedWithProse = '```markdown\n```bash\necho hi\n```\n\nProse after.\n';
    const emptyExample = '```markdown\n```bash\n```\n\nProse after.\n\n```\noutput\n```\n';

    expect(normalizeNestedMarkdownFences(alreadyLonger)).toBe(alreadyLonger);
    expect(normalizeNestedMarkdownFences(tildeOuter)).toBe(tildeOuter);
    expect(normalizeNestedMarkdownFences(nonMarkdown)).toBe(nonMarkdown);
    expect(normalizeNestedMarkdownFences(unclosedWithProse)).toBe(unclosedWithProse);
    expect(normalizeNestedMarkdownFences(emptyExample)).toBe(emptyExample);
  });

  it('re-synchronizes streaming splitter chunks once the outer markdown fence closes', () => {
    const split = createStreamingMarkdownSplitter(80);
    const body = `${'Long line inside markdown skill draft.\n'.repeat(6)}\`\`\`sh\necho deploy\n\`\`\`\n\nStill inside draft.\n`;
    const partial = `\`\`\`markdown\n${body}`;
    const complete = `${partial}\`\`\`\n\nOutside summary.\n`;

    split(normalizeNestedMarkdownFences(partial));
    const finalChunks = split(normalizeNestedMarkdownFences(complete));

    expect(finalChunks[0]).toContain('````markdown\n');
    expect(finalChunks[0]).toContain('Still inside draft.\n````\n');
    expect(finalChunks.join('')).toBe(normalizeNestedMarkdownFences(complete));
  });
});
