import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../../../../', import.meta.url));

async function launchChromium() {
  for (const options of [{}, { channel: 'msedge' }, { channel: 'chrome' }]) {
    try {
      return await chromium.launch(options);
    } catch {
      // Fall back to system Chromium-family browser when Playwright's bundled shell is unavailable.
    }
  }
  return chromium.launch();
}

const server = await createServer({
  root,
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  resolve: { alias: { '@': `${root}src` } },
  plugins: [tailwindcss(), {
    name: 'notification-settings-stability',
    resolveId(id) {
      if (id === '/notification-runtime.js') return id;
    },
    load(id) {
      if (id === '/notification-runtime.js') return `
        export { default as React } from 'react';
        export { createRoot } from 'react-dom/client';
        export { NotificationSettingsSection } from '/src/components/workbench/notification-settings-section.tsx';
        export { useAppStore } from '/src/stores/appStore.ts';
      `;
    },
    configureServer(vite) {
      vite.middlewares.use((request, response, next) => {
        if (request.url !== '/') return next();
        response.setHeader('Content-Type', 'text/html');
        response.end('<!doctype html><html><body><div id="root"></div></body></html>');
      });
    },
  }],
  server: { host: '127.0.0.1', port: 0, watch: null },
});

function assertRectUnchanged(before, after, label) {
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(
      Math.abs(before[key] - after[key]) <= 0.25,
      `${label} ${key} shifted: before=${before[key]}, after=${after[key]}`,
    );
  }
}

