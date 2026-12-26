import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium, webkit } from 'playwright';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const documentText = await readFile(new URL('../../../../AGENTS.md', import.meta.url), 'utf8');
function parseColorAlpha(cssColor) {
  const rgba = cssColor.match(/^rgba?\(([^)]+)\)$/);
  if (rgba) {
    const parts = rgba[1].split(/[,/]/).map(part => part.trim()).filter(Boolean);
    return parts.length === 4 ? Number.parseFloat(parts[3]) : 1;
  }
  const srgb = cssColor.match(/^color\(srgb\s+([^)]+)\)$/);
  if (srgb) {
    const slash = srgb[1].split('/');
    return slash.length === 2 ? Number.parseFloat(slash[1]) : 1;
  }
  return 1;
}
const server = await createServer({ root, configFile: false, appType: 'custom', logLevel: 'error',
  cacheDir: `/tmp/shellspan-latest-button-${process.pid}`,
  plugins: [react(), tailwindcss()], resolve: { alias: { '@': `${root}src` } },
  server: { host: '127.0.0.1', port: 0, hmr: false } });
server.middlewares.use('/__latest', async (_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end(await server.transformIndexHtml('/__latest', '<html><body><div id="root"></div><script type="module" src="/src/components/ai/__tests__/ai-turn-anchor.browser.tsx"></script></body></html>'));
});
try {
  await server.listen();
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      for (const width of [360, 900]) {
        const page = await browser.newPage({ viewport: { width, height: 700 } });
        page.setDefaultTimeout(5000);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__latest`);
        await page.waitForFunction(() => Boolean(window.renderDocumentTurn));
        for (const generating of [true, false]) {
          if (generating) {
            await page.evaluate(text => window.renderDocumentTurn(text, false), documentText);
            await page.locator('[data-slot="message-scroller"]:not(.invisible)').waitFor();
            await page.locator('button[aria-expanded="false"][aria-controls]').last().click();
          } else {
            await page.evaluate(text => window.renderScrollingDocument(text, false), documentText);
            await page.locator('[data-slot="message-scroller"]:not(.invisible)').waitFor();
          }
          const viewport = page.locator('[data-message-scroller-viewport]');
          const jump = page.locator('[data-slot="message-scroller-button"]');
          await viewport.hover();
          await page.mouse.wheel(0, -30000);
          await page.waitForFunction(() => document.querySelector('[data-message-scroller-viewport]').scrollTop < 2);
          await jump.waitFor({ state: 'visible' });
          assert.equal(await jump.locator('.ai-scroll-loading').count(), generating ? 1 : 0);
          await page.mouse.wheel(0, 30000);
          await page.waitForFunction(() => {
            const viewport = document.querySelector('[data-message-scroller-viewport]');
            return Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop) <= 1;
          });
          const geometry = await jump.evaluate(button => ({
            active: button.dataset.active, className: button.className, display: getComputedStyle(button).display,
            viewportDistance: (() => { const viewport = document.querySelector('[data-message-scroller-viewport]');
              return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop; })(),
          }));
          assert.equal(await jump.isVisible(), false, `Bottom navigation must hide at the actual bottom: ${JSON.stringify(geometry)}`);
          await viewport.hover();
          await page.mouse.wheel(0, -30000);
          await page.waitForFunction(() => {
            const viewport = document.querySelector('[data-message-scroller-viewport]');
            return viewport.scrollTop < 2;
          });
          await jump.waitFor({ state: 'visible' });
          if (!generating) {
            for (const theme of ['light', 'dark']) {
              await page.evaluate((nextTheme) => {
                if (nextTheme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
                else document.documentElement.removeAttribute('data-theme');
              }, theme);
              await viewport.hover({ position: { x: 16, y: 16 } });
              await page.waitForTimeout(240);
              const rest = await jump.evaluate((button) => {
                const style = getComputedStyle(button);
                const rect = button.getBoundingClientRect();
                return {
                  bg: style.backgroundColor, color: style.color,
                  borderWidth: style.borderTopWidth, borderColor: style.borderTopColor,
                  shadow: style.boxShadow, width: rect.width, height: rect.height,
                };
              });
              await jump.hover();
              await page.waitForTimeout(240);
              const hovered = await jump.evaluate((button) => {
                const style = getComputedStyle(button);
                const rect = button.getBoundingClientRect();
                return {
                  bg: style.backgroundColor, color: style.color,
                  borderColor: style.borderTopColor, shadow: style.boxShadow,
                  width: rect.width, height: rect.height,
                };
              });
              assert.equal(rest.borderWidth, '1px', `${engine.name()} ${width}px ${theme}: floating jump button must render a 1px border`);
              assert.equal(parseColorAlpha(rest.bg), 1, `${engine.name()} ${width}px ${theme}: rest background must be opaque (${rest.bg})`);
              assert.equal(parseColorAlpha(hovered.bg), 1, `${engine.name()} ${width}px ${theme}: hover background must stay opaque over text (${hovered.bg})`);
              assert.notEqual(hovered.bg, rest.bg, `${engine.name()} ${width}px ${theme}: hover background must change`);
              assert.notEqual(hovered.color, rest.color, `${engine.name()} ${width}px ${theme}: hover icon color must sharpen`);
              assert.notEqual(hovered.borderColor, rest.borderColor, `${engine.name()} ${width}px ${theme}: hover border must intensify`);
              assert.notEqual(hovered.shadow, rest.shadow, `${engine.name()} ${width}px ${theme}: hover shadow must elevate`);
              assert.equal(hovered.width, rest.width, `${engine.name()} ${width}px ${theme}: hover must not shift button width`);
              assert.equal(hovered.height, rest.height, `${engine.name()} ${width}px ${theme}: hover must not shift button height`);
            }
            await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
          }
          await jump.click();
          await jump.waitFor({ state: 'hidden' });
        }
        assert.deepEqual(errors, []);
        await page.screenshot({ path: `/tmp/shellspan-latest-button-${engine.name()}-${width}.png` });
        await page.close();
      }
    } finally { await browser.close(); }
  }
} finally { await server.close(); }
