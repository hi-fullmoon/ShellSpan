import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium, webkit } from 'playwright';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const server = await createServer({
  root,
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  cacheDir: `/tmp/shellspan-conversation-perf-${process.pid}`,
  optimizeDeps: { entries: ['src/components/ai/__tests__/ai-conversation-performance.browser.tsx'] },
  resolve: { alias: { '@': `${root}src` } },
  plugins: [react(), tailwindcss()],
  server: { host: '127.0.0.1', port: 0, hmr: false },
});

server.middlewares.use('/__conversation-perf', async (_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end(await server.transformIndexHtml(
    '/__conversation-perf',
    '<html><body><div id="root"></div><script type="module" src="/src/components/ai/__tests__/ai-conversation-performance.browser.tsx"></script></body></html>',
  ));
});

try {
  await server.listen();
  const url = `http://127.0.0.1:${server.httpServer.address().port}/__conversation-perf`;

  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch(engine === chromium ? { channel: 'chromium' } : {});
    try {
      for (const width of [420, 900]) {
        const page = await browser.newPage({ viewport: { width, height: 760 } });
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));

        await page.goto(url);
        await page.locator('[data-slot="message-scroller"]:not(.invisible)').waitFor();
        await page.evaluate(() => document.fonts.ready);

        // 1. Turn-aligned initial page + collapsed process bodies remain unmounted.
        const initial = await page.evaluate(() => {
          const items = [...document.querySelectorAll('[data-slot="message-scroller-item"]')];
          const firstVisible = items.find((el) => el.getBoundingClientRect().height > 0);
          const firstKind = firstVisible?.querySelector('[data-ai-node-kind]')?.getAttribute('data-ai-node-kind');
          const firstKey = firstVisible?.querySelector('[data-ai-node-key]')?.getAttribute('data-ai-node-key');
          const mountedCollapsedBodies = document.querySelectorAll('[data-ai-process-owner] .ai-transcript-flow-item').length;
          return {
            itemCount: items.length,
            firstKind,
            firstKey,
            mountedCollapsedBodies,
            overflowX: document.documentElement.scrollWidth > window.innerWidth,
          };
        });
        assert.equal(initial.firstKind, 'userMessage', `${engine.name()} ${width}: initial page must align to userMessage`);
        assert.equal(initial.mountedCollapsedBodies, 0, `${engine.name()} ${width}: collapsed history process bodies must stay unmounted`);
        assert.equal(initial.overflowX, false, `${engine.name()} ${width}: horizontal overflow detected`);

        // 2. Large Markdown code block highlights asynchronously without blocking initial paint.
        await page.locator('.ai-markdown-code-block code[data-highlighted="true"]').waitFor({ timeout: 5_000 });

        // 3. Expanding a collapsed turn process mounts its body cleanly.
        const lastTrigger = page.locator('.ai-turn-process-trigger').last();
        await lastTrigger.scrollIntoViewIfNeeded();
        await lastTrigger.click();
        await page.waitForFunction(
          () => document.querySelectorAll('[data-ai-process-owner] .ai-transcript-flow-item').length > 0,
        );
        await lastTrigger.click();

        // 4. Scrolling near top triggers automatic older-history reveal without jumping the viewport.
        const beforeAutoLoad = await page.evaluate(() => {
          const viewport = document.querySelector('[data-message-scroller-viewport]');
          const items = [...document.querySelectorAll('[data-slot="message-scroller-item"] [data-ai-node-key]')];
          const firstKey = items[0]?.getAttribute('data-ai-node-key');
          // Position cleanly inside the viewport above the auto-load threshold first.
          viewport.scrollTop = 360;
          return { firstKey, scrollTop: viewport.scrollTop };
        });
        await page.waitForTimeout(220);

        const jumpCheck = await page.evaluate(async () => {
          const viewport = document.querySelector('[data-message-scroller-viewport]');
          const viewportTop = viewport.getBoundingClientRect().top;
          // Move into the near-top auto-load zone (scrollTop decreases from 360 -> 120).
          viewport.scrollTop = 120;
          await new Promise((resolve) => requestAnimationFrame(resolve));
          const anchor = [...viewport.querySelectorAll('[data-slot="message-scroller-item"]')]
            .find((el) => el.getBoundingClientRect().height > 0 && el.getBoundingClientRect().bottom > viewportTop);
          const anchorKey = anchor?.querySelector('[data-ai-node-key]')?.getAttribute('data-ai-node-key');
          const beforeTop = anchor?.getBoundingClientRect().top ?? 0;
          // Wait for React commit & layout anchoring.
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const afterAnchor = [...viewport.querySelectorAll('[data-slot="message-scroller-item"]')]
            .find((el) => el.querySelector('[data-ai-node-key]')?.getAttribute('data-ai-node-key') === anchorKey);
          const afterTop = afterAnchor?.getBoundingClientRect().top ?? 0;
          const newFirstKey = viewport.querySelector('[data-slot="message-scroller-item"] [data-ai-node-key]')
            ?.getAttribute('data-ai-node-key');
          return {
            newFirstKey,
            anchorKey,
            deltaPx: Math.abs(afterTop - beforeTop),
          };
        });

        assert.notEqual(
          jumpCheck.newFirstKey,
          beforeAutoLoad.firstKey,
          `${engine.name()} ${width}: scrolling near top must automatically prepend older turns`,
        );
        assert.ok(
          jumpCheck.deltaPx <= 2,
          `${engine.name()} ${width}: auto-loading older history must preserve anchor position (delta=${jumpCheck.deltaPx}px)`,
        );

        // 5. Clicking scroll-to-latest resets back to the latest turn cleanly.
        const latestButton = page.locator('[data-slot="message-scroller-button"]');
        await latestButton.waitFor({ state: 'visible' });
        await latestButton.click();
        await page.waitForFunction(() => {
          const viewport = document.querySelector('[data-message-scroller-viewport]');
          return viewport && viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 8;
        });

        assert.deepEqual(errors, [], `${engine.name()} ${width}: unexpected page errors`);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }
  console.log('Conversation performance browser checks passed in Chromium and WebKit at 420px and 900px');
} finally {
  await server.close();
}
