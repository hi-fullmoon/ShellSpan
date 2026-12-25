import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const server = await createServer({
  configFile: false,
  root,
  appType: 'custom',
  logLevel: 'error',
  optimizeDeps: {
    entries: [
      'src/components/ai/agent-execution-surface-selector.tsx',
      'src/components/ai/agent-permission-selector.tsx',
      'src/components/ui/select.tsx',
    ],
  },
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': `${root}src` } },
  server: { host: '127.0.0.1', port: 0 },
});
server.middlewares.use('/__popup_close_motion', async (_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end(
    await server.transformIndexHtml(
      '/__popup_close_motion',
      `<!doctype html>
<html><body><div id="root"></div>
<script type="module">
  import React, { useState } from 'react';
  import ReactDOM from 'react-dom/client';
  import { AgentExecutionSurfaceSelector } from '/src/components/ai/agent-execution-surface-selector.tsx';
  import { AgentPermissionSelector } from '/src/components/ai/agent-permission-selector.tsx';
  import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '/src/components/ui/select.tsx';
  import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
  import { initI18n } from '/src/locales/index.ts';
  import '/src/styles/base.css';
  import '/src/components/ai/styles/styles.css';

  await initI18n('zh-CN');
  const selectOptions = Array.from({ length: 16 }, (_, index) => ({
    value: \`item-\${index + 1}\`,
    label: \`Option \${index + 1}\`,
  }));

  function Demo() {
    const [surface, setSurface] = useState('boundTerminal');
    const [mode, setMode] = useState('fullAccess');
    const [selected, setSelected] = useState('item-1');
    return React.createElement(
      TooltipProvider,
      null,
      React.createElement(
        'main',
        {
          className: 'ai-panel-shell @container/ai-workspace',
          style: { position: 'fixed', bottom: 48, left: 24, right: 24, display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' },
        },
        React.createElement('div', { className: 'shrink-0' },
          React.createElement(AgentPermissionSelector, {
            sessionId: 'local-1',
            variant: 'composer',
            mode,
            onModeChange: async (next) => setMode(next),
            nonTerminalTarget: { label: 'local', identity: 'local-1' },
          }),
        ),
        React.createElement('div', { className: 'shrink-0' },
          React.createElement(AgentExecutionSurfaceSelector, {
            surface,
            realTerminalState: 'ready',
            onSurfaceChange: (next) => setSurface(next),
          }),
        ),
        React.createElement('div', { className: 'shrink-0' },
          React.createElement(
            Select,
            { value: selected, onValueChange: (value) => value && setSelected(value), items: selectOptions },
            React.createElement(
              SelectTrigger,
              { 'data-testid': 'demo-select', size: 'sm', className: 'w-32' },
              React.createElement(SelectValue, null),
            ),
            React.createElement(
              SelectContent,
              { side: 'top', alignItemWithTrigger: false, className: 'max-h-40' },
              selectOptions.map((option) =>
                React.createElement(SelectItem, { key: option.value, value: option.value }, option.label),
              ),
            ),
          ),
        ),
      ),
    );
  }

  ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(Demo));
  window.__popupCloseMotionReady = true;
</script>
</body></html>`,
    ),
  );
});

async function launchBrowser() {
  for (const options of [
    {},
    { channel: 'chrome' },
    { channel: 'msedge' },
  ]) {
    try {
      return await chromium.launch(options);
    } catch {
      // Fall back to a system Chromium channel when Playwright's bundled browser is absent.
    }
  }
  return chromium.launch();
}

