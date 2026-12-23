import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { webkit } from 'playwright';
import { createCanvas, loadImage } from 'canvas';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const text = readFileSync(`${root}src/components/ui/split-pane.tsx`, 'utf8');
const listing = execFileSync('ls', ['-1', 'src/components/terminal/registry'], { cwd: root, encoding: 'utf8' }).trimEnd();
const server = await createServer({
  root, configFile: false, appType: 'custom', logLevel: 'error',
  cacheDir: `${root}artifacts/tests/terminal-divider/vite-cache`,
  optimizeDeps: {
    entries: ['src/components/ai/ai-panel.tsx', 'src/components/agent-workspace/agent-workspace.tsx',
      'src/components/terminal/registry/terminal-registry.ts'],
    include: ['react', 'react-dom/client', '@xterm/xterm', '@xterm/addon-fit'],
  },
  resolve: { alias: { '@': `${root}src` } },
  plugins: [tailwindcss(), {
    name: 'terminal-divider-regression',
    resolveId(id) { if (id === '/divider-runtime.js') return id; },
    load(id) {
      if (id !== '/divider-runtime.js') return;
      return `
        export { default as React } from 'react';
        export { createRoot } from 'react-dom/client';
        export { flushSync } from 'react-dom';
        export { AiPanelShell } from '/src/components/ai/ai-panel.tsx';
        export { SplitPane } from '/src/components/ui/split-pane.tsx';
        export { AgentWorkspaceDivider } from '/src/components/agent-workspace/agent-workspace.tsx';
        export { initI18n } from '/src/locales/index.ts';
        export { Terminal } from '@xterm/xterm';
        export { FitAddon } from '@xterm/addon-fit';
        export { resolveTerminalTheme, terminalRegistry } from '/src/components/terminal/registry/terminal-registry.ts';
        export { TERMINAL_CONTAINER_CLASS, installTerminalScrollbarVisibility } from '/src/components/terminal/registry/terminal-geometry.ts';
        import '/src/styles/base.css';
      `;
    },
    configureServer(vite) {
      vite.middlewares.use((request, response, next) => {
        if (request.url !== '/divider') return next();
        response.setHeader('Content-Type', 'text/html');
        response.end('<html data-theme="dark"><body style="background:var(--app-surface)"><div id="root" style="height:600px"></div></body></html>');
      });
    },
  }],
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
});

async function loadDividerRuntime(page) {
  await page.evaluate(async () => { window.runtime = await import('/divider-runtime.js'); });
}

async function checkAiDividerFocus(page, width) {
  await page.evaluate(async () => {
    const { React, createRoot, AiPanelShell, initI18n } = window.runtime;
    await initI18n('zh-CN');
    const root = document.getElementById('root');
    root.style.display = 'flex';
    createRoot(root).render(React.createElement(React.Fragment, null,
      React.createElement('div', { style: { flex: '1', minWidth: 0 } },
        React.createElement('input', { 'aria-label': 'Search' })),
      React.createElement(AiPanelShell, { open: true, panelTitle: 'AI', scope: 'workbench', onOpenChange() {} }),
    ));
  });

  const handle = page.locator('[data-slot="ai-panel-resize-handle"]');
  await handle.waitFor();
  const handleBeforeFocus = await handle.boundingBox();
  await page.getByRole('textbox', { name: 'Search' }).focus();
  await page.keyboard.press(process.platform === 'darwin' ? 'Alt+Tab' : 'Tab');
  assert.ok(await handle.evaluate(element => element.matches(':focus-visible')), 'Tab focuses the AI resize handle');
  assert.deepEqual(await handle.boundingBox(), handleBeforeFocus, 'Keyboard focus keeps the full drag target and panel layout');
  for (const [theme, color] of [['light', 'rgb(40, 40, 40)'], ['dark', 'rgb(179, 179, 184)']]) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    const appearance = await handle.evaluate(element => {
      const stroke = getComputedStyle(element, '::after');
      return [getComputedStyle(element).outlineStyle, stroke.width, stroke.borderLeftWidth, stroke.borderLeftColor];
    });
    assert.deepEqual(appearance, ['none', '1px', '1px', color], `${width}px/${theme}: focus marks only the divider line`);
  }
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await page.screenshot({ path: `${root}artifacts/tests/terminal-divider/ai-divider-focus-${width}.png` });
  await handle.press('ArrowLeft');
  assert.ok((await handle.boundingBox()).x < handleBeforeFocus.x, 'Arrow Left widens the AI panel');
  await handle.press('ArrowRight');
  assert.deepEqual(await handle.boundingBox(), handleBeforeFocus, 'Arrow Right restores the AI panel width');
}

