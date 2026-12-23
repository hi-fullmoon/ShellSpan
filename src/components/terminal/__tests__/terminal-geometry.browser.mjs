import assert from 'node:assert/strict';
import { webkit } from 'playwright';
import { createServer } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

const server = await createServer({
  configFile: false,
  logLevel: 'error',
  resolve: { alias: { '@': fileURLToPath(new URL('../../../', import.meta.url)) } },
  optimizeDeps: { noDiscovery: true },
  plugins: [tailwindcss(), {
    name: 'terminal-geometry-test',
    configureServer(vite) {
      vite.middlewares.use((request, response, next) => {
        if (request.url !== '/geometry') return next();
        response.setHeader('Content-Type', 'text/html');
        response.end('<html><head><script type="module">import "/src/styles/base.css";</script></head><body><div id="pane" style="height:600px"></div></body></html>');
      });
    },
  }],
  server: { host: '127.0.0.1', port: 0 },
});
let browser;
try {
  await server.listen();
  browser = await webkit.launch();
  const page = await browser.newPage();
  await page.exposeFunction('captureTerminalEdges', async () => {
    if (process.env.TERMINAL_EDGE_SCREENSHOT_DIR) {
      await page.screenshot({ path: `${process.env.TERMINAL_EDGE_SCREENSHOT_DIR}/terminal-edges-${page.viewportSize().width}.png` });
    }
  });
  const address = server.httpServer.address();
  await page.goto(`http://127.0.0.1:${address.port}/geometry`);
  await page.waitForFunction(() => getComputedStyle(document.body).margin === '0px');
  await page.evaluate(async () => {
    const { installTerminalScrollbarVisibility, TERMINAL_CONTAINER_CLASS } = await import('/src/components/terminal/registry/terminal-geometry.ts');
    const { Terminal } = await import('/node_modules/@xterm/xterm/lib/xterm.mjs');
    const container = document.createElement('div');
    container.id = 'scrollbar-transition';
    container.className = TERMINAL_CONTAINER_CLASS;
    document.getElementById('pane').appendChild(container);
    window.scrollbarTerminal = new Terminal({ rows: 10 });
    window.scrollbarTerminal.open(container);
    window.scrollbarVisibility = installTerminalScrollbarVisibility(window.scrollbarTerminal);
    await new Promise((resolve) => window.scrollbarTerminal.write('\r\n'.repeat(40), resolve));
  });
  const scrollbar = page.locator('#scrollbar-transition .scrollbar.vertical');
  await page.mouse.move(1200, 750);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#scrollbar-transition .scrollbar.vertical')).opacity === '0');
  await page.mouse.move(100, 100);
  await page.waitForFunction(() => document.querySelector('#scrollbar-transition .scrollbar.vertical').classList.contains('visible'));
  assert.equal(await scrollbar.evaluate((bar) => getComputedStyle(bar).transitionDuration), '0.2s');
  assert.equal(await scrollbar.evaluate((bar) => getComputedStyle(bar).transitionDelay), '0s');
  await page.waitForFunction(() => {
    const opacity = Number(getComputedStyle(document.querySelector('#scrollbar-transition .scrollbar.vertical')).opacity);
    return opacity > 0 && opacity < 1;
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#scrollbar-transition .scrollbar.vertical')).opacity === '1');
  await page.mouse.wheel(0, -300);
  await page.waitForFunction(() => window.scrollbarTerminal.buffer.active.viewportY < window.scrollbarTerminal.buffer.active.baseY);
  const slider = page.locator('#scrollbar-transition .scrollbar.vertical .slider');
  const thumb = await slider.boundingBox();
  const track = await scrollbar.boundingBox();
  assert.ok(thumb && track, 'History scrollbar must have a draggable thumb');
  await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
  await page.mouse.down();
  await page.mouse.move(thumb.x + thumb.width / 2, track.y + track.height - 1, { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction(() => window.scrollbarTerminal.buffer.active.viewportY === window.scrollbarTerminal.buffer.active.baseY);
  await page.evaluate(async () => {
    const terminal = window.scrollbarTerminal;
    terminal.scrollToTop();
    const position = terminal.buffer.active.viewportY;
    await new Promise((resolve) => terminal.write('More output\r\n', resolve));
    if (terminal.buffer.active.viewportY !== position) throw new Error('New output moved the history viewport');
    await new Promise((resolve) => terminal.write('\x1b[2J\x1b[H', resolve));
  });
  assert.equal(await page.evaluate(() => window.scrollbarTerminal.element.hasAttribute('data-no-scrollback')), false, 'Erasing the visible screen must preserve scrollable history');
  await page.mouse.move(1200, 750);
  await page.waitForFunction(() => document.querySelector('#scrollbar-transition .scrollbar.vertical').classList.contains('invisible'));
  assert.equal(await scrollbar.evaluate((bar) => getComputedStyle(bar).transitionDuration), '0.3s');
  assert.equal(await scrollbar.evaluate((bar) => getComputedStyle(bar).transitionDelay), '0.35s');
  assert.equal(await scrollbar.evaluate((bar) => getComputedStyle(bar).visibility), 'visible', 'The fading scrollbar must remain painted despite Tailwind invisible utility');
  assert.equal(await scrollbar.evaluate((bar) => getComputedStyle(bar).pointerEvents), 'none', 'A fading scrollbar must not intercept terminal input');
  await page.waitForFunction(() => {
    const opacity = Number(getComputedStyle(document.querySelector('#scrollbar-transition .scrollbar.vertical')).opacity);
    return opacity > 0 && opacity < 1;
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#scrollbar-transition .scrollbar.vertical')).opacity === '0');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await scrollbar.evaluate((bar) => getComputedStyle(bar).transitionDuration), '0s');
  await page.mouse.move(100, 100);
  await page.waitForFunction(() => document.querySelector('#scrollbar-transition .scrollbar.vertical').classList.contains('visible'));
  assert.equal(await scrollbar.evaluate((bar) => getComputedStyle(bar).transitionDuration), '0s');
  assert.equal(await scrollbar.evaluate((bar) => getComputedStyle(bar).pointerEvents), 'auto', 'A visible scrollbar must remain draggable');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(async () => {
    window.scrollbarTerminal.clear();
  });
  await page.waitForFunction(() => {
    const terminal = window.scrollbarTerminal;
    const bar = terminal.element.querySelector('.scrollbar.vertical');
    return terminal.buffer.active.baseY === 0 && getComputedStyle(bar).opacity === '0';
  });
  assert.equal(await scrollbar.evaluate((bar) => getComputedStyle(bar).pointerEvents), 'none');
  await page.evaluate(async () => {
    await new Promise((resolve) => window.scrollbarTerminal.write('\r\n'.repeat(40), resolve));
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#scrollbar-transition .scrollbar.vertical')).opacity === '1');
  await page.evaluate(async () => {
    await new Promise((resolve) => window.scrollbarTerminal.write('\x1b[?1049hPrompt', resolve));
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#scrollbar-transition .scrollbar.vertical')).opacity === '0');
  await page.evaluate(async () => {
    await new Promise((resolve) => window.scrollbarTerminal.write('\x1b[?1049l', resolve));
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#scrollbar-transition .scrollbar.vertical')).opacity === '1');
  await page.evaluate(() => {
    window.scrollbarVisibility.dispose();
    window.scrollbarTerminal.dispose();
    document.getElementById('scrollbar-transition').remove();
  });
  for (const width of [1982, 1280, 640]) {
    await page.setViewportSize({ width, height: 800 });
    const edgeResult = await page.evaluate(async () => {
      const { TERMINAL_CONTAINER_CLASS } = await import('/src/components/terminal/registry/terminal-geometry.ts');
      const { installTerminalEdgeBackground } = await import('/src/components/terminal/registry/terminal-edge-background.ts');
      const { Terminal } = await import('/node_modules/@xterm/xterm/lib/xterm.mjs');
      const { FitAddon } = await import('/node_modules/@xterm/addon-fit/lib/addon-fit.mjs');
      const pane = document.getElementById('pane');
      const container = document.createElement('div');
      container.className = TERMINAL_CONTAINER_CLASS;
      pane.appendChild(container);
      const terminal = new Terminal({ theme: { background: '#ffffff', foreground: '#112233', red: '#884422' } });
      const fit = new FitAddon();
      terminal.loadAddon(fit);
      terminal.open(container);
      fit.fit();
      const edges = installTerminalEdgeBackground(terminal);
      const settle = async () => {
        for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
      };
      const write = async (data) => {
        await new Promise((resolve) => terminal.write(data, resolve));
        await settle();
      };
      const edge = (side) => container.querySelector(`[data-terminal-edge="${side}"]`);
      const color = (side) => getComputedStyle(edge(side)).backgroundColor;
      const result = {};
      try {
        result.compatibility = container.querySelectorAll('[data-terminal-edge]').length === 4;
        await write('Shell prompt');
        result.normalHidden = [...container.querySelectorAll('[data-terminal-edge]')].every((node) => getComputedStyle(node).display === 'none');
        // Exercise real xterm parsing/rendering: RGB, indexed palette, inverse,
        // OSC palette updates and alternate-screen exit, with no terminal mocks.
        await write('\x1b[?1049h\x1b[48;2;30;30;46m\x1b[2J');
        result.rgb = ['top', 'bottom', 'left', 'right'].every((side) => color(side) === 'rgb(30, 30, 46)');
        const screenEl = container.querySelector('.xterm-screen');
        const screen = screenEl.getBoundingClientRect();
        const outer = terminal.element.getBoundingClientRect();
        const top = edge('top').getBoundingClientRect();
        const bottom = edge('bottom').getBoundingClientRect();
        const left = edge('left').getBoundingClientRect();
        const right = edge('right').getBoundingClientRect();
        const bleedX = Math.min(2, screen.width / terminal.cols / 2);
        const bleedY = Math.min(2, screen.height / terminal.rows / 2);
        const firstRowSpan = container.querySelector('.xterm-rows > div:first-child > span:last-child')?.getBoundingClientRect();
        result.stacking = ['top', 'bottom', 'left', 'right'].every((side) => (
          edge(side).parentElement === screenEl.parentElement
          && Boolean(edge(side).compareDocumentPosition(screenEl) & Node.DOCUMENT_POSITION_FOLLOWING)
        ));
        result.geometry = Math.abs(top.top - outer.top) < 0.1
          && Math.abs(top.bottom - (screen.top + bleedY)) < 0.1
          && Math.abs(bottom.top - (screen.bottom - bleedY)) < 0.1
          && Math.abs(bottom.bottom - outer.bottom) < 0.1
          && Math.abs(left.left - outer.left) < 0.1
          && Math.abs(left.right - (screen.left + bleedX)) < 0.1
          && Math.abs(left.width - (12 + bleedX)) < 0.1
          && Math.abs(left.top - outer.top) < 0.1
          && Math.abs(left.bottom - outer.bottom) < 0.1
          && Math.abs(right.left - (screen.right - bleedX)) < 0.1
          && Math.abs(right.right - outer.right) < 0.1
          && Boolean(firstRowSpan && right.left <= firstRowSpan.right);
        result.pointerPassthrough = getComputedStyle(edge('left')).pointerEvents === 'none';
        await write(`\x1b[${terminal.rows};1H\x1b[41m\x1b[2K`);
        const rightStopMatch = edge('right').style.background.match(/rgb\(136,\s*68,\s*34\)\s+([\d.]+)px/);
        const expectedLastRowOffset = (screen.top - outer.top) + (terminal.rows - 1) * screen.height / terminal.rows;
        result.palette = color('bottom') === 'rgb(136, 68, 34)'
          && edge('left').style.background.includes('linear-gradient')
          && Boolean(rightStopMatch && Math.abs(Number(rightStopMatch[1]) - expectedLastRowOffset) < 0.5);
        await window.captureTerminalEdges();
        await write('\x1b]4;1;rgb:22/66/88\x07');
        result.osc = color('bottom') === 'rgb(34, 102, 136)';
        await write(`\x1b[0;7m${' '.repeat(terminal.cols)}`);
        result.inverse = color('bottom') === 'rgb(17, 34, 51)';
        terminal.options.theme = { background: '#ffffff', foreground: '#445566' };
        await settle();
        result.theme = color('bottom') === 'rgb(68, 85, 102)';
        const half = Math.floor(terminal.cols / 2);
        await write(`\x1b[1;1H\x1b[0;48;5;22m${' '.repeat(half)}\x1b[48;2;30;30;46m${' '.repeat(terminal.cols - half)}`);
        result.split = edge('top').style.background.includes('linear-gradient')
          && edge('top').style.background.includes('rgb(0, 95, 0)')
          && edge('top').style.background.includes('rgb(30, 30, 46)');
        await write('\x1b[1;1H\x1b[0;2;48;2;30;30;46m\x1b[2KX');
        const dimCell = container.querySelector('.xterm-rows > div:first-child > span:first-child');
        result.dim = terminal.buffer.active.getLine(0).getCell(0).isDim()
          && getComputedStyle(dimCell).backgroundColor === 'rgb(30, 30, 46)'
          && color('top') === getComputedStyle(dimCell).backgroundColor;
        await write('\x1b[0m\x1b[2J\x1b[1;1H\x1b[48;2;0;170;204m{\x1b[0m\x1b[6;1H\x1b[48;2;0;170;204m}\x1b[0m');
        const isolatedLight = color('left') === 'rgb(255, 255, 255)' && color('top') === 'rgb(255, 255, 255)';
        await write('\x1b[0;48;2;30;30;46m\x1b[2J\x1b[1;1H\x1b[48;2;0;170;204m{\x1b[48;2;30;30;46m\x1b[6;1H\x1b[48;2;0;170;204m}\x1b[48;2;30;30;46m');
        const isolatedDark = color('left') === 'rgb(30, 30, 46)' && color('top') === 'rgb(30, 30, 46)';
        result.isolatedHighlight = isolatedLight && isolatedDark;
        container.style.display = 'none';
        await settle();
        result.hidden = getComputedStyle(edge('top')).display === 'none';
        container.style.display = '';
        await settle();
        result.reshown = getComputedStyle(edge('top')).display === 'block';
        pane.style.height = '437px';
        fit.fit();
        await write('\x1b[0;48;2;30;30;46m\x1b[2J');
        result.resized = Math.abs(edge('bottom').getBoundingClientRect().bottom - terminal.element.getBoundingClientRect().bottom) < 0.1;
        await write('\x1b[0m\x1b[?1049l');
        result.restored = terminal.buffer.active.type === 'normal'
          && terminal.buffer.active.getLine(0).translateToString(true) === 'Shell prompt'
          && [...container.querySelectorAll('[data-terminal-edge]')].every((node) => getComputedStyle(node).display === 'none');
        edges.dispose();
        result.disposed = container.querySelector('[data-terminal-edge]') === null;
        return result;
      } finally {
        edges.dispose();
        terminal.dispose();
        container.remove();
        pane.style.height = '600px';
      }
    });
    for (const [scenario, passed] of Object.entries(edgeResult)) {
      assert.ok(passed, `${width}px terminal edge background: ${scenario}`);
    }
    for (const fontSize of [14, 18]) {
      const result = await page.evaluate(async ({ fontSize }) => {
        const { measureTerminalGeometry, TERMINAL_CONTAINER_CLASS } = await import('/src/components/terminal/registry/terminal-geometry.ts');
        const { Terminal } = await import('/node_modules/@xterm/xterm/lib/xterm.mjs');
        const pane = document.getElementById('pane');
        const options = { fontFamily: 'Menlo, monospace', fontSize, lineHeight: 1.2, letterSpacing: 1 };
        await document.fonts.ready;
        const dimensions = measureTerminalGeometry(pane, options);
        if (!dimensions) throw new Error('Visible terminal was not measured');
        const cleaned = pane.childElementCount === 0;
        const container = document.createElement('div');
        container.className = TERMINAL_CONTAINER_CLASS;
        pane.appendChild(container);
        // Open at the measured size, with no subsequent fit/resize.
        const terminal = new Terminal({ ...options, ...dimensions });
        terminal.open(container);
        const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
        await new Promise((resolve) => terminal.write(`\x1b[1;${dimensions.cols - time.length + 1}H${time}`, resolve));
        await new Promise(requestAnimationFrame);
        const screen = container.querySelector('.xterm-screen').getBoundingClientRect();
        const host = pane.getBoundingClientRect();
        const lastCells = terminal.buffer.active.getLine(0).translateToString().slice(-time.length);
        const result = { dimensions, cleaned, gap: host.right - screen.right, cellWidth: screen.width / terminal.cols, lastCells, time };
        terminal.dispose();
        container.remove();
        pane.style.display = 'none';
        result.hidden = measureTerminalGeometry(pane, options) === undefined;
        pane.style.display = '';
        return result;
      }, { fontSize });
      assert.ok(result.cleaned, 'Measurement must release its terminal and DOM');
      assert.ok(result.hidden, 'Hidden panes must not produce a false measurement');
      assert.equal(result.lastCells, result.time);
      assert.ok(result.gap >= 0 && result.gap < 20 + result.cellWidth, JSON.stringify(result));
      if (width === 1982) assert.ok(result.dimensions.cols > 120);
      const resizeResult = await page.evaluate(async ({ fontSize }) => {
        const { createTerminalResizeHandler, installTerminalScrollbarVisibility, StableFitAddon, TERMINAL_CONTAINER_CLASS } = await import('/src/components/terminal/registry/terminal-geometry.ts');
        const { Terminal } = await import('/node_modules/@xterm/xterm/lib/xterm.mjs');
        const pane = document.getElementById('pane');
        const container = document.createElement('div');
        container.className = TERMINAL_CONTAINER_CLASS;
        pane.appendChild(container);
        const terminal = new Terminal({ fontSize, lineHeight: 1.2, overviewRuler: { width: 10 } });
        const fit = new StableFitAddon();
        terminal.loadAddon(fit);
        terminal.open(container);
        const visibility = installTerminalScrollbarVisibility(terminal);
        fit.fit();
        const initialRows = terminal.rows;
        const sent = [];
        const handler = createTerminalResizeHandler(terminal, fit, container, (cols, rows) => sent.push({ cols, rows }));
        const settle = () => new Promise((resolve) => setTimeout(resolve, 160));
        const write = (data) => new Promise((resolve) => terminal.write(data, resolve));
        const scrollbarVisible = () => {
          const bar = container.querySelector('.scrollbar.vertical');
          return getComputedStyle(bar).opacity !== '0' && bar.getBoundingClientRect().height > 0;
        };
        try {
          await write('Terminal resize regression\r\n');
          pane.style.height = '200px';
          handler.schedule();
          pane.style.height = '600px';
          handler.schedule();
          await settle();
          const restored = terminal.rows === initialRows && sent.length === 0 && !scrollbarVisible();

          pane.style.height = '200px';
          handler.schedule();
          // The frame must measure current layout even before another observer delivery.
          pane.style.height = '420px';
          await settle();
          const remeasured = terminal.rows === fit.proposeDimensions().rows && sent.length === 1;

          pane.style.height = '200px';
          handler.schedule();
          pane.style.display = 'none';
          await settle();
          const hiddenSkipped = sent.length === 1;
          pane.style.display = '';
          pane.style.height = '600px';
          handler.schedule();
          await settle();
          const shown = terminal.rows === initialRows;

          pane.style.height = '200px';
          handler.schedule();
          handler.cancel();
          await settle();
          const cancelled = terminal.rows === initialRows;
          for (const height of [240, 320, 400, 480]) {
            pane.style.height = `${height}px`;
            handler.schedule();
            handler.schedule();
            const countBeforeFrame = sent.length;
            await new Promise(requestAnimationFrame);
            if (terminal.rows !== fit.proposeDimensions().rows || sent.length !== countBeforeFrame + 1) {
              throw new Error('Continuous resize must update once per animation frame');
            }
          }
          pane.style.height = '600px';
          await write('\r\n'.repeat(initialRows + 10));
          await settle();
          const historyLength = terminal.buffer.active.length;
          const historyVisible = terminal.buffer.active.baseY > 0 && scrollbarVisible();
          const scrollbarWidth = container.querySelector('.scrollbar.vertical').getBoundingClientRect().width;
          pane.style.height = '420px';
          handler.schedule();
          await settle();
          pane.style.height = '600px';
          handler.schedule();
          await settle();
          terminal.scrollToTop();
          await settle();
          const historyPreserved = terminal.buffer.active.length === historyLength
            && terminal.buffer.active.viewportY === 0
            && terminal.buffer.active.getLine(0).translateToString(true) === 'Terminal resize regression';
          return { restored, remeasured, hiddenSkipped, shown, cancelled, historyVisible, historyPreserved, scrollbarWidth };
        } finally {
          visibility.dispose();
          handler.cancel();
          terminal.dispose();
          container.remove();
          pane.style.display = '';
          pane.style.height = '600px';
        }
      }, { fontSize });
      assert.equal(resizeResult.scrollbarWidth, 10, `${width}px / ${fontSize}px font: scrollbar width`);
      for (const [scenario, passed] of Object.entries(resizeResult)) {
        assert.ok(passed, `${width}px / ${fontSize}px font: ${scenario}: ${JSON.stringify(resizeResult)}`);
      }
    }
  }
  process.stdout.write('Terminal geometry, edge background and resize regressions passed at wide and narrow widths.\n');
} finally {
  await browser?.close();
  await server.close();
}
