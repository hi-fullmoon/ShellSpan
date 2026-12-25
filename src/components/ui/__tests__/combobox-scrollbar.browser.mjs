import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const screenshotDir = process.env.SHELLSPAN_SCREENSHOT_DIR;

const server = await createServer({
  configFile: false,
  root,
  appType: 'custom',
  logLevel: 'error',
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': `${root}src` } },
  server: { host: '127.0.0.1', port: 0 },
});
server.middlewares.use('/__combobox_scrollbar', async (_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end(
    await server.transformIndexHtml(
      '/__combobox_scrollbar',
      '<!doctype html><html><body><div id="root"></div></body></html>',
    ),
  );
});

async function launchBrowser() {
  for (const options of [
    { ignoreDefaultArgs: ['--hide-scrollbars'] },
    { channel: 'chrome', ignoreDefaultArgs: ['--hide-scrollbars'] },
    { channel: 'msedge', ignoreDefaultArgs: ['--hide-scrollbars'] },
  ]) {
    try {
      return await chromium.launch(options);
    } catch {
      // Fall back to a system Chromium channel when Playwright's bundled browser is absent.
    }
  }
  return chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
}

try {
  await server.listen();
  const browser = await launchBrowser();
  try {
    for (const theme of ['light', 'dark']) {
      for (const viewport of [
        { name: 'wide', width: 1024, height: 760 },
        { name: 'narrow-short', width: 380, height: 420 },
      ]) {
        const page = await browser.newPage({ viewport });
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__combobox_scrollbar`);
        await page.evaluate(async (activeTheme) => {
          document.documentElement.dataset.theme = activeTheme;
          const { default: React } = await import('/@id/react');
          const { default: ReactDOM } = await import('/@id/react-dom/client');
          await import('/src/styles/base.css');
          const { initI18n } = await import('/src/locales/index.ts');
          await initI18n('zh-CN');
          const { ProviderSetupDialog } = await import('/src/components/ai/provider-setup-dialog.tsx');
          ReactDOM.createRoot(document.getElementById('root')).render(
            React.createElement(ProviderSetupDialog, {
              open: true,
              provider: null,
              onOpenChange: () => {},
              onSaved: () => {},
            }),
          );
        }, theme);

        const input = page.locator('#ai-new-provider-preset');
        await input.waitFor();
        await input.click();
        const list = page.locator('[data-slot="combobox-list"]');
        await list.waitFor();
        await page.waitForFunction(() => {
          const popup = document.querySelector('[data-slot="combobox-content"]');
          return Boolean(popup) && popup.getAnimations().every((animation) => animation.playState !== 'running');
        });

        const overflowMetrics = await list.evaluate((element) => {
          const popup = element.closest('[data-slot="combobox-content"]');
          const popupRect = popup.getBoundingClientRect();
          const listRect = element.getBoundingClientRect();
          const firstItem = element.querySelector('[data-slot="combobox-item"]');
          const badge = firstItem?.querySelector('[data-slot="badge"]');
          const badgeRect = badge?.getBoundingClientRect();
          const style = getComputedStyle(element);
          const scrollbarStyle = getComputedStyle(element, '::-webkit-scrollbar');
          const thumbStyle = getComputedStyle(element, '::-webkit-scrollbar-thumb');
          return {
            overflowY: style.overflowY,
            overflowX: style.overflowX,
            clientHeight: element.clientHeight,
            scrollHeight: element.scrollHeight,
            scrollbarSpace: element.offsetWidth - element.clientWidth,
            scrollbarDisplay: scrollbarStyle.display,
            scrollbarWidth: scrollbarStyle.width,
            thumbBg: thumbStyle.backgroundColor,
            popupRight: popupRect.right,
            listRight: listRect.right,
            popupBottom: popupRect.bottom,
            listBottom: listRect.bottom,
            badgeRight: badgeRect?.right ?? 0,
            scrollbarLeftEdge: listRect.right - (element.offsetWidth - element.clientWidth),
          };
        });

        assert.equal(overflowMetrics.overflowY, 'auto', `${theme}/${viewport.name}: overflowY`);
        assert.equal(overflowMetrics.overflowX, 'hidden', `${theme}/${viewport.name}: overflowX`);
        assert.ok(overflowMetrics.scrollHeight > overflowMetrics.clientHeight, `${theme}/${viewport.name}: should overflow`);
        assert.notEqual(overflowMetrics.scrollbarDisplay, 'none', `${theme}/${viewport.name}: scrollbar must not be hidden`);
        assert.equal(overflowMetrics.scrollbarWidth, '8px', `${theme}/${viewport.name}: scrollbar width`);
        assert.equal(overflowMetrics.scrollbarSpace, 8, `${theme}/${viewport.name}: scrollbar must reserve 8px`);
        assert.notEqual(
          overflowMetrics.thumbBg,
          'rgba(0, 0, 0, 0)',
          `${theme}/${viewport.name}: scrollbar thumb must be visible on open without hover`,
        );
        assert.ok(
          Math.abs(overflowMetrics.popupRight - overflowMetrics.listRight) <= 1,
          `${theme}/${viewport.name}: scrollbar must sit flush with popup right edge`,
        );
        assert.ok(
          overflowMetrics.listBottom <= overflowMetrics.popupBottom + 1,
          `${theme}/${viewport.name}: list must stay inside popup available height`,
        );
        assert.ok(
          overflowMetrics.badgeRight < overflowMetrics.scrollbarLeftEdge,
          `${theme}/${viewport.name}: row badge must stay clear of scrollbar`,
        );

        if (screenshotDir) {
          await page.screenshot({ path: path.join(screenshotDir, `combobox-${theme}-${viewport.name}.png`) });
        }

        await list.hover();
        await page.mouse.wheel(0, 240);
        await page.waitForFunction(() => document.querySelector('[data-slot="combobox-list"]').scrollTop > 0);

        await input.fill('Ollama');
        await page.waitForFunction(() => document.querySelectorAll('[data-slot="combobox-item"]').length === 1);
        const nonOverflowMetrics = await list.evaluate((element) => ({
          scrollHeight: element.scrollHeight,
          clientHeight: element.clientHeight,
          scrollbarSpace: element.offsetWidth - element.clientWidth,
        }));
        assert.equal(
          nonOverflowMetrics.scrollHeight,
          nonOverflowMetrics.clientHeight,
          `${theme}/${viewport.name}: filtered single-item list should not overflow`,
        );
        assert.equal(
          nonOverflowMetrics.scrollbarSpace,
          0,
          `${theme}/${viewport.name}: non-overflowing list should not reserve scrollbar track`,
        );

        assert.deepEqual(errors, [], `${theme}/${viewport.name}: page errors`);
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
