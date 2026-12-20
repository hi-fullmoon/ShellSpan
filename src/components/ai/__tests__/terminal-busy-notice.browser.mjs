import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';

const browser = await (process.env.SHELLSPAN_TEST_ENGINE === 'webkit' ? webkit : chromium).launch();
try {
  for (const { locale, action, longText } of ['zh-CN', 'en-US'].flatMap(locale =>
    ['reconnect', 'continue', 'settings', 'none', 'history'].flatMap(action =>
      [false, true].map(longText => ({ locale, action, longText }))))) {
  const page = await browser.newPage({ deviceScaleFactor: 2, colorScheme: 'light' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(process.env.SHELLSPAN_TEST_URL ?? 'http://localhost:1420');
  const labels = await page.evaluate(async ({ locale, action, longText }) => {
    const source = await (await fetch('/src/hooks/useI18n.ts')).text();
    const reactUrl = source.match(/from "([^"]*\/react\.js\?v=[^"]+)"/)[1];
    const mainSource = await (await fetch('/src/main.tsx')).text();
    const domUrl = mainSource.match(/from "([^"]*\/react-dom_client\.js\?v=[^"]+)"/)[1];
    const { default: React } = await import(reactUrl);
    const { default: ReactDOM } = await import(domUrl);
    const { AiWorkspaceRoot } = await import('/src/components/ai/workspace/ai-workspace-root.tsx');
    const { createAiComposerState } = await import('/src/lib/ai/composer-machine.ts');
    const { AgentTerminalBusyNotice } = await import('/src/components/ai/agent-terminal-busy-notice.tsx');
    const { AiTaskStrip } = await import('/src/components/ai/workspace/ai-task-strip.tsx');
    const { Alert, AlertDescription } = await import('/src/components/ui/alert.tsx');
    const { AiErrorNotice } = await import('/src/components/ai/workspace/ai-error-notice.tsx');
    const { initI18n, t } = await import('/src/locales/index.ts');
    const { useAppStore } = await import('/src/stores/appStore.ts');
    await import('/src/styles/base.css');
    await import('/src/components/ai/styles/styles.css');
    useAppStore.setState({ locale });
    await initI18n(locale);
    const h = React.createElement;
    function Preview() {
      const [direct, setDirect] = React.useState(false);
      const [sent, setSent] = React.useState('');
      const [unavailable, setUnavailable] = React.useState(true);
      const [showError, setShowError] = React.useState(action === 'continue' && longText);
      return h('main', { className: 'ai-panel-shell p-4', 'data-ai-scope': 'terminal' },
        h(AiWorkspaceRoot, {
          scope: 'terminal', view: null, canStartAgent: true,
          readOnlySession: action === 'history',
          composerState: showError ? createAiComposerState({
            lastError: { kind: 'unknown', message: t('ai.workspace.reconnectUnsettled'), retryable: false },
          }) : undefined,
          onDismissError: () => setShowError(false),
          agentUnavailableReason: unavailable && !(action === 'continue' && longText) ? t(action === 'history' ? 'ai.workspace.sessions.previousTerminalReadOnly'
            : longText ? 'terminal.occupancy.conflict' : 'agent.availability.needsTerminal') : null,
          onReconnectTerminal: unavailable && action === 'reconnect' ? () => setUnavailable(false) : undefined,
          onContinueOnReconnectedTerminal: unavailable && action === 'continue' ? () => setUnavailable(false) : undefined,
          onOpenModel: unavailable && action === 'settings' ? () => setUnavailable(false) : undefined,
          historicalContinuationAvailable: true,
          defaultDraft: 'hello', onSubmit: ({ content }) => setSent(content),
          executionSurfaceNotice: h(React.Fragment, null,
            longText && h(Alert, { variant: 'info', size: 'sm', role: 'status' },
              h(AlertDescription, null, t('terminal.occupancy.released'))),
            longText && h(AiErrorNotice, { title: t('ai.workspace.recovery.title') },
              t('ai.error.streamSyncPersistent')),
            h(AiTaskStrip, { steps: [{ id: 'inspect', title: t('ai.workspace.tasks.title'), status: 'inProgress' }] }),
            direct ? null : h(AgentTerminalBusyNotice, {
            disabled: false, state: 'unavailable', onSwitchDirect: () => setDirect(true),
          })),
        }), h('output', null, sent));
    }
    ReactDOM.createRoot(document.getElementById('root')).render(h(Preview));
    return { action: t(action === 'reconnect' ? 'ai.workspace.status.reconnect'
      : action === 'continue' ? 'ai.workspace.continueOnReconnectedTerminal' : 'ai.workspace.status.openSettings'),
      direct: t('agent.executionSurface.v1.switchDirect'), notice: t('agent.executionSurface.v1.unavailableDescription'),
      dismiss: t('ai.workspace.recovery.dismiss') };
  }, { locale, action, longText });
  const notice = page.locator('[data-slot="terminal-busy-notice"]');
  await notice.waitFor({ timeout: 10000 }).catch(error => assert.fail(`${error.message}\n${errors.join('\n')}`));
  const statusNotices = page.locator('[data-slot="ai-workspace-status-notices"]');
  assert.equal(await statusNotices.evaluate(el => {
    const composer = el.closest('[data-composer-seat]');
    const input = composer?.querySelector('[data-composer-card]');
    return Boolean(input && el.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING);
  }), true, 'Workspace status notices must be above the input in the composer');
  assert.ok((await notice.textContent()).includes(labels.notice));
  for (const width of [1000, 640, 420, 320]) {
    await page.setViewportSize({ width, height: longText ? 900 : 640 });
    await page.waitForFunction(() => [...document.querySelectorAll('[data-slot="ai-notice-transition"][data-open]')]
      .every(panel => panel.getBoundingClientRect().height >= panel.scrollHeight - 1));
    const wrapping = await page.locator('[data-slot="ai-composer-notices"] [data-slot="alert-description"]').evaluateAll(elements =>
      elements.map(el => ({ wrap: getComputedStyle(el).textWrap,
        fits: el.scrollWidth <= el.clientWidth })));
    assert.ok(wrapping.length > 0, 'Notice descriptions must be rendered');
    for (const description of wrapping) {
      assert.equal(description.wrap, 'wrap', `Notice text uses natural wrapping at ${width}px`);
      assert.ok(description.fits, `Notice text must fit at ${width}px`);
    }
    const fits = await notice.evaluate(el => {
      const box = el.getBoundingClientRect();
      const button = el.querySelector('button').getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth && button.right <= box.right && button.bottom <= box.bottom;
    });
    assert.ok(fits, `Notice and action must fit at ${width}px`);
    const noticeWidths = await page.locator('[data-slot="ai-composer-notices"]').evaluate(el => {
      const input = el.parentElement.querySelector('[data-composer-card]').getBoundingClientRect();
      const boxes = [el, ...el.children, ...el.querySelectorAll('[data-slot="ai-workspace-status-notices"] > [data-slot="alert"], [data-slot="terminal-busy-notice"]')]
        .filter(notice => notice.getBoundingClientRect().width > 0)
        .map(notice => notice.getBoundingClientRect());
      return { inputWidth: input.width, inputCenter: input.x + input.width / 2,
        boxes: boxes.map(box => ({ width: box.width, center: box.x + box.width / 2 })) };
    });
    for (const box of noticeWidths.boxes) {
      assert.ok(Math.abs(box.width - (noticeWidths.inputWidth - 16)) < 1,
        `All composer notices share a narrower width at ${width}px`);
      assert.ok(Math.abs(box.center - noticeWidths.inputCenter) < 1, 'Notices stay centered above the input');
    }
    const availability = statusNotices.getByRole('status', { name: locale === 'zh-CN' ? 'Agent 当前不可用' : 'Agent is unavailable' });
    if (action === 'none' || action === 'history') {
      await page.evaluate(() => document.fonts.ready);
      const geometry = await availability.evaluate(el => {
        const icon = el.querySelector(':scope > svg').getBoundingClientRect();
        const text = el.querySelector('[data-slot="alert-description"] > span');
        const box = text.getBoundingClientRect();
        return { offset: icon.y + icon.height / 2 - box.y - parseFloat(getComputedStyle(text).lineHeight) / 2,
          gap: box.x - icon.right };
      });
      assert.equal(geometry.offset, 0, `Availability icon is centered on the first text line for ${action} at ${width}px`);
      assert.equal(geometry.gap, 4);
      await availability.screenshot({ path: `/tmp/shellspan-availability-${action}-${locale}-${width}${longText ? '-long' : ''}.png` });
    }
    const actionableNotices = action === 'none' || action === 'history' ? [notice] : [notice, availability];
    if (action === 'continue' && longText) {
      actionableNotices.push(page.locator('[data-slot="ai-workspace-error-notices"] [data-ai-error-notice]'));
    }
    for (const target of actionableNotices) {
      assert.equal(await target.locator('button svg').count(), 0, 'Notice actions must remain text-only');
      const geometry = await target.evaluate(el => {
        const box = el.getBoundingClientRect();
        const button = el.querySelector('button').getBoundingClientRect();
        const text = el.querySelector('[data-slot="alert-description"] > span');
        const textBox = text.getBoundingClientRect();
        const description = el.querySelector('[data-slot="alert-description"]');
        const descriptionBox = description.getBoundingClientRect();
        const inlineWidth = parseFloat(getComputedStyle(text).flexBasis) + button.width + parseFloat(getComputedStyle(description).columnGap);
        const icon = el.querySelector(':scope > svg')?.getBoundingClientRect();
        const firstLineCenter = textBox.y + parseFloat(getComputedStyle(text).paddingTop) + parseFloat(getComputedStyle(text).lineHeight) / 2;
        return { height: box.height, buttonHeight: button.height,
          buttonFontSize: getComputedStyle(el.querySelector('button')).fontSize,
          buttonOffset: button.y + button.height / 2 - firstLineCenter,
          wrapped: button.top >= textBox.bottom,
          needsWrap: inlineWidth > descriptionBox.width,
          rightInset: descriptionBox.right - button.right,
          iconSize: icon ? [icon.width, icon.height] : null,
          iconOffset: icon ? icon.y + icon.height / 2 - firstLineCenter : null,
          gap: icon ? textBox.x - icon.right : null,
          fits: el.scrollWidth <= el.clientWidth && button.right <= box.right && button.bottom <= box.bottom };
      });
      assert.equal(geometry.buttonHeight, 16, `Compact action height at ${width}px`);
      assert.equal(geometry.buttonFontSize, '11px', 'Notice actions use smaller text');
      assert.ok(geometry.fits, `Action must remain inside the notice at ${width}px`);
      assert.ok(Math.abs(geometry.rightInset) < 1,
        `Action must align with the description's right edge at ${width}px`);
      if (geometry.iconOffset !== null) {
        assert.deepEqual(geometry.iconSize, [14, 14]);
        assert.ok(Math.abs(geometry.iconOffset) <= 1, 'Notice icon aligns with the first text line');
        assert.equal(geometry.gap, 4);
      }
      if (width === 1000) {
        if (locale === 'zh-CN' && !longText) assert.equal(geometry.height, 30, 'Single-line action notice remains 30px compact');
      }
      assert.equal(geometry.wrapped, geometry.needsWrap, 'Actions wrap when the text and button do not fit together');
      if (geometry.wrapped) assert.ok(geometry.height > 30, 'Narrow notices wrap without clipping');
      else assert.equal(geometry.buttonOffset, 0, 'Action and first text line centers match');
    }
    await page.screenshot({ path: `/tmp/shellspan-terminal-action-notices-${locale}-${action}-${width}${longText ? '-long' : ''}.png` });
  }
  if (action === 'none' || action === 'history') {
    await page.close();
    continue;
  }
  if (action === 'continue' && longText) {
    const dismiss = page.getByRole('button', { name: labels.dismiss, exact: true });
    await dismiss.press('Enter');
    await dismiss.waitFor({ state: 'detached' });
  }
  await page.getByRole('button', { name: labels.action, exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: labels.action, exact: true }).waitFor({ state: 'detached' });
  const editor = page.locator('[contenteditable="true"]');
  await editor.press('Enter');
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'hello');
  assert.equal(await notice.count(), 1, 'Chat must remain available when visible commands are unavailable');
  await page.screenshot({ path: '/tmp/shellspan-terminal-busy-notice.png' });
  await page.getByRole('button', { name: labels.direct, exact: true }).click();
  await notice.waitFor({ state: 'detached' });
  await page.close();
  }
} finally {
  await browser.close();
}
