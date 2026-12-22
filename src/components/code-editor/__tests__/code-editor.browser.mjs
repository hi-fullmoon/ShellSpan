import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium, webkit } from 'playwright';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const artifacts = join(root, 'artifacts/tests/code-editor');
await mkdir(artifacts, { recursive: true });

const server = await createServer({
  root,
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  cacheDir: join(artifacts, 'vite-cache'),
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': `${root}src/` } },
  server: { host: '127.0.0.1', port: 0, hmr: false },
});

server.middlewares.use('/code-editor-verify', async (_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(
    await server.transformIndexHtml(
      '/code-editor-verify',
      '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/components/code-editor/__tests__/code-editor.browser-entry.tsx"></script></body></html>',
    ),
  );
});

await server.listen();
const port = server.httpServer.address().port;
const url = `http://127.0.0.1:${port}/code-editor-verify`;

try {
  for (const engine of [chromium, webkit]) {
    const engineName = engine.name();
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ deviceScaleFactor: 2 });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(url);

      // 1. Verify Focus CodeEditor in light & dark themes at wide (960x680) and narrow (380x600).
      for (const theme of ['light', 'dark']) {
        for (const [width, height] of [[960, 680], [380, 600]]) {
          await page.setViewportSize({ width, height });
          await page.evaluate(
            async ({ theme }) => {
              const mod = await import('/src/components/code-editor/__tests__/code-editor.browser-entry.tsx');
              await mod.mountScene('editor', 'zh-CN', theme, { findOpen: true });
            },
            { theme },
          );
          await page.locator('.cm-editor .cm-content').waitFor();
          await page.waitForTimeout(250);

          // Check syntax highlighting, scrollability, and find bar containment.
          const metrics = await page.evaluate(() => {
            const scroller = document.querySelector('.cm-scroller');
            const content = document.querySelector('.cm-content');
            const findBar = document.querySelector('[data-slot="code-editor-find-bar"]');
            const baseColor = getComputedStyle(content).color;
            const coloredSpans = Array.from(content.querySelectorAll('span')).filter(
              (span) => getComputedStyle(span).color !== baseColor,
            );
            const findRect = findBar ? findBar.getBoundingClientRect() : null;
            return {
              canScrollY: scroller.scrollHeight > scroller.clientHeight,
              canScrollX: scroller.scrollWidth > scroller.clientWidth,
              coloredTokenCount: coloredSpans.length,
              findBarInBounds: Boolean(
                findRect
                && findRect.left >= 0
                && findRect.right <= window.innerWidth + 1,
              ),
              gutterCount: document.querySelectorAll('.cm-lineNumbers .cm-gutterElement').length,
            };
          });

          assert.ok(metrics.canScrollY, `${engineName}/${theme}/${width}: vertical scrolling must be active`);
          assert.ok(metrics.canScrollX, `${engineName}/${theme}/${width}: horizontal scrolling must be active`);
          assert.ok(metrics.coloredTokenCount > 5, `${engineName}/${theme}/${width}: syntax tokens must be highlighted`);
          assert.ok(metrics.findBarInBounds, `${engineName}/${theme}/${width}: find bar must stay inside viewport`);
          assert.ok(metrics.gutterCount > 5, `${engineName}/${theme}/${width}: line numbers gutter must render`);

          if (engineName === 'chromium') {
            await page.screenshot({
              path: join(artifacts, `editor-${theme}-${width}.png`),
            });
          }
        }
      }

      // 2. Verify typing, find/replace, and Mod+S save shortcut in Chromium & WebKit.
      await page.setViewportSize({ width: 960, height: 680 });
      await page.evaluate(async () => {
        const mod = await import('/src/components/code-editor/__tests__/code-editor.browser-entry.tsx');
        await mod.mountScene('editor', 'zh-CN', 'light', { findOpen: false });
      });
      const cmContent = page.locator('.cm-editor .cm-content');
      await cmContent.waitFor();
      await cmContent.click();
      const lengthBefore = Number(
        await page.locator('[data-slot="focus-file-preview-panel"]').getAttribute('data-doc-length'),
      );
      await page.keyboard.type('// edited\n');
      const lengthAfter = Number(
        await page.locator('[data-slot="focus-file-preview-panel"]').getAttribute('data-doc-length'),
      );
      assert.ok(lengthAfter > lengthBefore, `${engineName}: typing must update CodeEditor document`);

      const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
      await page.keyboard.press(`${modKey}+s`);
      await page.waitForTimeout(80);
      const saveCount = Number(
        await page.locator('[data-slot="focus-file-preview-panel"]').getAttribute('data-save-count'),
      );
      assert.equal(saveCount, 1, `${engineName}: Mod+S must trigger save handler`);

      // 3. Verify UnsavedChangesDialog modal rules (size="sm" buttons, no footer border-t, no text-balance).
      await page.evaluate(async () => {
        const mod = await import('/src/components/code-editor/__tests__/code-editor.browser-entry.tsx');
        await mod.mountScene('unsaved-dialog', 'zh-CN', 'light');
      });
      await page.locator('[data-slot="unsaved-changes-dialog"]').waitFor();
      const dialogMetrics = await page.evaluate(() => {
        const dialog = document.querySelector('[data-slot="unsaved-changes-dialog"]');
        const footer = dialog.querySelector('[data-slot="alert-dialog-footer"]');
        const desc = dialog.querySelector('[data-slot="alert-dialog-description"]');
        const buttons = Array.from(footer.querySelectorAll('button')).map((btn) => ({
          height: Math.round(btn.getBoundingClientRect().height),
          hasIcon: btn.querySelectorAll('svg').length > 0,
        }));
        return {
          footerBorderTop: getComputedStyle(footer).borderTopWidth,
          descTextWrap: getComputedStyle(desc).textWrap,
          buttons,
        };
      });
      assert.equal(dialogMetrics.footerBorderTop, '0px', `${engineName}: modal footer must not have border-t`);
      assert.notEqual(dialogMetrics.descTextWrap, 'balance', `${engineName}: description must use natural wrapping`);
      assert.notEqual(dialogMetrics.descTextWrap, 'pretty', `${engineName}: description must use natural wrapping`);
      for (const button of dialogMetrics.buttons) {
        assert.equal(button.height, 32, `${engineName}: modal buttons must use size="sm" (32px)`);
        assert.equal(button.hasIcon, false, `${engineName}: text buttons must not add decorative icons`);
      }

      // 4. Verify SFTP Preview Dialog edit flow + dirty close guard.
      await page.setViewportSize({ width: 1080, height: 760 });
      await page.evaluate(async () => {
        const mod = await import('/src/components/code-editor/__tests__/code-editor.browser-entry.tsx');
        await mod.mountScene('sftp-edit', 'zh-CN', 'light');
      });
      await page.locator('[data-slot="sftp-preview-edit"]').click();
      await page.locator('[data-slot="code-editor"] .cm-content').waitFor();
      await page.locator('[data-slot="code-editor"] .cm-content').click();
      await page.keyboard.type('# updated\n');
      await page.locator('[data-slot="sftp-preview-dirty"]').waitFor();
      if (engineName === 'chromium') {
        await page.screenshot({ path: join(artifacts, 'sftp-edit-light.png') });
      }

      // Clicking close with unsaved edits must show UnsavedChangesDialog.
      await page.locator('[data-slot="dialog-close"]').click();
      await page.locator('[data-slot="unsaved-changes-dialog"]').waitFor();

      assert.deepEqual(errors, [], `${engineName}: browser scenes must render with zero page errors`);
    } finally {
      await browser.close();
    }
  }
} finally {
  await server.close();
}
