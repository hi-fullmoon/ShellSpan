import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium, errors, webkit } from 'playwright';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const output = `${root}artifacts/tests/dropdown-menu-overflow-tooltip`;
const entry = '/src/components/ui/__tests__/dropdown-menu-overflow-tooltip.browser-entry.tsx';

const server = await createServer({
  root,
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  cacheDir: `${output}/vite-cache`,
  optimizeDeps: { entries: [entry.slice(1)] },
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': `${root}src` } },
  server: { host: '127.0.0.1', port: 0, hmr: false },
});

server.middlewares.use('/dropdown-menu-overflow-tooltip', async (_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end(await server.transformIndexHtml(
    '/dropdown-menu-overflow-tooltip',
    `<html><body><div id="root"></div><script type="module" src="${entry}"></script></body></html>`,
  ));
});

await mkdir(output, { recursive: true });
await server.listen();

const url = `http://127.0.0.1:${server.httpServer.address().port}/dropdown-menu-overflow-tooltip`;

try {
  for (const [engineName, engine] of [['chromium', chromium], ['webkit', webkit]]) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ deviceScaleFactor: 2 });
      const pageErrors = [];
      page.on('pageerror', error => pageErrors.push(error.message));

      for (const width of [1280, 380]) {
        await page.setViewportSize({ width, height: 720 });
        await page.goto(url);
        const { longA, longB, short } = await page.evaluate(async (modulePath) => (await import(modulePath)).mount(), entry);

        const tooltip = page.locator('[data-slot="tooltip-content"]');
        const addItem = page.getByRole('menuitem', { name: '添加书签', exact: true });
        const itemA = page.getByRole('menuitem', { name: longA, exact: true });
        const itemB = page.getByRole('menuitem', { name: longB, exact: true });
        const shortItem = page.getByRole('menuitem', { name: short, exact: true });

        await itemA.waitFor({ state: 'visible' });

        // Verify real ellipsis truncation on the two long bookmarks and no truncation on the short one.
        for (const [locator, expectedTruncated] of [[itemA, true], [itemB, true], [shortItem, false]]) {
          const isTruncated = await locator.locator('span.truncate').evaluate((el) =>
            el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis',
          );
          assert.equal(isTruncated, expectedTruncated, `${engineName} (${width}px): unexpected truncation state`);
        }

        // Non-truncated items must not show a tooltip.
        await addItem.hover();
        await assert.rejects(tooltip.waitFor({ state: 'visible', timeout: 500 }), errors.TimeoutError,
          `${engineName} (${width}px): non-truncated action item must not show tooltip`);

        await shortItem.hover();
        await assert.rejects(tooltip.waitFor({ state: 'visible', timeout: 500 }), errors.TimeoutError,
          `${engineName} (${width}px): non-truncated bookmark must not show tooltip`);

        // Hovering truncated bookmark A shows its full text inside the viewport.
        await itemA.hover();
        await tooltip.waitFor({ state: 'visible', timeout: 3000 });
        await tooltip.evaluate((element) =>
          Promise.all(element.getAnimations().map((animation) => animation.finished)),
        );
        assert.equal(await tooltip.textContent(), longA);
        const tooltipMetrics = await tooltip.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return {
            x: box.x,
            y: box.y,
            width: box.width,
            height: box.height,
            right: box.right,
            bottom: box.bottom,
            opacity: style.opacity,
          };
        });
        assert.equal(tooltipMetrics.opacity, '1', `${engineName} (${width}px): tooltip must finish fading in`);
        assert.ok(
          tooltipMetrics.x >= 0 && tooltipMetrics.right <= width && tooltipMetrics.y >= 0 && tooltipMetrics.bottom <= 720,
          `${engineName} (${width}px): tooltip A must stay within viewport`,
        );

        await page.screenshot({ path: `${output}/${engineName}-${width}.png` });

        // Moving to truncated bookmark B switches the tooltip cleanly.
        await itemB.hover();
        await page.waitForFunction(
          (expected) => document.querySelector('[data-slot="tooltip-content"]')?.textContent === expected,
          longB,
          { timeout: 3000 },
        );

        // Moving onto the sibling remove button closes the bookmark path tooltip.
        const removeBtn = page.getByRole('button', { name: `移除书签 ${longB}` });
        await removeBtn.hover();
        await tooltip.waitFor({ state: 'hidden', timeout: 3000 });

        // Clicking a truncated item still selects it and closes menu + tooltip.
        await itemA.hover();
        await tooltip.waitFor({ state: 'visible', timeout: 3000 });
        await itemA.click();
        assert.equal(await page.getByTestId('selected-bookmark').textContent(), longA);
        await tooltip.waitFor({ state: 'hidden', timeout: 3000 });
      }

      assert.deepEqual(pageErrors, [], `${engineName}: unexpected page errors`);
    } finally {
      await browser.close();
    }
  }
} finally {
  await server.close();
}