async function checkTerminalDrag(page, width) {
  const firstLine = listing.split('\n')[0];
  await page.evaluate(async listing => {
    const { React, createRoot, flushSync, AiPanelShell, terminalRegistry, initI18n } = window.runtime;
    await initI18n('zh-CN');
    document.documentElement.dataset.theme = 'light';
    const root = document.getElementById('root');
    root.style.display = 'flex';
    const app = createRoot(root);
    flushSync(() => app.render(React.createElement(React.Fragment, null,
      React.createElement('div', { id: 'terminal', style: { flex: '1', minWidth: 0, overflow: 'hidden' } }),
      React.createElement(AiPanelShell, { open: true, panelTitle: 'AI', scope: 'terminal', onOpenChange() {} }),
    )));
    const controller = terminalRegistry.create(crypto.randomUUID(), () => {}, () => {}, () => 'disconnected', () => {});
    controller.attach(document.getElementById('terminal'));
    const { terminal } = controller;
    await new Promise(resolve => terminal.write(listing.replaceAll('\n', '\r\n'), resolve));
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    const measure = () => {
      const row = terminal.element.querySelector('.xterm-rows > div:first-child');
      const bounds = row?.getBoundingClientRect();
      return { cols: terminal.cols, text: row?.textContent.trimEnd(), x: bounds?.x, y: bounds?.y };
    };
    window.dragTerminal = { frames: [], measure };
    terminal.onResize(() => window.dragTerminal.frames.push(measure()));
  }, listing);

  const handle = page.locator('[data-slot="ai-panel-resize-handle"]');
  const screen = page.locator('#terminal .xterm-screen');
  await handle.waitFor();
  const { x, y, width: handleWidth, height } = await handle.boundingBox();
  assert.equal(handleWidth, 8, `${width}px: the divider retains its drag target`);
  for (const theme of ['dark', 'light']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    const image = await loadImage(await page.screenshot({
      clip: { x: Math.round(x) - 60, y: Math.round(y + height / 2) - 40, width: 120, height: 80 },
      path: `${root}artifacts/tests/terminal-divider/terminal-ai-divider-${theme}-${width}.png`,
    }));
    const context = createCanvas(image.width, image.height).getContext('2d');
    context.drawImage(image, 0, 0);
    const pixel = column => context.getImageData(column, 40, 1, 1).data;
    assert.notDeepEqual(pixel(60), pixel(61), `${width}px/${theme}: the divider is visible at the panel edge`);
    assert.deepEqual(pixel(61), pixel(62), `${width}px/${theme}: the divider is only one pixel wide`);
  }

  const initial = await page.evaluate(() => window.dragTerminal.measure());
  await page.mouse.move(x + handleWidth / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x - 80, y + height / 2, { steps: 8 });
  await page.waitForFunction(cols => window.dragTerminal.measure().cols < cols, initial.cols);
  await page.mouse.move(x + 48, y + height / 2, { steps: 12 });
  await page.waitForFunction(cols => window.dragTerminal.measure().cols > cols, initial.cols);
  await page.mouse.up();

  const { frames, final, ruler } = await page.evaluate(() => ({
    frames: window.dragTerminal.frames,
    final: window.dragTerminal.measure(),
    ruler: !!document.querySelector('#terminal .xterm-decoration-overview-ruler'),
  }));
  assert.ok(frames.length >= 2, `${width}px: terminal must resize before releasing the divider`);
  assert.equal(initial.text, firstLine, `${width}px: terminal text must be rendered as DOM rows`);
  for (const { text, x, y } of [...frames, final]) {
    assert.deepEqual({ text, x, y }, { text: firstLine, x: initial.x, y: initial.y }, `${width}px: a short line must stay in place throughout the drag`);
  }
  assert.equal(await screen.locator('canvas').count(), 0, `${width}px: terminal glyphs must not use a canvas`);
  assert.ok(ruler, `${width}px: terminal search ruler must remain available`);
  await page.screenshot({ path: `/tmp/shellspan-terminal-ai-drag-${width}.png` });
}

