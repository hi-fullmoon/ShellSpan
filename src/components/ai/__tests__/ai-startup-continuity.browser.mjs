import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium, webkit } from 'playwright';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
function statusGeometry(element) {
  const row = element.getBoundingClientRect();
  const label = element.querySelector('[data-slot="marker-content"]').getBoundingClientRect();
  return ['[data-slot="marker-icon"]', '[data-slot="marker-content"]'].map(selector => {
    const target = element.querySelector(selector);
    const rect = target.getBoundingClientRect();
    const style = getComputedStyle(target);
    const svg = target.querySelector('svg');
    const icon = svg?.getBoundingClientRect();
    const iconStyle = svg ? getComputedStyle(svg) : null;
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height,
      font: selector === '[data-slot="marker-content"]' ? style.font : undefined, rowHeight: row.height,
      icon: iconStyle ? { width: iconStyle.width, height: iconStyle.height, translate: iconStyle.translate,
        offset: icon.top + icon.height / 2 - label.top - label.height / 2 } : null };
  });
}
const server = await createServer({ root, configFile: false, appType: 'custom', logLevel: 'error',
  cacheDir: `/tmp/shellspan-startup-continuity-${process.pid}`,
  plugins: [react(), tailwindcss()], resolve: { alias: { '@': `${root}src` } },
  server: { host: '127.0.0.1', port: 0, hmr: false } });
