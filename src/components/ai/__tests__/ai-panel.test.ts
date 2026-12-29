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
    const tokensCss = readFileSync('src/styles/tokens.css', 'utf8');
    const dividers = [...tokensCss.matchAll(/--app-resize-divider:\s*([^;]+);/g)]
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

  it('keeps diff code lines selectable outside the message scroller while excluding line numbers and fold gutters', () => {
    const toolResultsCss = readFileSync('src/components/ai/styles/tool-results.css', 'utf8');
    expect(toolResultsCss).toMatch(
      /\.ai-diff-code,\s*\.ai-diff-code \*\s*\{\s*user-select:\s*text;\s*-webkit-user-select:\s*text;\s*\}/,
    );
    expect(toolResultsCss).toMatch(
      /\.ai-diff-line-number\s*\{[^}]*user-select:\s*none;\s*-webkit-user-select:\s*none;/,
    );
    expect(toolResultsCss).toMatch(
      /\.ai-diff-fold-gutter\s*\{[^}]*user-select:\s*none;\s*-webkit-user-select:\s*none;/,
    );
  });

  it('insets diff copy buttons below the header, clears vertical scrollbars, and centers single-line diffs', () => {
    const toolResultsCss = readFileSync('src/components/ai/styles/tool-results.css', 'utf8');
    expect(toolResultsCss).toMatch(
      /\.ai-tool-content-region:has\(>\s*\.ai-diff-content\)\s*>\s*\.ai-tool-copy-button\s*\{\s*top:\s*calc\(var\(--spacing\)\s*\*\s*2\);\s*translate:\s*none;\s*\}/,
    );
    expect(toolResultsCss).toMatch(
      /\.ai-tool-content-region:has\(>\s*\.ai-diff-content\s+\.ai-diff-lines\s*>\s*:only-child\):not\(:has\(\[data-diff-simplified\]\)\)\s*>\s*\.ai-tool-copy-button\s*\{\s*top:\s*50%;\s*translate:\s*0 -50%;\s*\}/,
    );
    expect(toolResultsCss).toMatch(
      /\.ai-tool-content-region:has\(>\s*\.ai-tool-copy-button\):not\(:has\(\[data-diff-simplified\]\)\)\s+\.ai-diff-lines\s*>\s*:only-child\s*>\s*:is\(\.ai-diff-line-number,\s*\.ai-diff-code\)\s*\{\s*padding-block:\s*5px;\s*\}/,
    );
    expect(toolResultsCss).toMatch(
      /\.ai-tool-content-region:has\(>\s*\.ai-diff-content\[data-has-overflow-x\]\s+\.ai-diff-lines\s*>\s*:only-child\):not\(:has\(\[data-diff-simplified\]\)\)\s*>\s*\.ai-tool-copy-button\s*\{\s*top:\s*5px;\s*translate:\s*none;\s*\}/,
    );
    expect(toolResultsCss).toMatch(
      /\.ai-tool-content-region:has\(>\s*\.ai-tool-copy-button\):not\(:has\(\[data-diff-simplified\]\)\)\s*>\s*\.ai-diff-content\[data-has-overflow-x\]\s+\.ai-diff-lines\s*>\s*:only-child\s*>\s*:is\(\.ai-diff-line-number,\s*\.ai-diff-code\)\s*\{\s*padding-bottom:\s*14px;\s*\}/,
    );
    expect(toolResultsCss).toMatch(
      /\.ai-tool-content-region:has\(>\s*\.ai-diff-content\[data-has-overflow-y\]\)\s*>\s*\.ai-tool-copy-button\s*\{\s*right:\s*18px;\s*\}/,
    );
  });

  it('restores Markdown list markers after Tailwind preflight while keeping task lists unbulleted', () => {
    const transcriptCss = readFileSync('src/components/ai/styles/transcript.css', 'utf8');
    expect(transcriptCss).toMatch(/\.ai-assistant-markdown\s+ul\s*\{\s*list-style-type:\s*disc;\s*\}/);
    expect(transcriptCss).toMatch(/\.ai-assistant-markdown\s+ol\s*\{[^}]*list-style-type:\s*decimal;/);
    expect(transcriptCss).toMatch(/\.ai-assistant-markdown\s+ul\.contains-task-list\s*\{[^}]*list-style-type:\s*none;/);
  });

  it('gives Agent floating menus and popovers an omnidirectional ambient shadow without a stroke ring', () => {
    const foundationCss = readFileSync('src/components/ai/styles/foundation.css', 'utf8');
    const contextMenusCss = readFileSync('src/components/ai/styles/context-menus.css', 'utf8');
    const workspaceCss = readFileSync('src/components/ai/styles/workspace.css', 'utf8');
    const subagentsCss = readFileSync('src/components/ai/styles/subagents.css', 'utf8');
    const turnFooterCss = readFileSync('src/components/ai/styles/turn-footer.css', 'utf8');

    const popoverShadows = [...foundationCss.matchAll(/--ai-shadow-popover:\s*([^;]+);/g)]
      .map(([, value]) => value.replace(/\s+/g, ' ').trim());
    expect(popoverShadows).toHaveLength(2);
    for (const shadow of popoverShadows) {
      expect(shadow).not.toMatch(/0\s+0\s+0\s+/);
      expect(shadow).toContain('0 0 24px 0');
    }

    expect(contextMenusCss).toMatch(/\.ai-context-meter-panel\s*\{[^}]*box-shadow:\s*var\(--ai-shadow-popover\);/);
    expect(contextMenusCss).toMatch(
      /\.ai-model-menu,\s*\.ai-permission-menu,\s*\.ai-execution-surface-menu,\s*\.ai-composer-add-menu,\s*\.ai-completion-popup\s*\{[^}]*box-shadow:\s*var\(--ai-shadow-popover\);/,
    );
    expect(contextMenusCss).toMatch(/\.ai-remote-security-popover\s*\{[^}]*box-shadow:\s*var\(--ai-shadow-popover\);/);
    expect(workspaceCss).toMatch(/\.ai-active-tasks-popover\s*\{[^}]*box-shadow:\s*var\(--ai-shadow-popover\);/);
    expect(subagentsCss).toMatch(/\.ai-subagent-popover\s*\{[^}]*box-shadow:\s*var\(--ai-shadow-popover\);/);
    expect(turnFooterCss).toMatch(/\.ai-turn-stat-panel\s*\{[^}]*box-shadow:\s*var\(--ai-shadow-popover\);/);
    expect(turnFooterCss).toMatch(/\.ai-turn-changes-jump-popover\s*\{[^}]*box-shadow:\s*var\(--ai-shadow-popover\);/);
  });

  it('keeps circular status dots and rounded-full elements truly round under superellipse corner-shape', () => {
    const foundationCss = readFileSync('src/components/ai/styles/foundation.css', 'utf8');
    const workspaceCss = readFileSync('src/components/ai/styles/workspace.css', 'utf8');

    expect(foundationCss).toMatch(/\.ai-panel-shell\s*:is\([\s\S]*\.rounded-full[\s\S]*\.ai-session-status-dot[\s\S]*\.ai-session-row-status[\s\S]*\)[^{]*\{[^}]*corner-shape:\s*round;/);
    expect(foundationCss).toMatch(/\.ai-session-row-status[\s\S]*\)::after\s*\{[^}]*corner-shape:\s*round;/);
    expect(workspaceCss).toMatch(/\.ai-session-status-dot,\s*\.ai-session-row-status\s*\{[^}]*border-radius:\s*9999px;/);
    expect(workspaceCss).toMatch(/\.ai-session-row-status\[data-state='running'\]::after\s*\{[^}]*border-radius:\s*9999px;/);
  });

  it('keeps warning-tinted header and composer trigger fills consistently soft at rest and on hover/open', () => {
    const workspaceCss = readFileSync('src/components/ai/styles/workspace.css', 'utf8');
    const composerControlsCss = readFileSync('src/components/ai/styles/composer-controls.css', 'utf8');

    expect(workspaceCss).toMatch(
      /\.ai-active-tasks-trigger\[data-attention='waiting'\]\s*\{\s*background:\s*color-mix\(in srgb,\s*var\(--ai-warning\)\s*7%,\s*transparent\);\s*\}/,
    );
    expect(workspaceCss).toMatch(
      /\.ai-active-tasks-trigger\[data-attention='waiting'\]:is\(:hover,\s*\[aria-expanded='true'\],\s*\[data-popup-open\]\):not\(:disabled\)\s*\{\s*background:\s*color-mix\(in srgb,\s*var\(--ai-warning\)\s*12%,\s*transparent\);\s*\}/,
    );
    expect(composerControlsCss).toMatch(
      /\.ai-execution-surface-trigger\[data-execution-surface='boundTerminal'\]\[data-terminal-surface-state='unavailable'\]\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--app-warning\)\s*7%,\s*transparent\);/,
    );
    expect(composerControlsCss).toMatch(
      /\.ai-execution-surface-trigger\[data-execution-surface='boundTerminal'\]\[data-terminal-surface-state='unavailable'\]:is\(:hover,\s*\[aria-expanded='true'\],\s*\[data-popup-open\]\):not\(:disabled\)\s*\{\s*background:\s*color-mix\(in srgb,\s*var\(--app-warning\)\s*12%,\s*transparent\);\s*\}/,
    );
  });

  it('unifies neutral composer toolbar triggers on the secondary text token while preserving semantic status accents', () => {
    const composerControlsCss = readFileSync('src/components/ai/styles/composer-controls.css', 'utf8');

    expect(composerControlsCss).toMatch(
      /\.ai-composer-add,\s*\.ai-permission-trigger,\s*\.ai-execution-surface-trigger,\s*\.ai-sandbox-trigger,\s*\.ai-model-trigger\s*\{[^}]*color:\s*var\(--ai-text-secondary\);/,
    );
    expect(composerControlsCss).not.toMatch(
      /\.ai-execution-surface-trigger\[data-execution-surface='boundTerminal'\]\s*\{/,
    );
    expect(composerControlsCss).not.toMatch(/\.ai-model-trigger-name\s*\{[^}]*\bcolor:/);
  });

  it('paints quote-jump highlights on an outset backdrop without clipping or overriding container radii', () => {
    const transcriptCss = readFileSync('src/components/ai/styles/transcript.css', 'utf8');

    expect(transcriptCss).toMatch(
      /\.ai-conversation-row-panel:has\(\[data-ai-quote-highlight='true'\]\):not\(\[hidden\],\s*\[data-starting-style\],\s*\[data-ending-style\]\)\s*\{\s*overflow:\s*visible;\s*\}/,
    );
    expect(transcriptCss).toMatch(
      /\[data-ai-quote-highlight='true'\]:not\(:where\(tr,\s*pre,\s*\.ai-message-bubble-content\)\)::before[\s\S]*?inset:\s*-3px -8px;\s*border-radius:\s*8px;/,
    );
    expect(transcriptCss).toMatch(
      /blockquote\[data-ai-quote-highlight='true'\]::before\s*\{\s*inset:\s*0 -8px 0 0;\s*border-radius:\s*0 8px 8px 0;\s*\}/,
    );
    expect(transcriptCss).toMatch(
      /\.ai-code-block pre\[data-ai-quote-highlight='true'\]\s*\{\s*border-radius:\s*0;\s*\}/,
    );
    expect(transcriptCss).toMatch(
      /\.ai-message-bubble-user \.ai-message-bubble-content\[data-ai-quote-highlight='true'\]::after\s*\{[^}]*border-radius:\s*inherit;/,
    );
  });
});
