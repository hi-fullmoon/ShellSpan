import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const screenshotDir = process.env.MONITOR_SCREENSHOT_DIR;

const server = await createServer({
  root,
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  resolve: { alias: { '@': `${root}src` } },
  plugins: [
    tailwindcss(),
    {
      name: 'monitor-loading-layout',
      resolveId(id) {
        if (id === '/layout-runtime.js') return id;
      },
      load(id) {
        if (id === '/layout-runtime.js') {
          return `
            export { default as React } from 'react';
            export { createRoot } from 'react-dom/client';
          `;
        }
      },
      configureServer(vite) {
        vite.middlewares.use((request, response, next) => {
          if (request.url !== '/') return next();
          response.setHeader('Content-Type', 'text/html');
          response.end('<!doctype html><html><body style="margin:0;height:100vh;overflow:hidden;"><div id="root" style="height:100vh;"></div></body></html>');
        });
      },
    },
  ],
  server: { host: '127.0.0.1', port: 0 },
});

async function launchChromium() {
  for (const options of [{}, { channel: 'chrome' }, { channel: 'msedge' }]) {
    try {
      return await chromium.launch(options);
    } catch {
      // Fall back to system Chrome/Edge when Playwright's bundled shell is unavailable.
    }
  }
  return chromium.launch();
}

let browser;
try {
  await server.listen();
  browser = await launchChromium();
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);

  await page.evaluate(async () => {
    await import('/src/styles/base.css');
    const { React, createRoot } = await import('/layout-runtime.js');
    const { initI18n } = await import('/src/locales/index.ts');
    const { useAppStore } = await import('/src/stores/appStore.ts');
    const { useMonitorStore } = await import('/src/stores/monitorStore.ts');
    const { useTerminalStore } = await import('/src/stores/terminalStore.ts');
    const { useProfileStore } = await import('/src/stores/profileStore.ts');
    const { MonitorPanel } = await import('/src/components/workbench/monitor-panel.tsx');

    await initI18n('zh-CN');
    useAppStore.setState({ activeSection: 'workbench' });
    useMonitorStore.setState({
      snapshot: undefined,
      history: [],
      status: 'ok',
      loading: true,
      error: undefined,
      lastUpdatedAt: undefined,
      paused: false,
      disconnectEvents: [],
      refresh: async () => {},
    });
    useTerminalStore.setState({
      sessions: [{ id: 's1', title: '175.178.66.45', status: 'connected' }],
    });
    useProfileStore.setState({
      profiles: [{
        id: 'p1',
        name: '175.178.66.45',
        host: '175.178.66.45',
        port: 22,
        username: 'root',
        authType: 'password',
      }],
    });

    window.__monitorStore = useMonitorStore;
    createRoot(document.getElementById('root')).render(React.createElement(MonitorPanel));
  });

  await page.locator('[data-slot="monitor-local-skeleton"]').waitFor();

  const measureLocalSection = async (width) => {
    await page.setViewportSize({ width, height: 860 });
    await page.waitForTimeout(80);
    return page.evaluate(() => {
      const section = document.querySelector('section[aria-labelledby="local-monitor-heading"]');
      const cards = [...section.querySelectorAll('[data-slot="card"]')];
      return {
        sectionHeight: Math.round(section.getBoundingClientRect().height),
        cards: cards.map((card) => ({
          width: Math.round(card.getBoundingClientRect().width),
          height: Math.round(card.getBoundingClientRect().height),
          overflowX: card.scrollWidth > card.clientWidth,
        })),
      };
    });
  };

  const skelWide = await measureLocalSection(1360);
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'monitor-loading-light-wide.png') });
  }
  const skelNarrow = await measureLocalSection(560);
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'monitor-loading-light-narrow.png') });
  }

  await page.setViewportSize({ width: 1360, height: 860 });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.waitForTimeout(80);
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'monitor-loading-dark-wide.png') });
  }

  await page.evaluate(() => {
    document.documentElement.removeAttribute('data-theme');
    window.__monitorStore.setState({
      loading: false,
      lastUpdatedAt: Date.now(),
      snapshot: {
        app: {
          pid: 12840,
          rssBytes: 248 * 1024 * 1024,
          vszBytes: 912 * 1024 * 1024,
          cpuPercent: 4.2,
          threads: 18,
          uptimeSecs: 4320,
        },
        system: {
          totalMemoryBytes: 32 * 1024 * 1024 * 1024,
          usedMemoryBytes: 18.4 * 1024 * 1024 * 1024,
          freeMemoryBytes: 13.6 * 1024 * 1024 * 1024,
          memoryUsagePercent: 57.5,
          totalSwapBytes: 8 * 1024 * 1024 * 1024,
          usedSwapBytes: 1.2 * 1024 * 1024 * 1024,
          freeSwapBytes: 6.8 * 1024 * 1024 * 1024,
          cpuPercent: 16.4,
        },
        disk: {
          totalBytes: 1024 * 1024 * 1024 * 1024,
          usedBytes: 512 * 1024 * 1024 * 1024,
          freeBytes: 512 * 1024 * 1024 * 1024,
          usagePercent: 50,
          mountPoint: 'C:\\',
          name: 'System',
        },
        appInfo: { version: '2.0.50', platform: 'windows', arch: 'x86_64' },
      },
      history: [{ ts: Date.now(), rssBytes: 248 * 1024 * 1024, cpuPercent: 4.2 }],
    });
  });

  await page.locator('[data-slot="monitor-local-skeleton"]').waitFor({ state: 'detached' });
  const loadedWide = await measureLocalSection(1360);
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, 'monitor-loaded-light-wide.png') });
  }
  const loadedNarrow = await measureLocalSection(560);

  assert.equal(skelWide.cards.length, 2, 'Expected two cards in wide skeleton');
  assert.equal(loadedWide.cards.length, 2, 'Expected two cards in loaded state');
  assert.ok(
    Math.abs(skelWide.sectionHeight - loadedWide.sectionHeight) <= 4,
    `Wide height jump too large: skeleton=${skelWide.sectionHeight}px loaded=${loadedWide.sectionHeight}px`,
  );
  assert.ok(
    Math.abs(skelNarrow.sectionHeight - loadedNarrow.sectionHeight) <= 6,
    `Narrow height jump too large: skeleton=${skelNarrow.sectionHeight}px loaded=${loadedNarrow.sectionHeight}px`,
  );
  for (const card of [...skelWide.cards, ...skelNarrow.cards, ...loadedWide.cards, ...loadedNarrow.cards]) {
    assert.equal(card.overflowX, false, 'Card should not overflow horizontally');
  }

  console.log(
    `Monitor loading layout passed: wide ${skelWide.sectionHeight}px->${loadedWide.sectionHeight}px, narrow ${skelNarrow.sectionHeight}px->${loadedNarrow.sectionHeight}px.`,
  );
} finally {
  await browser?.close();
  await server.close();
}