let browser;
try {
  await server.listen();
  browser = await webkit.launch();
  for (const width of [1400, 640]) {
    const page = await browser.newPage({ viewport: { width, height: 700 } });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/divider`);
    await loadDividerRuntime(page);
    await page.evaluate(async () => {
      const { React, createRoot, SplitPane, AgentWorkspaceDivider, initI18n } = window.runtime;
      await initI18n('zh-CN');
      createRoot(document.getElementById('root')).render(React.createElement(SplitPane, {
        left: React.createElement('div', { style: { height: '100%', background: 'var(--app-surface)' } },
          React.createElement('div', { style: { height: '100%', display: 'flex' } }, React.createElement(AgentWorkspaceDivider))),
        right: React.createElement('div', { id: 'terminal', style: { height: '100%' } }),
      }));
    });
    await page.locator('#terminal').waitFor();
    const divider = page.locator('[data-slot="split-pane-divider"]');
    const systemBorder = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.borderLeft = '1px solid var(--border)';
      document.body.append(probe);
      const color = getComputedStyle(probe).borderLeftColor;
      probe.remove();
      return color;
    });
    assert.equal(await divider.evaluate(el => getComputedStyle(el).backgroundColor), systemBorder);
    const focusDivider = page.locator('[data-slot="agent-workspace-divider"]');
    assert.equal(await focusDivider.evaluate(el => getComputedStyle(el).backgroundColor), systemBorder,
      'Focus mode must use the standard system border without additional opacity');
    assert.equal((await focusDivider.boundingBox()).width, 1);
    const before = await divider.boundingBox();
    assert.equal(before.width, 1);
    await divider.focus();
    await page.keyboard.press('ArrowRight');
    const after = await divider.boundingBox();
    assert.ok(after.x > before.x, 'Keyboard resizing remains available');
    await divider.evaluate(el => el.blur());
    await page.mouse.move(0, 650);
    for (const scheme of ['app', 'light', 'catppuccinMocha']) {
      const result = await page.evaluate(async ({ scheme, text }) => {
        const { Terminal, FitAddon, resolveTerminalTheme, TERMINAL_CONTAINER_CLASS, installTerminalScrollbarVisibility } = window.runtime;
        const host = document.getElementById('terminal');
        host.className = TERMINAL_CONTAINER_CLASS;
        const terminal = new Terminal({ theme: resolveTerminalTheme(scheme), overviewRuler: { width: 10 }, allowProposedApi: true });
        const fit = new FitAddon();
        terminal.loadAddon(fit);
        terminal.open(host);
        fit.fit();
        const visibility = installTerminalScrollbarVisibility(terminal);
        await new Promise(resolve => terminal.write(text.replaceAll('\n', '\r\n'), resolve));
        await new Promise(resolve => setTimeout(resolve, 150));
        const canvas = host.querySelector('.xterm-decoration-overview-ruler');
        const pixels = canvas.getContext('2d').getImageData(0, 0, 1, canvas.height).data;
        const borderTransparent = pixels.every((value, index) => index % 4 !== 3 || value === 0);
        terminal.scrollToTop();
        const scrollable = terminal.buffer.active.baseY > 0 && terminal.buffer.active.viewportY === 0;
        terminal.scrollToBottom();
        window.terminal = terminal;
        window.visibility = visibility;
        return { borderTransparent, scrollable };
      }, { scheme, text });
      assert.ok(result.borderTransparent, `${width}/${scheme}: overview ruler must have no visible border`);
      assert.ok(result.scrollable, `${width}/${scheme}: scrollback remains usable`);
      if (scheme === 'app') await page.screenshot({ path: `/tmp/shellspan-terminal-divider-${width}.png` });
      await page.evaluate(() => { window.visibility.dispose(); window.terminal.dispose(); });
    }
    await page.close();
  }
  for (const width of [1400, 1000]) {
    const page = await browser.newPage({ viewport: { width, height: 700 } });
    try {
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/divider`);
      await loadDividerRuntime(page);
      await checkAiDividerFocus(page, width);
      await page.reload();
      await loadDividerRuntime(page);
      await checkTerminalDrag(page, width);
    } finally {
      await page.close();
    }
  }
  process.stdout.write('Split divider, terminal drag, keyboard resizing, ruler pixels and scrollback passed.\n');
} finally {
  await browser?.close();
  await server.close();
}
