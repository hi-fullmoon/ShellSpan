import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const cacheDir = join(tmpdir(), 'shellspan-turn-changes-large-review', 'vite-cache');
await mkdir(cacheDir, { recursive: true });

const server = await createServer({
  configFile: false,
  root,
  appType: 'custom',
  logLevel: 'error',
  cacheDir,
  resolve: { alias: { '@': `${root}src` } },
  optimizeDeps: {
    entries: ['src/components/ai/workspace/ai-turn-changes-summary.tsx'],
    include: ['react', 'react-dom/client'],
  },
  plugins: [react(), tailwindcss()],
  server: { host: '127.0.0.1', port: 0, hmr: false },
});

server.middlewares.use('/__turn-changes', (_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end('<!doctype html><html><body style="margin:0"><main id="root" class="ai-panel-shell relative" style="height:100vh;width:100vw;overflow:hidden"></main></body></html>');
});

async function launchBrowser() {
  for (const options of [{}, { channel: 'msedge' }, { channel: 'chrome' }]) {
    try {
      return await chromium.launch(options);
    } catch {
      // Try next available Chromium-family browser.
    }
  }
  return chromium.launch();
}

try {
  await server.listen();
  const browser = await launchBrowser();
  try {
    for (const width of [380, 720]) {
      const page = await browser.newPage({ viewport: { width, height: 840 } });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));

      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__turn-changes`);
      await page.evaluate(async () => {
        const { React, createRoot } = await import('/src/components/ai/__tests__/agent-content-surfaces.browser-runtime.ts');
        await import('/src/styles/base.css');
        await import('/src/components/ai/styles/styles.css');
        const {
          AiTurnChangesSummary,
          AiTurnRollbackContext,
        } = await import('/src/components/ai/workspace/ai-turn-changes-summary.tsx');
        const { initI18n } = await import('/src/locales/index.ts');
        await initI18n('zh-CN');

        const makeLargeFileContent = (index, lineCount) => Array.from(
          { length: lineCount },
          (_, line) => `export function module${index}Step${line}(input: number): number { return input + ${line}; }`,
        ).join('\n');

        const children = Array.from({ length: 30 }, (_, index) => {
          const isLargeNew = index % 5 === 0;
          return {
            kind: 'tool',
            key: `tool:${index}`,
            sourceKind: 'agent',
            sessionId: 'sess-stress',
            turnId: 'turn-stress',
            stepId: `step-${index}`,
            firstSeq: index * 2 + 1,
            lastSeq: index * 2 + 2,
            timestamp: new Date().toISOString(),
            callId: `call-${index}`,
            name: isLargeNew ? 'write_file' : 'apply_patch',
            nativeName: isLargeNew ? 'write_file' : 'apply_patch',
            title: null,
            summary: '',
            state: 'succeeded',
            effect: 'stateChange',
            durationMs: 42,
            detailRef: { kind: 'agentTool', sessionId: 'sess-stress', callId: `call-${index}`, turnId: 'turn-stress', stepId: `step-${index}` },
            evidenceRefs: [],
            input: isLargeNew
              ? { path: `src/features/group-${Math.floor(index / 5)}/large-file-${index}.ts`, content: makeLargeFileContent(index, 460) }
              : {
                  path: `src/features/group-${Math.floor(index / 5)}/service-${index}.ts`,
                  old_string: `export const value_${index} = 1;\nexport const flag_${index} = false;\n`,
                  new_string: `export const value_${index} = 2;\nexport const flag_${index} = true;\nexport const extra_${index} = 'ok';\n`,
                },
            output: null,
            error: null,
            target: null,
            idempotency: 'no',
            approval: null,
          };
        });

        const process = {
          kind: 'turnProcess',
          key: 'turn-process:stress',
          sourceKind: 'agent',
          sessionId: 'sess-stress',
          turnId: 'turn-stress',
          stepId: null,
          firstSeq: 1,
          lastSeq: 65,
          timestamp: new Date().toISOString(),
          status: 'completed',
          answerGeneration: 'req-stress',
          hasStartBoundary: true,
          hasEndBoundary: true,
          childKeys: children.map((child) => child.key),
          children,
        };

        const host = document.getElementById('root');
        createRoot(host).render(
          React.createElement(
            AiTurnRollbackContext.Provider,
            { value: () => {} },
            React.createElement(
              'div',
              { style: { padding: '12px', height: '100%', overflow: 'auto' } },
              React.createElement(AiTurnChangesSummary, { process }),
            ),
          ),
        );
      });

      const context = `chromium/${width}`;
      await page.locator('.ai-turn-changes-trigger').click();

      // Open the 21st file (a 460-line new file: index 20) and verify fast open + focused expansion.
      const targetPath = 'src/features/group-4/large-file-20.ts';
      const openElapsedMs = await page.evaluate(async (path) => {
        const button = document.querySelector(`button.ai-turn-changes-file[aria-label*="${path}"]`);
        const start = performance.now();
        button.click();
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
        return performance.now() - start;
      }, targetPath);

      const dialog = page.locator('[role="dialog"]');
      await dialog.waitFor();
      assert.ok(openElapsedMs < 500, `${context}: opening 30-file review took ${openElapsedMs.toFixed(1)}ms`);

      const initialState = await dialog.evaluate((el, path) => {
        const header = el.querySelector('.ai-turn-changes-dialog-header');
        const headerRect = header.getBoundingClientRect();
        const expandedTriggers = el.querySelectorAll('.ai-turn-changes-review-trigger[aria-expanded="true"]');
        const bodies = el.querySelectorAll('[data-ai-turn-changes-file-body]');
        const targetSection = el.querySelector(`[data-ai-turn-changes-review-file="${path}"]`);
        const targetRect = targetSection.getBoundingClientRect();
        const viewport = el.querySelector('[data-slot="scroll-area-viewport"]');
        const viewportRect = viewport.getBoundingClientRect();
        const addedRows = targetSection.querySelectorAll('[data-diff="added"]').length;
        const paginationBar = targetSection.querySelector('[data-diff-pagination]');
        const rollbackBtn = el.querySelector('button[aria-label]');
        return {
          headerHeight: Math.round(headerRect.height),
          expandedCount: expandedTriggers.length,
          bodyCount: bodies.length,
          targetVisible: targetRect.top >= viewportRect.top - 2 && targetRect.top < viewportRect.bottom,
          addedRows,
          hasPagination: Boolean(paginationBar),
          hasHeader: Boolean(rollbackBtn),
        };
      }, targetPath);

      assert.equal(initialState.headerHeight, 40, `${context}: overlay header must stay single-row 40px`);
      assert.equal(initialState.expandedCount, 1, `${context}: large review should only expand selected file initially`);
      assert.equal(initialState.bodyCount, 1, `${context}: only selected file body should mount initially`);
      assert.equal(initialState.targetVisible, true, `${context}: selected file should scroll into view immediately`);
      assert.equal(initialState.addedRows, 200, `${context}: large new file should cap initial rows at 200`);
      assert.equal(initialState.hasPagination, true, `${context}: pagination fold bar should appear for 460-line file`);

      // Wait for chunked syntax highlighting to colorize the visible lines.
      await page.waitForFunction(
        (path) => {
          const section = document.querySelector(`[data-ai-turn-changes-review-file="${path}"]`);
          return Boolean(section && section.querySelectorAll('.hljs-keyword').length > 20);
        },
        targetPath,
        { timeout: 3000 },
      );

      // Verify diff code lines are drag-selectable inside the review overlay while line numbers stay unselectable.
      const diffSelectionCheck = await dialog.evaluate((el, path) => {
        const section = el.querySelector(`[data-ai-turn-changes-review-file="${path}"]`);
        const lineNum = section.querySelector('.ai-diff-line-number');
        const codeCell = section.querySelector('.ai-diff-code');
        const keyword = section.querySelector('.ai-diff-code .hljs-keyword');
        return {
          lineNumUserSelect: getComputedStyle(lineNum).userSelect,
          codeUserSelect: getComputedStyle(codeCell).userSelect,
          keywordUserSelect: getComputedStyle(keyword).userSelect,
        };
      }, targetPath);
      assert.equal(diffSelectionCheck.lineNumUserSelect, 'none', `${context}: diff line numbers must remain unselectable`);
      assert.equal(diffSelectionCheck.codeUserSelect, 'text', `${context}: diff code cell must be selectable`);
      assert.equal(diffSelectionCheck.keywordUserSelect, 'text', `${context}: highlighted tokens inside diff code must be selectable`);

      const targetSection = dialog.locator(`[data-ai-turn-changes-review-file="${targetPath}"]`);
      const firstCodeBox = await targetSection.locator('.ai-diff-code').nth(0).boundingBox();
      const secondCodeBox = await targetSection.locator('.ai-diff-code').nth(1).boundingBox();
      assert.ok(firstCodeBox && secondCodeBox, `${context}: diff code lines should have visible bounding boxes`);
      await page.mouse.move(firstCodeBox.x + 14, firstCodeBox.y + firstCodeBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(Math.min(width - 16, secondCodeBox.x + 260), secondCodeBox.y + secondCodeBox.height / 2, { steps: 8 });
      await page.mouse.up();
      const selectedDiffText = await page.evaluate(() => window.getSelection()?.toString() ?? '');
      assert.ok(
        selectedDiffText.includes('module20Step0') && selectedDiffText.includes('\n') && selectedDiffText.includes('module20Step1'),
        `${context}: dragging across diff code lines should select multi-line code without line numbers (got=${JSON.stringify(selectedDiffText)})`,
      );
      assert.ok(
        !/^\s*1\b/.test(selectedDiffText) && !/\n\s*2\b/.test(selectedDiffText),
        `${context}: selected diff text must not include line numbers (got=${JSON.stringify(selectedDiffText)})`,
      );
      await page.evaluate(() => window.getSelection()?.removeAllRanges());

      // Verify the diff section uses the same shared ScrollArea scrollbar styling as the outer vertical scrollbar.
      const scrollbarParity = await dialog.evaluate((el, path) => {
        const outerScrollbar = el.querySelector(':scope > [data-slot="scroll-area"] > [data-slot="scroll-area-scrollbar"][data-orientation="vertical"]');
        const outerThumb = outerScrollbar?.querySelector('[data-slot="scroll-area-thumb"]');
        const section = el.querySelector(`[data-ai-turn-changes-review-file="${path}"]`);
        const diffScrollArea = section?.querySelector('.ai-diff-content[data-slot="scroll-area"]');
        const diffViewport = diffScrollArea?.querySelector('[data-slot="scroll-area-viewport"]');
        const innerScrollbar = diffScrollArea?.querySelector(':scope > [data-slot="scroll-area-scrollbar"][data-orientation="horizontal"]');
        const innerThumb = innerScrollbar?.querySelector('[data-slot="scroll-area-thumb"]');
        const paginationBar = section?.querySelector('[data-diff-pagination]');
        const outerBarRect = outerScrollbar?.getBoundingClientRect();
        const outerThumbRect = outerThumb?.getBoundingClientRect();
        const innerBarRect = innerScrollbar?.getBoundingClientRect();
        const innerThumbRect = innerThumb?.getBoundingClientRect();
        const paginationRect = paginationBar?.getBoundingClientRect();
        return {
          hasDiffScrollArea: Boolean(diffScrollArea),
          viewportOverflowY: diffViewport ? getComputedStyle(diffViewport).overflowY : null,
          hasHorizontalOverflow: Boolean(diffViewport && diffViewport.scrollWidth > diffViewport.clientWidth),
          hasHorizontalScrollbar: Boolean(innerScrollbar && innerThumb),
          outerBarWidth: outerBarRect ? Math.round(outerBarRect.width) : null,
          outerThumbWidth: outerThumbRect ? Math.round(outerThumbRect.width) : null,
          outerThumbBg: outerThumb ? getComputedStyle(outerThumb).backgroundColor : null,
          outerThumbRadius: outerThumb ? getComputedStyle(outerThumb).borderRadius : null,
          outerBarOpacity: outerScrollbar ? getComputedStyle(outerScrollbar).opacity : null,
          innerBarHeight: innerBarRect ? Math.round(innerBarRect.height) : null,
          innerThumbHeight: innerThumbRect ? Math.round(innerThumbRect.height) : null,
          innerThumbBg: innerThumb ? getComputedStyle(innerThumb).backgroundColor : null,
          innerThumbRadius: innerThumb ? getComputedStyle(innerThumb).borderRadius : null,
          innerBarOpacity: innerScrollbar ? getComputedStyle(innerScrollbar).opacity : null,
          innerThumbLeftInset: innerBarRect && innerThumbRect ? Math.round(innerThumbRect.left - innerBarRect.left) : null,
          paginationClearOfScrollbar: paginationRect && innerBarRect ? paginationRect.bottom <= innerBarRect.top + 0.5 : null,
        };
      }, targetPath);
      assert.equal(scrollbarParity.hasDiffScrollArea, true, `${context}: diff content must use shared ScrollArea`);
      assert.equal(scrollbarParity.viewportOverflowY, 'hidden', `${context}: embedded diff viewport must delegate vertical scroll`);
      if (width === 380) {
        assert.equal(scrollbarParity.hasHorizontalOverflow, true, `${context}: 380px viewport should overflow horizontally`);
      }
      if (scrollbarParity.hasHorizontalOverflow) {
        assert.equal(scrollbarParity.hasHorizontalScrollbar, true, `${context}: horizontal ScrollArea scrollbar must render on overflow`);
        assert.equal(scrollbarParity.innerBarHeight, scrollbarParity.outerBarWidth, `${context}: horizontal and vertical scrollbar track sizes must match`);
        assert.equal(scrollbarParity.innerThumbHeight, scrollbarParity.outerThumbWidth, `${context}: horizontal and vertical scrollbar thumb thicknesses must match`);
        assert.equal(scrollbarParity.innerThumbBg, scrollbarParity.outerThumbBg, `${context}: horizontal and vertical scrollbar thumb colors must match`);
        assert.equal(scrollbarParity.innerThumbRadius, scrollbarParity.outerThumbRadius, `${context}: horizontal and vertical scrollbar thumb radii must match`);
        assert.equal(scrollbarParity.innerBarOpacity, scrollbarParity.outerBarOpacity, `${context}: horizontal and vertical scrollbar visibility must match`);
        assert.equal(scrollbarParity.innerThumbLeftInset, 2, `${context}: horizontal scrollbar thumb must keep 2px inset padding`);
        assert.equal(scrollbarParity.paginationClearOfScrollbar, true, `${context}: pagination fold bar must stay clear of horizontal scrollbar`);

        // Verify horizontal scrolling works and keeps sticky fold bar pinned to the viewport left edge.
        const diffViewport = targetSection.locator('.ai-diff-content [data-slot="scroll-area-viewport"]');
        const viewportRect = await diffViewport.boundingBox();
        const foldBefore = await targetSection.locator('.ai-diff-fold-bar').boundingBox();
        await diffViewport.evaluate((el) => { el.scrollLeft = 120; });
        const scrollState = await diffViewport.evaluate((el) => el.scrollLeft);
        const foldAfter = await targetSection.locator('.ai-diff-fold-bar').boundingBox();
        assert.ok(scrollState > 0, `${context}: diff viewport must scroll horizontally`);
        assert.ok(
          viewportRect && foldBefore && foldAfter && Math.abs(foldAfter.x - viewportRect.x) <= 1 && foldAfter.x > foldBefore.x - scrollState + 10,
          `${context}: fold bar must stay sticky during horizontal scroll (before=${foldBefore?.x}, after=${foldAfter?.x}, viewportX=${viewportRect?.x}, scrollLeft=${scrollState})`,
        );
        await diffViewport.evaluate((el) => { el.scrollLeft = 0; });
      }

      // Verify jump-to-file popover scrolls for 30 files, keeps scrollbar flush to the popover edge without overlapping counts, and filters/jumps properly.
      await page.getByTestId('turn-changes-jump-trigger').click();
      const jumpPopover = page.locator('.ai-turn-changes-jump-popover');
      const jumpViewport = jumpPopover.locator('[data-slot="scroll-area-viewport"]');
      await jumpViewport.waitFor();
      await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== 'running'));
      const jumpLayout = await jumpPopover.evaluate((popover) => {
        const popoverRect = popover.getBoundingClientRect();
        const popoverStyle = getComputedStyle(popover);
        const searchGroup = popover.querySelector('.ai-turn-changes-jump-search');
        const searchStyle = getComputedStyle(searchGroup);
        const searchInput = popover.querySelector('input[type="search"]');
        const searchInputStyle = getComputedStyle(searchInput);
        const separator = popover.querySelector('[data-slot="separator"]');
        const separatorRect = separator.getBoundingClientRect();
        const scrollArea = popover.querySelector('[data-slot="scroll-area"]');
        const viewport = popover.querySelector('[data-slot="scroll-area-viewport"]');
        const scrollbar = popover.querySelector('[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]');
        const scrollbarRect = scrollbar.getBoundingClientRect();
        const firstItem = popover.querySelector('.ai-turn-changes-jump-item');
        const firstItemRect = firstItem.getBoundingClientRect();
        const firstCounts = firstItem.querySelector('.ai-turn-changes-counts');
        const firstCountsRect = firstCounts.getBoundingClientRect();
        const addedColor = getComputedStyle(firstItem.querySelector('[data-diff-count="added"]')).color;
        const removedColor = getComputedStyle(firstItem.querySelector('[data-diff-count="removed"]')).color;
        const basenameColor = getComputedStyle(firstItem.querySelector('.ai-turn-changes-basename')).color;
        const dirColor = getComputedStyle(firstItem.querySelector('.ai-turn-changes-dir')).color;
        return {
          popoverPadding: popoverStyle.padding,
          popoverRight: popoverRect.right,
          searchFocused: document.activeElement === searchInput,
          searchBorder: searchStyle.borderWidth,
          searchShadow: searchStyle.boxShadow,
          searchOutline: searchStyle.outlineStyle,
          searchInputOutline: searchInputStyle.outlineStyle,
          searchFontSize: searchInputStyle.fontSize,
          separatorInsetLeft: Math.round(separatorRect.left - popoverRect.left),
          separatorInsetRight: Math.round(popoverRect.right - separatorRect.right),
          hasOverflowY: scrollArea.hasAttribute('data-has-overflow-y'),
          clientHeight: viewport.clientHeight,
          scrollHeight: viewport.scrollHeight,
          scrollbarRightGap: Math.abs(popoverRect.right - scrollbarRect.right),
          scrollbarLeft: scrollbarRect.left,
          firstItemRight: firstItemRect.right,
          firstCountsRight: firstCountsRect.right,
          addedColor,
          removedColor,
          basenameColor,
          dirColor,
        };
      });
      assert.equal(jumpLayout.popoverPadding, '0px', `${context}: jump popover must use full-bleed scroll surface`);
      assert.equal(jumpLayout.searchFocused, true, `${context}: opening jump menu focuses search input`);
      assert.equal(jumpLayout.searchBorder, '0px', `${context}: jump search input must be frameless`);
      assert.equal(jumpLayout.searchShadow, 'none', `${context}: jump search input must not show focus halo`);
      assert.equal(jumpLayout.searchOutline, 'none', `${context}: jump search group must not show focus outline`);
      assert.equal(jumpLayout.searchInputOutline, 'none', `${context}: jump search input must not show focus outline`);
      assert.equal(jumpLayout.searchFontSize, '13px', `${context}: jump search input uses 13px font size`);
      assert.equal(jumpLayout.separatorInsetLeft, 8, `${context}: separator inset left matches model menu`);
      assert.equal(jumpLayout.separatorInsetRight, 8, `${context}: separator inset right matches model menu`);
      assert.equal(jumpLayout.hasOverflowY, true, `${context}: 30-file jump list reports vertical overflow`);
      assert.ok(
        jumpLayout.clientHeight > 0 && jumpLayout.clientHeight <= 260 && jumpLayout.scrollHeight > jumpLayout.clientHeight,
        `${context}: jump menu list should scroll within max-h-64 (client=${jumpLayout.clientHeight}, scroll=${jumpLayout.scrollHeight})`,
      );
      assert.ok(
        jumpLayout.scrollbarRightGap <= 1,
        `${context}: jump menu scrollbar must sit flush against popover right edge (gap=${jumpLayout.scrollbarRightGap})`,
      );
      assert.ok(
        jumpLayout.firstItemRight <= jumpLayout.scrollbarLeft + 0.5,
        `${context}: jump item row must stay clear of vertical scrollbar (itemRight=${jumpLayout.firstItemRight}, scrollbarLeft=${jumpLayout.scrollbarLeft})`,
      );
      assert.ok(
        jumpLayout.firstCountsRight < jumpLayout.scrollbarLeft - 4,
        `${context}: diff counts must never overlap vertical scrollbar (countsRight=${jumpLayout.firstCountsRight}, scrollbarLeft=${jumpLayout.scrollbarLeft})`,
      );
      assert.notEqual(jumpLayout.addedColor, jumpLayout.basenameColor, `${context}: added count inherits semantic green token`);
      assert.notEqual(jumpLayout.removedColor, jumpLayout.basenameColor, `${context}: removed count inherits semantic red token`);
      assert.notEqual(jumpLayout.dirColor, jumpLayout.basenameColor, `${context}: directory inherits muted text token`);
      const filterInput = page.locator('[data-slot="popover-content"] input[type="search"]');
      await filterInput.fill('service-29');
      await filterInput.press('Enter');
      await page.waitForFunction(
        () => {
          const section = document.querySelector('[data-ai-turn-changes-review-file="src/features/group-5/service-29.ts"]');
          return Boolean(section && section.querySelector('[data-ai-turn-changes-file-body]'));
        },
        { timeout: 2000 },
      );

      // Click "Expand all" and verify viewport lazy virtualization keeps mounted bodies bounded.
      await page.getByTestId('turn-changes-toggle-all').click();
      await page.waitForTimeout(250);
      const expandAllStats = await dialog.evaluate((el) => {
        const expandedTriggers = el.querySelectorAll('.ai-turn-changes-review-trigger[aria-expanded="true"]').length;
        const mountedBodies = el.querySelectorAll('[data-ai-turn-changes-file-body]').length;
        const placeholders = el.querySelectorAll('[data-ai-turn-changes-placeholder]').length;
        return { expandedTriggers, mountedBodies, placeholders };
      });
      assert.equal(expandAllStats.expandedTriggers, 30, `${context}: all 30 files should be logically expanded`);
      assert.ok(
        expandAllStats.mountedBodies < 20 && expandAllStats.placeholders > 0,
        `${context}: off-screen expanded files should stay virtualized as placeholders (mounted=${expandAllStats.mountedBodies}, placeholders=${expandAllStats.placeholders})`,
      );

      // Scroll back to the very top and verify the first large file mounts smoothly.
      await dialog.locator(':scope > [data-slot="scroll-area"] > [data-slot="scroll-area-viewport"]').evaluate((el) => { el.scrollTop = 0; });
      await page.waitForFunction(
        () => {
          const first = document.querySelector('[data-ai-turn-changes-review-file="src/features/group-0/large-file-0.ts"]');
          return Boolean(first && first.querySelector('[data-ai-turn-changes-file-body]'));
        },
        { timeout: 3000 },
      );

      assert.deepEqual(errors, [], `${context}: no runtime page errors`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
