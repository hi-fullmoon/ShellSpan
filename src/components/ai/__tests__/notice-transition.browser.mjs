import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { chromium, webkit } from 'playwright';

const engine = process.env.SHELLSPAN_TEST_ENGINE === 'webkit' ? webkit : chromium;
const browserChannel = process.env.SHELLSPAN_BROWSER_CHANNEL || process.env.SHELLSPAN_TEST_BROWSER_CHANNEL;
const browser = await engine.launch(engine === chromium && browserChannel ? { channel: browserChannel } : {});
try {
  for (const locale of ['zh-CN', 'en-US']) {
    for (const width of [1000, 320]) {
      for (const reducedMotion of ['no-preference', 'reduce']) {
        const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        // Mount the real workspace in isolation; the desktop app entry requires Tauri.
        await page.route('**/*', async route => {
          if (!route.request().isNavigationRequest()) return route.continue();
          const response = await route.fetch();
          const dom = new JSDOM(await response.text());
          dom.window.document.querySelector('script[src^="/src/main.tsx"]').remove();
          await route.fulfill({ response, body: dom.serialize() });
          dom.window.close();
        });
        await page.goto(process.env.SHELLSPAN_TEST_URL ?? 'http://localhost:1420');
        const notices = await page.evaluate(async locale => {
          const source = await (await fetch('/src/hooks/useI18n.ts')).text();
          const reactUrl = source.match(/from "([^"]*\/react\.js\?v=[^"]+)"/)[1];
          const mainSource = await (await fetch('/src/main.tsx')).text();
          const domUrl = mainSource.match(/from "([^"]*\/react-dom_client\.js\?v=[^"]+)"/)[1];
          const { default: React } = await import(reactUrl);
          const { default: ReactDOM } = await import(domUrl);
          const { AiWorkspaceRoot } = await import('/src/components/ai/workspace/ai-workspace-root.tsx');
          const { createAiComposerState } = await import('/src/lib/ai/composer-machine.ts');
          const { initI18n, t } = await import('/src/locales/index.ts');
          const { useAppStore } = await import('/src/stores/appStore.ts');
          await import('/src/styles/base.css');
          await import('/src/components/ai/styles/styles.css');
          useAppStore.setState({ locale });
          await initI18n(locale);
          const h = React.createElement;
          const errorNotice = { action: t('ai.workspace.recovery.dismiss'), message: t('ai.workspace.reconnectUnsettled'), id: 'error' };
          const reconnectNotice = { action: t('ai.workspace.continueOnReconnectedTerminal'), message: t('ai.workspace.reconnectAvailable'), id: 'reconnect' };
          const notices = [errorNotice, reconnectNotice];
          // Pause the real entrance transitions before they finish, including first mount.
          const entered = new Set();
          const captureEntrance = event => {
            const panel = event.target;
            if (!panel.matches('[data-slot="ai-notice-transition"][data-open]') || entered.has(panel)) return;
            entered.add(panel);
            panel.dataset.entranceCaptured = '';
            for (const animation of panel.getAnimations()) {
              animation.pause();
              animation.currentTime = 90;
            }
            if (entered.size === notices.length) document.removeEventListener('transitionrun', captureEntrance);
          };
          document.addEventListener('transitionrun', captureEntrance);
          function Preview() {
            const [context, setContext] = React.useState(() => ({ key: 'tab-1' }));
            const [settling, setSettling] = React.useState(false);
            const [error, setError] = React.useState(true);
            const [reconnect, setReconnect] = React.useState(true);
            React.useEffect(() => {
              const restore = ({ detail }) => {
                if (!detail || detail === errorNotice.id) setError(true);
                if (!detail || detail === reconnectNotice.id) setReconnect(true);
              };
              const switchContext = ({ detail }) => {
                setContext({ key: detail.key });
                setSettling(Boolean(detail.settling));
                setError(Boolean(detail.error));
                setReconnect(Boolean(detail.reconnect));
              };
              const settleContext = ({ detail }) => {
                setSettling(false);
                setError(Boolean(detail.error));
                setReconnect(Boolean(detail.reconnect));
              };
              document.addEventListener('restore-notices', restore);
              document.addEventListener('switch-context', switchContext);
              document.addEventListener('settle-context', settleContext);
              return () => {
                document.removeEventListener('restore-notices', restore);
                document.removeEventListener('switch-context', switchContext);
                document.removeEventListener('settle-context', settleContext);
              };
            }, []);
            return h('main', { className: 'ai-panel-shell p-4', 'data-ai-scope': 'terminal' },
              h(AiWorkspaceRoot, {
                scope: 'terminal', view: null, canStartAgent: true,
                submissionContext: context,
                contextSettling: settling,
                composerState: createAiComposerState({
                  phase: 'idle', runtimeStatus: 'idle', draft: reconnectNotice.message,
                  lastError: error ? { kind: 'unknown', message: errorNotice.message, retryable: false } : null,
                }),
                onDismissError: () => setError(false),
                onContinueOnReconnectedTerminal: reconnect ? () => setReconnect(false) : undefined,
              }));
          }
          ReactDOM.createRoot(document.getElementById('root')).render(h(Preview));
          return notices;
        }, locale);
        const panels = page.locator('[data-slot="ai-composer-notices"] [data-slot="ai-notice-transition"]');
        const checkVisibleNotices = async () => {
          for (const { action, message } of notices) {
            const panel = panels.filter({ hasText: message });
            await panel.getByRole('button', { name: action, exact: true }).waitFor();
          }
          assert.equal(await panels.count(), notices.length, 'The composer shows the error and reconnect notices');
        };
        await checkVisibleNotices();
        await page.evaluate(() => document.fonts.ready);
        if (reducedMotion === 'no-preference') {
          await page.waitForFunction(count => document.querySelectorAll('[data-entrance-captured]').length === count, notices.length);
          const entrances = await panels.evaluateAll(elements => elements.map(el => ({
            height: el.getBoundingClientRect().height, fullHeight: el.scrollHeight,
            opacity: Number(getComputedStyle(el).opacity), inert: el.inert,
          })));
          assert.ok(entrances.every(panel => panel.height > 0 && panel.height < panel.fullHeight),
            'The error and reconnect notices expand during entrance');
          assert.ok(entrances.every(panel => panel.opacity > 0 && panel.opacity < 1 && !panel.inert),
            'Notices fade in while their controls remain available');
          await page.screenshot({ path: `/tmp/shellspan-notice-transition-${locale}-${width}-entering.png` });
          await panels.evaluateAll(elements => elements.forEach(el => el.getAnimations().forEach(animation => animation.finish())));
        }
        if (reducedMotion === 'reduce') {
          const durations = await panels.evaluateAll(elements => elements.map(el => ({
            transition: getComputedStyle(el).transitionDuration,
            animation: getComputedStyle(el).animationDuration,
          })));
          assert.ok(durations.every(duration => duration.transition === '0s' && duration.animation === '0s'),
            'Reduced motion disables both transitions and animations');
        }
        const draft = await page.getByRole('textbox').textContent();
        const panelBoxes = await panels.evaluateAll(elements => elements.map(el => ({
          height: el.getBoundingClientRect().height, fits: el.scrollWidth <= el.clientWidth,
        })));
        assert.ok(panelBoxes.every(box => box.height > 0 && box.fits), 'Both notices fit the container');
        if (reducedMotion === 'no-preference') {
          await page.screenshot({ path: `/tmp/shellspan-notice-transition-${locale}-${width}-before.png` });
        }
        for (const [index, { action, message, id }] of notices.entries()) {
          const panel = panels.filter({ hasText: message });
          const button = panel.locator('button').filter({ hasText: action });
          const before = await panel.evaluate(el => ({ height: el.getBoundingClientRect().height, text: el.textContent }));
          // Start the real action and inspect the browser's actual CSS transition.
          await button.evaluate(el => el.click());
          if (reducedMotion === 'no-preference') {
            await panel.waitFor();
            await page.waitForFunction(() => document.querySelector('[data-slot="ai-notice-transition"][data-ending-style]')?.getAnimations().length > 0);
            const middle = await panel.evaluate(el => {
              for (const animation of el.getAnimations()) {
                animation.pause();
                animation.currentTime = 90;
              }
              return { height: el.getBoundingClientRect().height, opacity: Number(getComputedStyle(el).opacity),
                inert: el.inert, hidden: el.getAttribute('aria-hidden'), text: el.textContent };
            });
            assert.ok(middle.height > 0 && middle.height < before.height, 'Notice height shrinks during exit');
            assert.ok(middle.opacity > 0 && middle.opacity < 1, 'Notice fades during exit');
            assert.equal(middle.inert, true, 'Departing controls cannot receive focus or clicks');
            assert.equal(middle.hidden, 'true');
            assert.equal(middle.text, before.text, 'Exit keeps the original notice text and action');
            await page.screenshot({ path: `/tmp/shellspan-notice-transition-${locale}-${width}-${id}-exiting.png` });
            // Restore the notice during exit to cover cancellation and rapid state changes.
            await page.evaluate(id => document.dispatchEvent(new CustomEvent('restore-notices', { detail: id })), id);
            await page.waitForFunction(() => !document.querySelector('[data-slot="ai-notice-transition"][data-ending-style]'));
            assert.equal(await panel.getAttribute('inert'), null);
            assert.equal(await panels.count(), notices.length - index, 'Only the departing notice is restored');
            await button.evaluate(el => el.click());
            await page.waitForFunction(() => document.querySelector('[data-slot="ai-notice-transition"][data-ending-style]')?.getAnimations().length > 0);
            await panel.evaluate(el => el.getAnimations().forEach(animation => animation.finish()));
          }
          await panel.waitFor({ state: 'detached' });
          assert.equal(await panels.count(), notices.length - index - 1, 'The dismissed notice is removed');
          assert.equal(await page.getByRole('textbox').textContent(), draft, 'Exit preserves the unsent draft');
        }
        assert.equal(await page.locator('[data-slot="ai-workspace-error-notices"]').isVisible(), false);
        assert.equal(await page.locator('[data-slot="ai-workspace-status-notices"]').isVisible(), false);
        // Notices arriving after the workspace is already mounted also animate.
        await page.evaluate(() => {
          const capture = event => {
            const panel = event.target;
            if (!panel.matches('[data-slot="ai-notice-transition"][data-open]')) return;
            panel.dataset.reentryCaptured = '';
            panel.getAnimations().forEach(animation => { animation.pause(); animation.currentTime = 90; });
          };
          globalThis.__noticeReentryCapture = capture;
          document.addEventListener('transitionrun', capture);
          document.dispatchEvent(new Event('restore-notices'));
        });
        await checkVisibleNotices();
        if (reducedMotion === 'no-preference') {
          await page.waitForFunction(count => document.querySelectorAll('[data-reentry-captured]').length === count, notices.length);
          const opacity = await panels.evaluateAll(elements => elements.map(el => Number(getComputedStyle(el).opacity)));
          assert.ok(opacity.every(value => value > 0 && value < 1), 'Restored notices fade in again');
          await panels.evaluateAll(elements => elements.forEach(el => el.getAnimations().forEach(animation => animation.finish())));
        }
        await page.evaluate(() => {
          if (globalThis.__noticeReentryCapture) {
            document.removeEventListener('transitionrun', globalThis.__noticeReentryCapture);
            delete globalThis.__noticeReentryCapture;
          }
        });
        // Switching to a clean tab drops departing notices immediately without an exit animation.
        const switchTransitions = await page.evaluate(async () => {
          let runs = 0;
          const onRun = event => {
            if (event.target instanceof Element && event.target.matches('[data-slot="ai-notice-transition"]')) runs++;
          };
          document.addEventListener('transitionrun', onRun);
          document.dispatchEvent(new CustomEvent('switch-context', {
            detail: { key: 'tab-2', settling: false, error: false, reconnect: false },
          }));
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const afterCleanSwitch = {
            panels: document.querySelectorAll('[data-slot="ai-composer-notices"] [data-slot="ai-notice-transition"]').length,
            ending: document.querySelectorAll('[data-slot="ai-notice-transition"][data-ending-style]').length,
            runs,
          };
          // Switching back to a tab with existing notices after a settling frame mounts them immediately without entrance animation.
          document.dispatchEvent(new CustomEvent('switch-context', {
            detail: { key: 'tab-3', settling: true, error: false, reconnect: false },
          }));
          await new Promise(resolve => requestAnimationFrame(resolve));
          document.dispatchEvent(new CustomEvent('settle-context', {
            detail: { error: true, reconnect: true },
          }));
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const settledPanels = [...document.querySelectorAll('[data-slot="ai-composer-notices"] [data-slot="ai-notice-transition"]')];
          const afterSettledSwitch = {
            panels: settledPanels.length,
            allFullOpacity: settledPanels.every(el => Number(getComputedStyle(el).opacity) === 1),
            allFullHeight: settledPanels.every(el => el.getBoundingClientRect().height > 0 && Math.abs(el.getBoundingClientRect().height - el.scrollHeight) <= 1),
            runs,
          };
          document.removeEventListener('transitionrun', onRun);
          return { afterCleanSwitch, afterSettledSwitch };
        });
        assert.equal(switchTransitions.afterCleanSwitch.panels, 0, 'Switching to a clean tab removes old notice panels immediately');
        assert.equal(switchTransitions.afterCleanSwitch.ending, 0, 'Switching tabs must not run an exit transition on old notices');
        assert.equal(switchTransitions.afterCleanSwitch.runs, 0, 'Switching tabs must not trigger notice CSS transitions');
        assert.equal(switchTransitions.afterSettledSwitch.panels, notices.length, 'Settled notices mount on the target tab');
        assert.equal(switchTransitions.afterSettledSwitch.allFullOpacity, true, 'Settled target tab notices render at full opacity immediately');
        assert.equal(switchTransitions.afterSettledSwitch.allFullHeight, true, 'Settled target tab notices render at full height immediately');
        assert.equal(switchTransitions.afterSettledSwitch.runs, 0, 'Settled target tab notices do not replay entrance transitions');
        // Dismissing a settled notice on the target tab still plays its exit transition.
        const targetNotice = notices[1];
        const targetPanel = panels.filter({ hasText: targetNotice.message });
        await targetPanel.locator('button').filter({ hasText: targetNotice.action }).evaluate(el => el.click());
        if (reducedMotion === 'no-preference') {
          await page.waitForFunction(() => document.querySelector('[data-slot="ai-notice-transition"][data-ending-style]')?.getAnimations().length > 0);
          await targetPanel.evaluate(el => el.getAnimations().forEach(animation => animation.finish()));
        }
        await targetPanel.waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
}