server.middlewares.use('/__startup', async (_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end(await server.transformIndexHtml('/__startup', '<html><body></body></html>'));
});
try {
  await server.listen();
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      for (const { width, locale } of [360, 900].flatMap(width =>
        ['zh-CN', 'en-US'].map(locale => ({ width, locale })))) {
        const page = await browser.newPage({ viewport: { width, height: 720 } });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__startup`);
        await page.evaluate(async locale => {
          const { mount } = await import('/src/components/ai/__tests__/ai-startup-continuity.browser.tsx');
          const host = document.createElement('main');
          host.className = 'ai-panel-shell ai-workspace-root @container/ai-workspace';
          host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column';
          document.body.append(host);
          window.startup = await mount(host, locale);
          window.startup.session('pending');
        }, locale);
        await page.locator('[data-slot="message-scroller"]:not(.invisible)').waitFor();
        const adopted = await page.evaluate(() => {
          const scroller = document.querySelector('[data-slot="message-scroller"]');
          const viewport = document.querySelector('[data-message-scroller-viewport]');
          for (const stage of ['receipt', 'committed']) {
            window.startup.session(stage);
            if (document.querySelector('[data-slot="message-scroller"]') !== scroller
              || document.querySelector('[data-message-scroller-viewport]') !== viewport
              || scroller.classList.contains('invisible')) return false;
          }
          window.startup.session('navigation');
          return document.querySelector('[data-slot="message-scroller"]') !== scroller;
        });
        assert.equal(adopted, true, 'Session adoption preserves the visible scroller; navigation resets it');
        await page.evaluate(() => window.startup.prefix(0));
        await page.locator('[data-ai-running-indicator] [data-slot="spinner"]').waitFor();
        assert.equal(await page.locator('[data-ai-processing]').count(), 1,
          'A running session must show processing even before the first event arrives');
        await page.evaluate(() => window.startup.prefix(window.startup.firstVisibleProcess));
        await page.locator('[data-ai-thinking-indicator]').waitFor({ state: 'visible' });
        assert.equal(await page.locator('.ai-turn-process').count(), 0);
        const pendingLabel = await page.locator('[data-ai-thinking-indicator] .shimmer').textContent();
        const initialStatusGeometry = await page.locator('[data-ai-thinking-indicator]').evaluate(statusGeometry);
        assert.equal(initialStatusGeometry[0].icon.offset, 0,
          `Loading icon and processing label must be vertically centered in ${locale} at ${width}px`);
        await page.locator('[data-ai-thinking-indicator]').screenshot({
          path: `/tmp/shellspan-pending-loading-${engine.name()}-${locale}-${width}.png`,
        });
        const pendingGeometry = await page.locator('[data-ai-thinking-indicator]').evaluate(element => {
          const row = element.getBoundingClientRect();
          const label = element.querySelector('[data-slot="marker-content"]').getBoundingClientRect();
          return { height: row.height, center: label.top + label.height / 2 - row.top };
        });
        await page.evaluate(() => window.startup.prefix(window.startup.firstVisibleProcess + 1));
        await page.locator('.ai-turn-process').waitFor({ state: 'visible' });
        assert.equal(await page.locator('[data-ai-thinking-indicator]').count(), 0);
        assert.equal(await page.locator('.ai-turn-process-trigger [data-slot="spinner"]').count(), 1);
        assert.deepEqual(await page.locator('.ai-turn-process-trigger').evaluate(statusGeometry), initialStatusGeometry,
          'Processing icon and text must not move or resize when process output starts');
        const processLabel = page.locator('.ai-turn-process-trigger .shimmer');
        assert.equal(await processLabel.textContent(), pendingLabel, 'Processing text must stay consistent after the first output');
        assert.notEqual(await processLabel.evaluate(element => getComputedStyle(element).animationName), 'none');
        assert.equal(await page.locator('[data-message-scroller-viewport]').evaluate(element =>
          element.scrollWidth <= element.clientWidth + 1), true, 'Startup output must fit the narrow viewport');
        await page.screenshot({ path: `/tmp/shellspan-startup-${engine.name()}-${width}.png` });
        await page.evaluate(() => window.startup.prefix(window.startup.completedProcess));
        const completed = page.locator('.ai-turn-process[data-status="completed"] .ai-turn-process-trigger').first();
        await completed.waitFor({ state: 'visible' });
        const completedGeometry = await completed.evaluate(element => {
          const row = element.getBoundingClientRect();
          const label = element.querySelector('.ai-disclosure-title').getBoundingClientRect();
          return { height: row.height, center: label.top + label.height / 2 - row.top };
        });
        assert.deepEqual(pendingGeometry, completedGeometry,
          'Processing and completed rows must retain the same height and label center');
        assert.equal(completedGeometry.height, 24);
        assert.equal(await page.locator('[data-ai-running-indicator] [data-slot="spinner"]').count(), 1,
          'A completed turn must retain processing while the session is still running');
        await page.screenshot({ path: `/tmp/shellspan-processing-tail-${engine.name()}-${width}.png` });
        const preservedFooter = await page.evaluate(() => {
          const footer = document.querySelector('[data-ai-node-kind="turnTail"]');
          window.startup.prefix(window.startup.completedProcess, 'idle');
          return Boolean(footer) && document.querySelector('[data-ai-node-kind="turnTail"]') === footer;
        });
        assert.equal(preservedFooter, true, 'Settling the runtime must preserve the completed footer');
        assert.equal(await page.locator('[data-ai-processing]').count(), 0,
          'Processing must clear when the runtime becomes idle');
        await page.evaluate(() => window.startup.direct('submitted'));
        await page.locator('[data-ai-thinking-indicator]').waitFor({ state: 'visible' });
        const submittedProcessing = await page.locator('[data-ai-thinking-indicator]').evaluate(statusGeometry);
        await page.evaluate(() => window.startup.direct('started'));
        await page.locator('[data-ai-thinking-indicator]').waitFor({ state: 'visible' });
        const startedProcessing = await page.locator('[data-ai-thinking-indicator]').evaluate(statusGeometry);
        assert.deepEqual(startedProcessing, submittedProcessing,
          `turn/start empty process row must not shift Processing in ${engine.name()} ${locale} ${width}px`);
        await page.evaluate(() => window.startup.direct('streaming'));
        const directAnswer = page.locator('[data-ai-node-kind="assistantMessage"] .ai-assistant-markdown p').first();
        await directAnswer.waitFor({ state: 'visible' });
        assert.equal(await page.locator('.ai-turn-process').count(), 0,
          'Direct-answer streaming must not mount an empty process header');
        const streamingTop = await directAnswer.evaluate(element => element.getBoundingClientRect().top);
        assert.ok(Math.abs(streamingTop - startedProcessing[1].y) < 1,
          `Direct-answer first line must align with initial Processing without jumping: ${streamingTop} vs ${startedProcessing[1].y}`);
        await page.evaluate(() => window.startup.direct('completed'));
        await page.locator('[data-ai-node-kind="turnTail"]').waitFor({ state: 'visible' });
        assert.equal(await page.locator('.ai-turn-process').count(), 0);
        const completedTop = await directAnswer.evaluate(element => element.getBoundingClientRect().top);
        assert.ok(Math.abs(completedTop - streamingTop) < 0.5,
          `Completing a direct answer must not shift text vertically: ${completedTop} vs ${streamingTop}`);
        // Top-aligned follow-up turn over overflowing history: WebKit must not
        // transiently clamp scrollTop downwards when turn/start, Thinking…, or
        // direct-answer output replaces the trailing processing indicator.
        await page.evaluate(() => window.startup.anchoredFollowup('history'));
        await page.locator('[data-slot="message-scroller"]:not(.invisible)').waitFor();
        await page.evaluate(() => window.startup.anchoredFollowup('submitted'));
        await page.waitForFunction(() => {
          const viewport = document.querySelector('[data-message-scroller-viewport]');
          const anchor = document.querySelector('[data-scroll-anchor="true"]');
          if (!viewport || !anchor || viewport.scrollTop <= 0) return false;
          return viewport.style.scrollBehavior === ''
            && Math.abs(anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top) < 1;
        });
        for (const nextStage of ['started', 'reasoning', 'direct']) {
          const samples = await page.evaluate(async (stage) => {
            const viewport = document.querySelector('[data-message-scroller-viewport]');
            const measure = (tag) => {
              const vpTop = viewport.getBoundingClientRect().top;
              const anchor = document.querySelector('[data-scroll-anchor="true"]');
              const status = document.querySelector('[data-ai-thinking-indicator], .ai-turn-process-trigger');
              return {
                tag,
                scrollTop: viewport.scrollTop,
                anchorTop: anchor ? anchor.getBoundingClientRect().top - vpTop : null,
                statusTop: status ? status.getBoundingClientRect().top - vpTop : null,
              };
            };
            if (stage === 'direct') {
              window.startup.anchoredFollowup('started');
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            }
            const before = measure('before');
            window.startup.anchoredFollowup(stage);
            const frames = [before, measure('sync')];
            for (let i = 1; i <= 8; i += 1) {
              await new Promise(resolve => requestAnimationFrame(resolve));
              frames.push(measure(`raf${i}`));
            }
            return frames;
          }, nextStage);
          const baseline = samples[0];
          for (const frame of samples.slice(1)) {
            assert.ok(Math.abs(frame.anchorTop - baseline.anchorTop) < 1,
              `Anchored follow-up (${nextStage}) shifted anchor at ${frame.tag} in ${engine.name()} ${locale} ${width}px: ${JSON.stringify(samples)}`);
            if (nextStage !== 'direct' && baseline.statusTop !== null && frame.statusTop !== null) {
              assert.ok(Math.abs(frame.statusTop - baseline.statusTop) < 1,
                `Anchored follow-up (${nextStage}) shifted Processing at ${frame.tag} in ${engine.name()} ${locale} ${width}px: ${JSON.stringify(samples)}`);
            }
          }
        }
        await page.evaluate(() => window.startup.delivery('pending'));
        const bubble = page.locator('.ai-message-bubble-user');
        await bubble.waitFor();
        const pendingBounds = await bubble.boundingBox();
        assert.equal(await page.locator('.ai-user-delivery').count(), 0,
          'Pending user messages must not show a sending label');
        await page.screenshot({ path: `/tmp/shellspan-user-pending-${engine.name()}-${width}.png` });
        await page.evaluate(() => window.startup.delivery('committed'));
        assert.deepEqual(await bubble.boundingBox(), pendingBounds,
          'Committing the user message must not resize or move its bubble');
        await page.evaluate(() => window.startup.delivery('failed'));
        assert.equal(await page.locator('.ai-user-delivery[data-state="failed"]').count(), 1,
          'Failed delivery must retain its visible feedback');
        assert.deepEqual(errors, []);
        await page.close();
      }
    } finally { await browser.close(); }
  }
} finally { await server.close(); }
