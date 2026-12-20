import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';

// Run with the Vite development server: node src/components/ai/__tests__/ai-error-notice.browser.mjs
const browser = await (process.env.SHELLSPAN_TEST_ENGINE === 'webkit' ? webkit : chromium).launch();
try {
  const page = await browser.newPage();
  await page.goto(process.env.SHELLSPAN_TEST_URL ?? 'http://localhost:1420');
  await page.evaluate(async () => {
    const { default: React } = await import('/node_modules/.vite/deps/react.js');
    const { default: ReactDOM } = await import('/node_modules/.vite/deps/react-dom_client.js');
    const { AiErrorNotice } = await import('/src/components/ai/workspace/ai-error-notice.tsx');
    const { AiWorkspaceErrorNotices } = await import('/src/components/ai/workspace/ai-workspace-error-notices.tsx');
    const { createAiComposerState } = await import('/src/lib/ai/composer-machine.ts');
    const { initI18n } = await import('/src/locales/index.ts');
    const { useAppStore } = await import('/src/stores/appStore.ts');
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    const { Alert, AlertDescription } = await import('/src/components/ui/alert.tsx');
    const { InfoIcon } = await import('/node_modules/.vite/deps/lucide-react.js');
    const host = document.createElement('main');
    host.id = 'notice-check';
    host.style.cssText = 'position:fixed;inset:0;background:var(--background);padding:16px;z-index:100';
    document.body.append(host);
    const h = React.createElement;
    ReactDOM.createRoot(host).render(h('div', { className: 'flex flex-col gap-3' },
      h(AiWorkspaceErrorNotices, {
        composerState: createAiComposerState({
          phase: 'error', lastError: { kind: 'unknown', message: 'The connection was interrupted while synchronizing the current Agent session. Please reconnect and retry.', retryable: true },
        }),
        onDismissError: () => host.dataset.dismissed = 'true',
      }),
      h(Alert, { variant: 'info', size: 'sm', role: 'status' },
        h(InfoIcon, { 'aria-hidden': true }),
        h(AlertDescription, { className: 'min-w-0 break-words' },
          '发送后会在当前终端新建续接会话，旧命令不会自动重试。')),
      h(AiErrorNotice, { title: 'Error' },
        'IMAGE_MODEL_UNSUPPORTED: image input is not enabled for this model'),
    ));
  });
  await page.locator('#notice-check button').waitFor();
  assert.equal(await page.locator('#notice-check button svg').count(), 0);
  assert.ok((await page.locator('#notice-check button').innerText()).trim());
  await page.evaluate(() => document.fonts.ready);
  let wideHeight;
  for (const width of [1280, 640, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const geometry = await page.locator('#notice-check').evaluate(host => {
      const alerts = [...host.querySelectorAll('[data-slot="alert"]')];
      const text = alerts[0].querySelector('[data-slot="alert-description"] > span');
      const rect = element => {
        const { x, y, width, height, right, bottom } = element.getBoundingClientRect();
        return { x, y, width, height, right, bottom };
      };
      return {
        alerts: alerts.map(rect),
        descriptions: alerts.map(alert => rect(alert.querySelector('[data-slot="alert-description"]'))),
        icons: alerts.map(alert => rect(alert.querySelector(':scope > svg'))),
        lineHeights: alerts.map(alert => parseFloat(getComputedStyle(alert.querySelector('[data-slot="alert-description"]')).lineHeight)),
        errorText: rect(text),
        errorTextPadding: parseFloat(getComputedStyle(text).paddingTop),
        button: rect(host.querySelector('button')),
        overflow: host.scrollWidth > host.clientWidth,
      };
    });
    const [error, status, plainError] = geometry.alerts;
    if (width === 1280) {
      assert.equal(status.height, 30, 'Single-line compact status notice is 30px');
      assert.equal(status.height, plainError.height, 'Single-line notices without actions stay compact');
      assert.equal(error.height, status.height, 'Action notice matches single-line compact notice height');
      wideHeight = plainError.height;
    }
    if (width === 320) {
      assert.ok(plainError.height > wideHeight, 'Long errors must wrap');
      assert.ok(error.height > wideHeight, 'Long dismissible errors must wrap');
    }
    assert.equal(geometry.overflow, false);
    geometry.alerts.forEach((alert, index) => {
      const text = geometry.descriptions[index];
      const icon = geometry.icons[index];
      assert.equal(icon.width, 14);
      assert.equal(icon.height, 14);
      assert.equal(text.x - icon.right, 4, 'Icon and text spacing must be 4px');
      if (width === 1280) {
        assert.ok(Math.abs(icon.y + icon.height / 2 - alert.y - alert.height / 2) < 0.1,
          'Single-line icons must be centered');
      }
      assert.ok(Math.abs(text.y + text.height / 2 - alert.y - alert.height / 2) < 0.1,
        'Text must remain centered without a fixed optical offset');
      const firstLine = text.y + (index === 0 ? geometry.errorTextPadding : 0) + geometry.lineHeights[index] / 2;
      assert.ok(Math.abs(icon.y + icon.height / 2 - firstLine) < 0.1,
        'Icons must align with the first text line, including wrapped notices');
    });
    assert.equal(geometry.button.right, geometry.descriptions[0].right, 'Action stays right-aligned');
    if (width === 320) {
      assert.ok(geometry.button.y >= geometry.errorText.bottom, 'Action wraps below the text');
    } else {
      const firstLine = geometry.errorText.y + geometry.errorTextPadding + geometry.lineHeights[0] / 2;
      assert.equal(geometry.button.y + geometry.button.height / 2, firstLine, 'Action aligns with the first line');
      assert.ok(geometry.errorText.right <= geometry.button.x, 'Text must not overlap the button');
    }
    assert.ok(geometry.button.y >= error.y && geometry.button.bottom <= error.bottom);
    assert.equal(geometry.button.height, 16, 'Action matches single-line text height');
    if (width === 640) await page.locator('#notice-check').screenshot({ path: '/tmp/shellspan-notice-alignment.png' });
  }
  await page.locator('#notice-check button').focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#notice-check').getAttribute('data-dismissed'), 'true');
  const syncPreview = await page.evaluateHandle(async () => {
    const { default: React } = await import('/node_modules/.vite/deps/react.js');
    const { default: ReactDOM } = await import('/node_modules/.vite/deps/react-dom_client.js');
    const { AiWorkspaceErrorNotices } = await import('/src/components/ai/workspace/ai-workspace-error-notices.tsx');
    const { initI18n, t } = await import('/src/locales/index.ts');
    const { useAppStore } = await import('/src/stores/appStore.ts');
    const host = document.createElement('div');
    host.id = 'sync-notice-check';
    document.querySelector('#notice-check').replaceChildren(host);
    const root = ReactDOM.createRoot(host);
    let recovery;
    const render = () => root.render(React.createElement(AiWorkspaceErrorNotices, {
      syncError: { kind: 'unknown', message: 'Connection interrupted', retryable: true },
      syncRecovery: recovery,
      onRetrySync: async () => {
        recovery = { ...recovery, attempts: recovery.attempts + 1, retrying: true };
        render();
      },
    }));
    return {
      async show(locale) {
        await initI18n(locale);
        useAppStore.setState({ locale });
        recovery = { attempts: 26, retrying: false, lastSyncedAt: Date.now() };
        render();
        return { idle: t('ai.error.streamSyncRetry'), busy: t('ai.error.streamSyncRetrying') };
      },
      finish() {
        recovery = { ...recovery, retrying: false };
        render();
      },
    };
  });
  const retry = page.locator('#sync-notice-check button');
  await syncPreview.evaluate(preview => preview.show('en-US'));
  await retry.waitFor();
  for (const width of [640, 320, 240]) {
    await page.setViewportSize({ width, height: 800 });
    const style = await retry.evaluate(button => {
      const css = getComputedStyle(button);
      const row = button.parentElement;
      const text = row.querySelector(':scope > span');
      const textStyle = getComputedStyle(text);
      const box = button.getBoundingClientRect();
      const copy = text.getBoundingClientRect();
      const firstLine = copy.top + parseFloat(textStyle.paddingTop) + parseFloat(textStyle.lineHeight) / 2;
      return { height: box.height, fontSize: css.fontSize, rightGap: row.getBoundingClientRect().right - box.right,
        firstLineOffset: box.top + box.height / 2 - firstLine, wrapped: box.top >= copy.bottom,
        border: css.borderTopWidth, fits: button.closest('[role="alert"]').scrollWidth <= button.closest('[role="alert"]').clientWidth };
    });
    assert.equal(style.height, 16);
    assert.equal(style.fontSize, '11px');
    assert.equal(style.border, '0px', 'Retry uses the same borderless notice action style');
    assert.equal(style.rightGap, 0, 'Retry button stays at the right edge');
    if (width === 240) assert.equal(style.wrapped, true, 'Retry moves below the copy in a narrow panel');
    if (width === 640) assert.equal(style.firstLineOffset, 0, 'Retry aligns with the first line of copy');
    assert.ok(style.fits);
    await page.locator('#sync-notice-check').screenshot({ path: `/tmp/shellspan-sync-notice-${width}.png` });
  }
  const geometry = () => retry.evaluate(button => {
    const notice = button.closest('[data-ai-error-notice]');
    const copy = button.parentElement.querySelector(':scope > span');
    return [notice, copy, button].map(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    });
  });
  for (const locale of ['zh-CN', 'en-US']) {
    const labels = await syncPreview.evaluate((preview, locale) => preview.show(locale), locale);
    const idle = page.getByRole('button', { name: labels.idle, exact: true });
    const busy = page.getByRole('button', { name: labels.busy, exact: true });
    for (const width of [304, 640, 320, 240]) {
      await page.setViewportSize({ width, height: 800 });
      await idle.waitFor();
      await page.evaluate(() => document.fonts.ready);
      assert.equal((await idle.innerText()).trim(), labels.idle);
      const before = await geometry();
      if (width === 640) await idle.click();
      else await idle.press('Enter');
      await busy.waitFor();
      assert.equal(await busy.isDisabled(), true);
      assert.equal((await busy.innerText()).trim(), labels.busy);
      assert.deepEqual(await geometry(), before, `Retry must keep the notice layout stable in ${locale} at ${width}px`);
      await syncPreview.evaluate(preview => preview.finish());
      await idle.waitFor();
      assert.deepEqual(await geometry(), before, `Failed retry must keep the notice layout stable in ${locale} at ${width}px`);
    }
  }
} finally {
  await browser.close();
}