async function verifyCleanClose(page, { label, triggerSelector, popupSelector, itemSelector, itemIndex, movePointer }) {
  await page.locator(triggerSelector).click();
  const popup = page.locator(popupSelector);
  await popup.waitFor({ state: 'visible' });
  await page.waitForTimeout(180);

  const item = popup.locator(itemSelector).nth(itemIndex);
  const bounds = await item.boundingBox();
  assert.ok(bounds, `${label}: target item must have bounding box`);
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.waitForTimeout(120);

  await page.evaluate((selector) => {
    const el = document.querySelector(selector);
    const start = performance.now();
    window.__closeTrace = { frames: [], closedAt: null };
    function sample() {
      const t = Math.round(performance.now() - start);
      if (!el?.isConnected || el.closest('[hidden]') !== null) {
        window.__closeTrace.closedAt = t;
        return;
      }
      if (el.hasAttribute('data-closed')) {
        const cs = getComputedStyle(el);
        const anims = el.getAnimations().map((animation) => ({
          type: animation.constructor.name,
          name: animation.animationName ?? animation.transitionProperty,
          fill: animation.effect?.getTiming?.().fill ?? null,
          duration: animation.effect?.getTiming?.().duration ?? null,
        }));
        window.__closeTrace.frames.push({
          t,
          opacity: Number(cs.opacity),
          fillMode: cs.animationFillMode,
          transitionProperty: cs.transitionProperty,
          anims,
        });
      }
      if (t < 900) requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  }, popupSelector);

  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  if (movePointer) {
    await page.waitForTimeout(20);
    await page.mouse.move(8, 8);
  }
  await popup.waitFor({ state: 'hidden', timeout: 1000 });
  await page.waitForTimeout(50);

  const trace = await page.evaluate(() => window.__closeTrace);
  assert.ok(
    trace.closedAt !== null && trace.closedAt < 350,
    `${label}: popup must finish closing promptly after the 100ms exit animation, got ${trace.closedAt}ms`,
  );
  assert.ok(trace.frames.length > 0, `${label}: expected to observe closing frames`);

  let minOpacity = 1;
  for (const frame of trace.frames) {
    const scrollbarTransitions = frame.anims.filter(
      (animation) => animation.type === 'CSSTransition' && animation.name === '--app-native-scrollbar-thumb',
    );
    assert.deepEqual(
      scrollbarTransitions,
      [],
      `${label}: closing popup must not run --app-native-scrollbar-thumb transition (t=${frame.t}ms)`,
    );
    assert.equal(
      frame.fillMode,
      'forwards',
      `${label}: closing popup exit animation must retain fill-mode forwards`,
    );
    assert.ok(
      frame.opacity <= minOpacity + 0.01,
      `${label}: closing opacity rebounded from ${minOpacity} to ${frame.opacity} at t=${frame.t}ms`,
    );
    minOpacity = Math.min(minOpacity, frame.opacity);
  }
}

try {
  await server.listen();
  const port = server.httpServer.address().port;
  const browser = await launchBrowser();
  try {
    for (const viewport of [
      { name: 'wide', width: 1024, height: 760 },
      { name: 'narrow', width: 380, height: 480 },
    ]) {
      const page = await browser.newPage({ viewport });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${port}/__popup_close_motion`, { waitUntil: 'commit', timeout: 60_000 });
      await page.waitForFunction(() => window.__popupCloseMotionReady === true, null, { timeout: 60_000 });

      await verifyCleanClose(page, {
        label: `${viewport.name}/execution-surface-same-item-hovered`,
        triggerSelector: '.ai-execution-surface-trigger',
        popupSelector: '[data-slot="dropdown-menu-content"]',
        itemSelector: '[role="menuitemradio"]',
        itemIndex: 1,
        movePointer: false,
      });
      await verifyCleanClose(page, {
        label: `${viewport.name}/execution-surface-switch-direct`,
        triggerSelector: '.ai-execution-surface-trigger',
        popupSelector: '[data-slot="dropdown-menu-content"]',
        itemSelector: '[role="menuitemradio"]',
        itemIndex: 0,
        movePointer: true,
      });
      await verifyCleanClose(page, {
        label: `${viewport.name}/permission-switch-plan`,
        triggerSelector: '.ai-permission-trigger',
        popupSelector: '[data-slot="dropdown-menu-content"]',
        itemSelector: '[role="menuitemradio"]',
        itemIndex: 1,
        movePointer: false,
      });
      await verifyCleanClose(page, {
        label: `${viewport.name}/select-overflow-close`,
        triggerSelector: '[data-testid="demo-select"]',
        popupSelector: '[data-slot="select-content"]',
        itemSelector: '[role="option"]',
        itemIndex: 2,
        movePointer: false,
      });

      assert.deepEqual(errors, [], `${viewport.name}: page errors`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
