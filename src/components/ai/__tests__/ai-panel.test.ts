import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { clampAiPanelWidth, getAiPanelWidthBounds } from '../ai-panel';

describe('AI panel width contract', () => {
  it.each([
    { requested: 100, container: 1_200, expected: 320 },
    { requested: 400, container: 1_200, expected: 400 },
    { requested: 900, container: 1_200, expected: 720 },
  ])('clamps $requested px to $expected px in a $container px container', ({
    requested,
    container,
    expected,
  }) => {
    expect(clampAiPanelWidth(requested, container)).toBe(expected);
  });

  it('preserves the 480 px main-content floor', () => {
    expect(getAiPanelWidthBounds(1_200)).toEqual({ min: 320, max: 720 });
    expect(getAiPanelWidthBounds(1_000)).toEqual({ min: 320, max: 520 });
    expect(getAiPanelWidthBounds(720)).toEqual({ min: 240, max: 240 });
    expect(clampAiPanelWidth(720, 1_000)).toBe(520);
  });

  it('uses the available viewport below the main-content floor', () => {
    expect(getAiPanelWidthBounds(300)).toEqual({ min: 300, max: 300 });
    expect(clampAiPanelWidth(400, 300)).toBe(300);
  });
});

describe('AI panel shell divider contract', () => {
  it('uses half-strength shell borders in light mode and full-strength borders in dark mode', () => {
    const baseCss = readFileSync('src/styles/base.css', 'utf8');
    const dividers = [...baseCss.matchAll(/--app-resize-divider:\s*([^;]+);/g)]
      .map(([, value]) => value.trim());

    expect(dividers).toEqual([
      'color-mix(in srgb, var(--app-border) 50%, transparent)',
      'var(--app-border)',
    ]);
  });

  it('keeps the resize handle stroke on the divider token', () => {
    const foundationCss = readFileSync('src/components/ai/styles/foundation.css', 'utf8');
    expect(foundationCss).toContain('box-shadow: inset 1px 0 var(--app-resize-divider)');
  });

  it('uses the white card surface for diff blocks in light mode while keeping dark mode on the code block token', () => {
    const toolResultsCss = readFileSync('src/components/ai/styles/tool-results.css', 'utf8');
    expect(toolResultsCss).toMatch(/:root:not\(\[data-theme='dark'\]\)\s+\.ai-diff-block\s*\{\s*--ai-code-block:\s*var\(--ai-surface\);\s*\}/);
  });

  it('restores Markdown list markers after Tailwind preflight while keeping task lists unbulleted', () => {
    const transcriptCss = readFileSync('src/components/ai/styles/transcript.css', 'utf8');
    expect(transcriptCss).toMatch(/\.ai-assistant-markdown\s+ul\s*\{\s*list-style-type:\s*disc;\s*\}/);
    expect(transcriptCss).toMatch(/\.ai-assistant-markdown\s+ol\s*\{[^}]*list-style-type:\s*decimal;/);
    expect(transcriptCss).toMatch(/\.ai-assistant-markdown\s+ul\.contains-task-list\s*\{[^}]*list-style-type:\s*none;/);
  });
});
