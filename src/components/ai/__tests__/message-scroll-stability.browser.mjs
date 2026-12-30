import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium, webkit } from 'playwright';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const documents = await Promise.all([
  'README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'docs/releasing.md',
  'protocol/agent/runtime/turn-and-task-plan.md',
].map(async name => ({ name, text: await readFile(join(root, name), 'utf8') })));
const contributing = documents.find(({ name }) => name === 'CONTRIBUTING.md');
const excerpt = { ...contributing, text: contributing.text.split('## Generated Artifacts')[0] };
const server = await createServer({
  configFile: false, root, appType: 'custom',
  cacheDir: `${root}artifacts/tests/message-scroll-stability/vite-cache`,
  optimizeDeps: { entries: ['src/components/ai/__tests__/message-scroll-stability.browser.tsx'] },
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': `${root}src/` } },
  server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
});
server.middlewares.use('/__scroll-stability', async (_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end(await server.transformIndexHtml('/__scroll-stability',
    '<html><body><div id="root"></div><script type="module" src="/src/components/ai/__tests__/message-scroll-stability.browser.tsx"></script></body></html>'));
});
await server.listen();
const address = server.httpServer.address();
assert.ok(address && typeof address !== 'string');

try {
  for (const browserType of [chromium, webkit]) {
    const browser = await browserType.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
    try {
      for (const width of [420, 900]) {
        const page = await browser.newPage({ viewport: { width, height: 720 } });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(`http://127.0.0.1:${address.port}/__scroll-stability`);
        await page.waitForFunction(() => Boolean(window.renderScrollDocuments));
        const viewport = page.locator('[data-message-scroller-viewport]');
        const scrollbar = page.locator('[data-slot="message-scroller"] > [data-slot="scroll-area-scrollbar"]');
        const layout = () => viewport.evaluate(element => {
          const content = element.querySelector('[data-slot="message-scroller-content"]').getBoundingClientRect();
          return {
            overflowing: element.scrollHeight > element.clientHeight,
            width: element.clientWidth,
            offsetWidth: element.offsetWidth,
            contentWidth: content.width,
            contentLeft: content.left,
          };
        });
        for (const scope of ['agent', 'workbench', 'terminal']) {
          await page.evaluate(({ excerpt, scope }) => window.renderScrollDocuments([excerpt], { scope }), { excerpt, scope });
          await page.locator('[data-slot="message-scroller"]:not(.invisible)').waitFor();
          await page.evaluate(() => document.fonts.ready);
          const fitting = await layout();
          assert.equal(fitting.overflowing, false, `${scope}: excerpt must fit in the taller viewport`);
          assert.equal(fitting.width, fitting.offsetWidth, `${browserType.name()} ${width}px ${scope}: fitting viewport must not reserve native scrollbar width`);
          assert.equal(await scrollbar.count(), 0, `${browserType.name()} ${width}px ${scope}: overlay scrollbar must not mount when fitting`);
          await page.setViewportSize({ width, height: 180 });
          await scrollbar.waitFor({ state: 'attached' });
          assert.deepEqual(await layout(), { ...fitting, overflowing: true },
            `${browserType.name()} ${width}px ${scope}: showing the overlay scrollbar must preserve transcript width and position`);
          await page.setViewportSize({ width, height: 720 });
          await page.waitForFunction(() => !document.querySelector('[data-slot="message-scroller"] > [data-slot="scroll-area-scrollbar"]'));
          assert.deepEqual(await layout(), fitting,
            `${browserType.name()} ${width}px ${scope}: hiding the overlay scrollbar must preserve transcript width and position`);
        }

        await page.evaluate(documents => window.renderScrollDocuments(documents, { scope: 'agent' }), documents);
        await page.locator('[data-slot="message-scroller"]:not(.invisible)').waitFor();
        await page.evaluate(() => document.fonts.ready);
        await scrollbar.waitFor({ state: 'attached' });
        const metrics = () => viewport.evaluate(element => ({
          top: element.scrollTop, height: element.scrollHeight, client: element.clientHeight,
        }));
        const initial = await metrics();
        assert.ok(initial.height > initial.client * 3, 'Documents must span several viewports');
        await viewport.hover();
        await page.waitForFunction(() => {
          const bar = document.querySelector('[data-slot="message-scroller"] > [data-slot="scroll-area-scrollbar"]');
          return bar && getComputedStyle(bar).opacity === '1';
        });
        let previous = initial;
        for (let step = 0; step < 12; step += 1) {
          await page.mouse.wheel(0, 480);
          await page.waitForTimeout(100);
          const current = await metrics();
          assert.equal(current.height, initial.height,
            `${browserType.name()} ${width}: scrolling changed the transcript height at step ${step}`);
          assert.ok(current.top >= previous.top - 1, 'Downward scrolling moved backwards');
          previous = current;
        }
        // Drag the overlay scrollbar thumb through unvisited rows, then reverse it.
        const track = await viewport.boundingBox();
        assert.ok(track);
        const thumbLocator = scrollbar.locator('[data-slot="scroll-area-thumb"]');
        const thumbBox = await thumbLocator.boundingBox();
        const visualThumbHeight = await thumbLocator.evaluate(element => {
          const before = getComputedStyle(element, '::before');
          return element.getBoundingClientRect().height
            - (Number.parseFloat(before.top) || 0)
            - (Number.parseFloat(before.bottom) || 0);
        });
        assert.ok(thumbBox && thumbBox.height >= 16 && visualThumbHeight >= 35.5,
          `Expected visible >=36px overlay thumb, got ${JSON.stringify({ thumbBox, visualThumbHeight })}`);
        const x = thumbBox.x + thumbBox.width / 2;
        const thumb = thumbBox.y + thumbBox.height / 2;
        await page.mouse.move(x, thumb);
        await page.mouse.down();
        let pointerY = thumb;
        for (const target of [track.y + track.height - 1, track.y + 20]) {
          const before = await metrics();
          let last = before;
          const direction = Math.sign(target - pointerY);
          for (let step = 1; step <= 15; step += 1) {
            await page.mouse.move(x, pointerY + (target - pointerY) * step / 15);
            await page.waitForTimeout(20);
            const current = await metrics();
            assert.equal(current.height, initial.height, 'Dragging changed the transcript height');
            assert.ok((current.top - last.top) * direction >= -1, 'Scrollbar reversed during a one-way drag');
            last = current;
          }
          pointerY = target;
          const after = await metrics();
          assert.ok(Math.abs(after.top - before.top) > 100, 'Overlay scrollbar did not move');
        }
        await page.mouse.up();
        const stopped = await metrics();
        await page.waitForTimeout(250);
        assert.ok(Math.abs((await metrics()).top - stopped.top) < 1, 'Released scrollbar jumped');
        await page.screenshot({ path: `${root}artifacts/tests/message-scroll-stability/${browserType.name()}-${width}.png` });
        // Resizing invalidates cached offscreen heights; subsequent scrolling
        // must not keep changing the range as those rows become visible.
        await page.setViewportSize({ width: width === 420 ? 900 : 420, height: 720 });
        await page.waitForTimeout(150);
        const resized = await metrics();
        await viewport.hover();
        for (let step = 0; step < 8; step += 1) {
          await page.mouse.wheel(0, 600);
          await page.waitForTimeout(100);
          assert.equal((await metrics()).height, resized.height, 'Scroll range changed after resizing');
        }
        assert.deepEqual(errors, []);
        console.log(`${browserType.name()} ${width}px: wheel and native scrollbar keep a stable transcript height`);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  await server.close();
}