let browser;
try {
  await server.listen();
  browser = await launchChromium();
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error));

  await page.addInitScript(() => {
    const pending = {
      recheck: null,
      sendTest: null,
    };
    const defaultStatus = {
      supported: true,
      permission: 'granted',
      canRequestPermission: false,
      canOpenSystemSettings: true,
      platform: 'windows',
    };
    let holdNextRecheck = false;
    let holdNextSendTest = false;

    window.__NOTIFICATION_TEST_BRIDGE__ = {
      holdNextRecheck() {
        holdNextRecheck = true;
      },
      resolveRecheck(nextStatus = defaultStatus) {
        const resolver = pending.recheck;
        pending.recheck = null;
        if (resolver) resolver(nextStatus);
      },
      holdNextSendTest() {
        holdNextSendTest = true;
      },
      resolveSendTest() {
        const resolver = pending.sendTest;
        pending.sendTest = null;
        if (resolver) resolver(undefined);
      },
    };

    window.__TAURI_INTERNALS__ = {
      invoke: async (cmd) => {
        if (cmd === 'get_desktop_notification_status' || cmd === 'request_desktop_notification_permission') {
          if (holdNextRecheck) {
            holdNextRecheck = false;
            return await new Promise((resolve) => {
              pending.recheck = resolve;
            });
          }
          return defaultStatus;
        }
        if (cmd === 'send_desktop_notification') {
          if (holdNextSendTest) {
            holdNextSendTest = false;
            return await new Promise((resolve) => {
              pending.sendTest = resolve;
            });
          }
          return undefined;
        }
        if (cmd === 'open_system_notification_settings') {
          return undefined;
        }
        return undefined;
      },
      transformCallback: () => 0,
    };
  });

  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
  await page.evaluate(async () => {
    await import('/src/styles/base.css');
    const { React, createRoot, NotificationSettingsSection, useAppStore } = await import('/notification-runtime.js');
    useAppStore.setState({
      notificationsEnabled: true,
    });
    createRoot(document.getElementById('root')).render(
      React.createElement(
        'div',
        { className: '@container mx-auto w-full max-w-4xl px-2 py-6 @min-[48rem]:px-5' },
        React.createElement(
          'div',
          { className: 'w-full px-3' },
          React.createElement(NotificationSettingsSection),
        ),
      ),
    );
  });

  await page.locator('[data-slot="notification-settings"]').waitFor();
  assert.equal(pageErrors.length, 0, `unexpected page errors: ${pageErrors.map((e) => e.message).join('; ')}`);

  const snapshotGeometry = () => page.evaluate(() => {
    const rootEl = document.querySelector('[data-slot="notification-settings"]');
    const badge = rootEl.querySelector('[role="status"] [data-slot="badge"]');
    const hint = rootEl.querySelector('#notifications-permission-hint');
    const buttons = [...rootEl.querySelectorAll('[data-slot="button"]')];
    const toRect = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    return {
      overflow: rootEl.scrollWidth - rootEl.clientWidth,
      badgeText: badge.textContent?.trim(),
      badge: toRect(badge),
      hint: toRect(hint),
      buttons: buttons.map((button) => ({
        text: button.textContent?.trim(),
        disabled: button.disabled,
        hasSvg: Boolean(button.querySelector('svg')),
        rect: toRect(button),
      })),
    };
  });

  for (const locale of ['zh-CN', 'en-US']) {
    await page.evaluate(async (nextLocale) => {
      const { useAppStore } = await import('/notification-runtime.js');
      useAppStore.getState().setLocale(nextLocale);
    }, locale);

    const expectedBadge = locale === 'zh-CN' ? '已授权' : 'Allowed';
    const expectedRecheck = locale === 'zh-CN' ? '检查权限' : 'Check permission';
    const expectedChecking = locale === 'zh-CN' ? '检测中…' : 'Checking…';
    const expectedSendTest = locale === 'zh-CN' ? '测试通知' : 'Send test';
    const expectedSending = locale === 'zh-CN' ? '发送中…' : 'Sending…';

    await page.getByText(expectedBadge, { exact: true }).waitFor();

    for (const viewport of [{ width: 1280, height: 800 }, { width: 640, height: 720 }]) {
      await page.setViewportSize(viewport);
      const tag = `${locale}@${viewport.width}x${viewport.height}`;

      const baseline = await snapshotGeometry();
      assert.ok(baseline.overflow <= 0, `${tag}: horizontal overflow (${baseline.overflow}px)`);
      assert.equal(baseline.badgeText, expectedBadge, `${tag}: baseline badge`);
      assert.equal(baseline.buttons.length, 3, `${tag}: expected 3 desktop notification buttons`);
      for (const button of baseline.buttons) {
        assert.equal(button.rect.height, 32, `${tag}/${button.text}: button height must stay 32px`);
        assert.equal(button.hasSvg, false, `${tag}/${button.text}: text button should not render an icon`);
      }

      // 0. Fast recheck must not flash disabled/checking state.
      const flashedDuringFastRecheck = await page.evaluate(async (label) => {
        const button = [...document.querySelectorAll('[data-slot="notification-settings"] [data-slot="button"]')]
          .find((el) => el.textContent?.trim() === label);
        let sawBusy = false;
        const observer = new MutationObserver(() => {
          if (button.disabled || button.textContent?.trim() !== label) {
            sawBusy = true;
          }
        });
        observer.observe(button, { attributes: true, subtree: true, characterData: true, childList: true });
        button.click();
        await new Promise((resolve) => setTimeout(resolve, 60));
        observer.disconnect();
        return sawBusy;
      }, expectedRecheck);
      assert.equal(flashedDuringFastRecheck, false, `${tag}: fast recheck should not flash disabled/checking state`);

      // 1. Click "Check permission" and hold the IPC promise pending.
      await page.evaluate(() => window.__NOTIFICATION_TEST_BRIDGE__.holdNextRecheck());
      await page.getByRole('button', { name: expectedRecheck, exact: true }).click();
      await page.waitForFunction((text) => {
        const buttons = [...document.querySelectorAll('[data-slot="notification-settings"] [data-slot="button"]')];
        return buttons[0]?.textContent?.trim() === text && buttons[0].disabled;
      }, expectedChecking);

      const duringRecheck = await snapshotGeometry();
      assert.equal(duringRecheck.badgeText, expectedBadge, `${tag}: badge must stay at known status while rechecking`);
      assertRectUnchanged(baseline.badge, duringRecheck.badge, `${tag} badge during recheck`);
      assertRectUnchanged(baseline.hint, duringRecheck.hint, `${tag} hint during recheck`);
      for (let i = 0; i < 3; i += 1) {
        assertRectUnchanged(baseline.buttons[i].rect, duringRecheck.buttons[i].rect, `${tag} button[${i}] during recheck`);
      }

      await page.evaluate(() => window.__NOTIFICATION_TEST_BRIDGE__.resolveRecheck());
      await page.waitForFunction((text) => {
        const buttons = [...document.querySelectorAll('[data-slot="notification-settings"] [data-slot="button"]')];
        return buttons[0]?.textContent?.trim() === text && !buttons[0].disabled;
      }, expectedRecheck);

      // 2. Click "Send test" and hold the IPC promise pending.
      await page.evaluate(() => window.__NOTIFICATION_TEST_BRIDGE__.holdNextSendTest());
      await page.getByRole('button', { name: expectedSendTest, exact: true }).click();
      await page.waitForFunction((text) => {
        const buttons = [...document.querySelectorAll('[data-slot="notification-settings"] [data-slot="button"]')];
        return buttons[2]?.textContent?.trim() === text && buttons[2].disabled;
      }, expectedSending);

      const duringSend = await snapshotGeometry();
      assert.equal(duringSend.badgeText, expectedBadge, `${tag}: badge unchanged during test send`);
      assertRectUnchanged(baseline.badge, duringSend.badge, `${tag} badge during send test`);
      assertRectUnchanged(baseline.hint, duringSend.hint, `${tag} hint during send test`);
      for (let i = 0; i < 3; i += 1) {
        assertRectUnchanged(baseline.buttons[i].rect, duringSend.buttons[i].rect, `${tag} button[${i}] during send test`);
      }

      await page.evaluate(() => window.__NOTIFICATION_TEST_BRIDGE__.resolveSendTest());
      await page.waitForFunction((text) => {
        const buttons = [...document.querySelectorAll('[data-slot="notification-settings"] [data-slot="button"]')];
        return buttons[2]?.textContent?.trim() === text && !buttons[2].disabled;
      }, expectedSendTest);
    }
  }

  console.log('notification settings stability: zero layout shift across recheck and test send in zh-CN/en-US at 1280/640px');
} finally {
  await browser?.close();
  await server.close();
}
