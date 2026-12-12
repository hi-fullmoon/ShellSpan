import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { chromium, webkit } from 'playwright';
import { createServer } from 'vite';
import tailwindcss from '@tailwindcss/vite';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const artifacts = join(root, 'artifacts/tests/sftp-preview-toolbar');
await mkdir(artifacts, { recursive: true });
// Render actual repository files through the production preview and translations.
const files = await Promise.all(['src/components/ui/button.tsx', 'public/shellspan-icon.svg', 'src/lib/ai/retry-policy.json'].map(async relativePath => {
  const path = join(root, relativePath);
  return {
    path, name: relativePath.split('/').at(-1), content: await readFile(path, 'utf8'),
    size: (await stat(path)).size, isText: true, contentEncoding: 'utf8', truncated: false,
  };
}));
const largeSource = await readFile(join(root, 'src/locales/zh-CN.ts'), 'utf8');
const licenseSource = await readFile(join(root, 'LICENSE'), 'utf8');
const readmeSource = await readFile(join(root, 'README.md'), 'utf8');
const tree = execFileSync('git', ['ls-tree', '-r', '--format=%(objectmode)%x09%(objecttype)%x09%(objectname)%x09%(path)', 'HEAD'], { cwd: root, encoding: 'utf8' });
const richFiles = [
  ['README.md', readmeSource, 'utf8'],
  ['shellspan-tree.tsv', `Mode\tType\tObject\tPath\n${tree}`, 'utf8'],
  ['shellspan-docs.zip', zipSync({ 'README.md': Buffer.from(readmeSource), 'LICENSE': Buffer.from(licenseSource) }), 'base64'],
  ['geist-latin-wght-normal.woff2', await readFile(join(root, 'node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2')), 'base64'],
  ['icon.icns', await readFile(join(root, 'src-tauri/icons/icon.icns')), 'base64'],
].map(([name, data, contentEncoding]) => ({
  path: join(root, name), name, content: Buffer.from(data).toString(contentEncoding),
  size: Buffer.byteLength(data), isText: contentEncoding === 'utf8', contentEncoding, truncated: false,
}));
let desktopApplication;
let installedApplications;
if (process.platform === 'darwin') {
  const systemApplications = '/System/Applications';
  const textEdit = join(systemApplications, 'TextEdit.app', 'Contents');
  const pngPath = join(artifacts, 'textedit-app-icon.png');
  execFileSync('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '32', join(textEdit, 'Resources/AppIcon.icns'), '--out', pngPath]);
  const readBundleField = (bundle, key) => execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', join(bundle, 'Info.plist')], { encoding: 'utf8' }).trim();
  desktopApplication = {
    id: readBundleField(textEdit, 'CFBundleIdentifier'),
    name: readBundleField(textEdit, 'CFBundleName'),
    icon: `data:image/png;base64,${(await readFile(pngPath)).toString('base64')}`,
  };
  // Use actual installed apps for overflow coverage on machines with differing file associations.
  installedApplications = (await readdir(systemApplications)).filter(name => name.endsWith('.app')).slice(0, 16).map(name => ({
    id: readBundleField(join(systemApplications, name, 'Contents'), 'CFBundleIdentifier'),
    name,
  }));
}
const server = await createServer({
  root, configFile: false, appType: 'custom', logLevel: 'error',
  cacheDir: join(artifacts, 'vite-cache'),
  resolve: { alias: { '@': join(root, 'src') } }, esbuild: { jsx: 'automatic' },
  optimizeDeps: {
    entries: ['src/components/sftp/__tests__/sftp-preview-toolbar.browser.tsx'],
    include: ['react', 'react-dom/client', 'react/jsx-dev-runtime'],
  },
  plugins: [tailwindcss()], server: { host: '127.0.0.1', port: 0, hmr: false },
});
server.middlewares.use('/__sftp_preview_toolbar', (request, response) => {
  response.setHeader('Content-Type', 'text/html');
  if (request.url?.includes('?block-icons')) response.setHeader('Content-Security-Policy', "img-src 'none'");
  response.end('<!doctype html><html><body><main id="root"></main></body></html>');
});

const waitForBackground = (button, filled, pseudoElement) => button.evaluate((element, { filled, pseudoElement }) => new Promise((resolve, reject) => {
  const deadline = performance.now() + 3000;
  const check = () => {
    const color = getComputedStyle(element, pseudoElement).backgroundColor;
    const transparent = color === 'rgba(0, 0, 0, 0)' || color === 'transparent';
    if (transparent !== filled) resolve();
    else if (performance.now() > deadline) reject(new Error(`Unexpected button background: ${color}, filled=${filled}`));
    else requestAnimationFrame(check);
  };
  check();
}), { filled, pseudoElement });

const readHighlight = button => button.evaluate(async element => {
  await Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished));
  const style = getComputedStyle(element, '::before');
  const bounds = element.getBoundingClientRect();
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  context.fillStyle = style.backgroundColor;
  context.fillRect(0, 0, 1, 1);
  return {
    left: bounds.left + Number.parseFloat(style.left),
    right: bounds.right - Number.parseFloat(style.right),
    leftCorners: [style.borderTopLeftRadius, style.borderBottomLeftRadius],
    rightCorners: [style.borderTopRightRadius, style.borderBottomRightRadius],
    height: style.height,
    alpha: context.getImageData(0, 0, 1, 1).data[3],
  };
});

try {
  await server.listen();
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      for (const locale of ['zh-CN', 'en-US']) {
        const labels = locale === 'zh-CN'
          ? { open: '打开', options: '打开选项', defaultApp: '默认应用', defaultCopy: '默认应用（打开本地副本）', reveal: '打开所在文件夹', revealRemote: '在远程文件列表中定位', saveAs: '另存为…', wrap: '切换自动换行', copy: '复制内容', copyPath: '复制路径', maximize: '最大化预览', find: '在文件中查找', lineNumbers: '显示/隐藏行号', checkerboard: '切换透明背景网格', rotate: '顺时针旋转 90°', actualSize: '切换实际大小 (1:1)', zoomIn: '放大', zoomOut: '缩小', reset: '恢复原始比例' }
          : { open: 'Open', options: 'Open options', defaultApp: 'Default app', defaultCopy: 'Default app (open local copy)', reveal: 'Open containing folder', revealRemote: 'Show in remote file list', saveAs: 'Save as…', wrap: 'Toggle line wrapping', copy: 'Copy content', copyPath: 'Copy Path', maximize: 'Maximize preview', find: 'Find in file', lineNumbers: 'Toggle line numbers', checkerboard: 'Toggle transparent checkerboard', rotate: 'Rotate 90° clockwise', actualSize: 'Toggle actual size (1:1)', zoomIn: 'Zoom in', zoomOut: 'Zoom out', reset: 'Reset zoom' };
        const page = await browser.newPage();
        let workerCount = 0;
        page.on('worker', () => { workerCount += 1; });
        if (engine.name() === 'chromium') await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        for (const theme of ['light', 'dark']) {
          for (const [width, height] of [[380, 600], [1280, 800], [1600, 1100]]) {
            await page.setViewportSize({ width, height });
            for (const file of files) {
              const image = file.name.endsWith('.svg');
              const json = file.name.endsWith('.json');
              await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__sftp_preview_toolbar`);
              await page.evaluate(async ({ file, locale, theme, json }) => {
                document.documentElement.dataset.theme = theme;
                const { mountPreview } = await import('/src/components/sftp/__tests__/sftp-preview-toolbar.browser.tsx');
                await mountPreview(file, locale, json);
              }, { file, locale, theme, json });
              const dialog = page.getByRole('dialog');
              await dialog.waitFor();
              await dialog.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
              if (!image) {
                const code = dialog.locator('code[data-highlighted="true"]');
                await code.first().waitFor({ timeout: 15000 });
                assert.equal(await code.evaluateAll(nodes => nodes.map(node => node.textContent).join('\n')), file.content, 'Highlighting preserves the source exactly');
                assert.equal(await code.locator('script, img, iframe').count(), 0, 'Source markup is never rendered as live elements');
                const token = code.locator(json ? '.hljs-attr' : '.hljs-keyword').first();
                assert.notEqual(await token.evaluate(element => getComputedStyle(element).color), await code.first().evaluate(element => getComputedStyle(element).color), 'Syntax tokens have a visible theme color');
                assert.equal(await token.evaluate(element => getComputedStyle(element).userSelect), 'text', 'Highlighted tokens remain selectable');
                if (!json) assert.ok(await code.locator('.hljs-tag').count() > 0, 'TSX includes JSX highlighting');
              }
              const dialogBounds = await dialog.boundingBox();
              assert.ok(Math.abs(dialogBounds.width - Math.min(1152, width - 32)) < 1, 'Preview uses the enlarged width within the window');
              assert.ok(Math.abs(dialogBounds.height - height * 0.9) < 1, 'Preview uses 90% of the window height');
              assert.ok(dialogBounds.x >= 16 && dialogBounds.y >= 16, 'Preview keeps space around the window edges');
              const fileMetadata = dialog.locator('[data-slot="sftp-preview-metadata"]');
              const typeBadge = fileMetadata.locator('[data-slot="badge"][data-variant="secondary"]');
              const fileSize = fileMetadata.locator('[data-slot="sftp-preview-file-size"]');
              assert.equal(await typeBadge.textContent(), image ? 'SVG' : json ? 'JSON' : 'TSX');
              assert.match(await fileSize.textContent(), /^\d+(?:\.\d+)? [KMGT]?B$/);
              await waitForBackground(typeBadge, true);
              await waitForBackground(fileSize, false);
              const filePath = dialog.locator('[data-slot="dialog-description"]');
              assert.equal(await filePath.getAttribute('title'), null);
              const copyPathButton = dialog.locator('[data-slot="dialog-header"]').getByRole('button', { name: labels.copyPath, exact: true });
              const [pathBounds, copyPathBounds, badgeBounds, sizeBounds] = await Promise.all([
                filePath.boundingBox(),
                copyPathButton.boundingBox(),
                typeBadge.boundingBox(),
                fileSize.boundingBox(),
              ]);
              assert.ok(Math.abs(copyPathBounds.x - pathBounds.x - pathBounds.width - 4) < 1, 'Copy path sits directly beside the path');
              assert.ok(badgeBounds.x >= copyPathBounds.x + copyPathBounds.width + 7, 'The type badge sits to the right of the path group');
              assert.ok(Math.abs(sizeBounds.x - badgeBounds.x - badgeBounds.width - 8) < 1, 'The size sits outside the type badge');
              const pathCenter = pathBounds.y + pathBounds.height / 2;
              assert.ok([copyPathBounds, badgeBounds, sizeBounds].every(bounds => Math.abs(bounds.y + bounds.height / 2 - pathCenter) < 1),
                'The copy path, type, and size stay on the same line as the path');
              assert.ok(await fileMetadata.evaluate(element => element.scrollWidth <= element.clientWidth), 'The type and size fit beside a long path');
              const openButton = dialog.getByRole('button', { name: labels.open, exact: true });
              const optionsButton = dialog.getByRole('button', { name: labels.options, exact: true });
              const openBounds = await openButton.boundingBox();
              const optionsBounds = await optionsButton.boundingBox();
              const header = dialog.locator('[data-slot="dialog-header"]');
              const surface = dialog.locator('[data-slot="sftp-preview-surface"]');
              const surfaceBounds = await surface.boundingBox();
              assert.ok(await header.getByRole('button', { name: labels.open, exact: true }).isVisible());
              assert.ok(await header.getByRole('button', { name: labels.options, exact: true }).isVisible());
              const maximizeButton = header.getByRole('button', { name: labels.maximize, exact: true });
              const maximizeBounds = await maximizeButton.boundingBox();
              const close = header.locator('[data-slot="dialog-close"]');
              const closeBounds = await close.boundingBox();
              assert.equal(maximizeBounds.y, openBounds.y, 'Maximize and open controls stay aligned');
              assert.equal(maximizeBounds.height, openBounds.height);
              assert.ok(Math.abs(maximizeBounds.x - optionsBounds.x - optionsBounds.width - 8) < 1,
                'The maximize button is 8px from the split button');
              assert.equal(closeBounds.y, openBounds.y, 'Open and close controls stay aligned');
              assert.equal(closeBounds.height, openBounds.height);
              assert.ok(Math.abs(closeBounds.x - maximizeBounds.x - maximizeBounds.width - 8) < 1,
                'The close button is 8px from the maximize button');
              assert.equal(await header.locator('[data-slot="sftp-preview-metadata"]').count(), 1);
              assert.ok(surfaceBounds.y > openBounds.y + openBounds.height, 'The preview starts below the file controls');
              assert.equal(surfaceBounds.width, dialogBounds.width - 2, 'The preview fills the space between the dialog edges');
              assert.equal(await openButton.textContent(), labels.open, 'The primary open action has a visible label');
              assert.equal(openBounds.height, 32);
              assert.equal(await openButton.locator('img, svg').count(), 0, 'Open uses just its label without an application icon');
              assert.equal(optionsBounds.width, 20, 'The arrow segment uses the compact width');
              assert.equal(optionsBounds.height, openBounds.height);
              assert.equal(optionsBounds.y, openBounds.y);
              assert.ok(Math.abs(optionsBounds.x - openBounds.x - openBounds.width) < 1, 'Both sides form one split button');
              await page.mouse.move(0, 0);
              for (const button of [openButton, optionsButton]) {
                await waitForBackground(button, false);
                assert.equal(await button.evaluate(element => getComputedStyle(element).borderTopWidth), '0px');
              }
              if (!image && !json) {
                for (const [hovered, adjacent] of [[openButton, optionsButton], [optionsButton, openButton]]) {
                  await hovered.hover();
                  await Promise.all([waitForBackground(hovered, true, '::before'), waitForBackground(adjacent, true, '::before')]);
                  await waitForBackground(hovered, false);
                  const [open, options] = await Promise.all([readHighlight(openButton), readHighlight(optionsButton)]);
                  const [primary, secondary] = hovered === openButton ? [open, options] : [options, open];
                  assert.ok(primary.alpha > secondary.alpha && secondary.alpha > 0, 'The hovered segment has a stronger fill than its neighbor');
                  assert.ok(Math.abs(open.right - options.left) < 0.1, 'The hover fills meet without a gap');
                  assert.deepEqual([open.height, options.height], ['28px', '28px']);
                  assert.deepEqual([...open.rightCorners, ...options.leftCorners], ['0px', '0px', '0px', '0px']);
                  assert.ok([...open.leftCorners, ...options.rightCorners].every(radius => Number.parseFloat(radius) > 0));
                }
                await page.mouse.move(0, 0);
                await Promise.all([waitForBackground(openButton, false, '::before'), waitForBackground(optionsButton, false, '::before')]);
              }
              assert.ok(optionsBounds.x + optionsBounds.width <= dialogBounds.x + dialogBounds.width);
              if (width === 380) {
                await optionsButton.focus();
                await page.keyboard.press('Enter');
                const menu = page.getByRole('menu');
                const defaultApp = menu.getByRole('menuitem', { name: json ? labels.defaultCopy : labels.defaultApp, exact: true });
                await defaultApp.waitFor();
                await menu.getByRole('menuitem', { name: json ? labels.revealRemote : labels.reveal, exact: true }).waitFor();
                await menu.getByRole('menuitem', { name: labels.saveAs, exact: true }).waitFor();
                const usesSystemPicker = await page.evaluate(() => navigator.platform.toLowerCase().includes('win'));
                const appChoice = usesSystemPicker
                  ? (locale === 'zh-CN' ? '选择其他应用…' : 'Choose another app…')
                  : (locale === 'zh-CN' ? '无法读取应用列表' : 'Could not load apps');
                const choice = menu.getByRole('menuitem', { name: appChoice, exact: true });
                await choice.waitFor();
                await menu.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
                const menuBounds = await menu.boundingBox();
                assert.ok(menuBounds.width >= 224 && menuBounds.width <= 288, 'File options use the shared menu width and can fit longer labels');
                assert.ok(menuBounds.x >= 0 && menuBounds.x + menuBounds.width <= width);
                assert.ok(await menu.evaluate(element => {
                  const probe = document.createElement('span');
                  probe.style.border = '1px solid var(--app-border)';
                  probe.style.boxShadow = 'var(--shadow-dialog)';
                  element.append(probe);
                  const menuStyle = getComputedStyle(element);
                  const expected = getComputedStyle(probe);
                  const matches = menuStyle.border === expected.border && menuStyle.boxShadow === expected.boxShadow;
                  probe.remove();
                  return matches;
                }), 'The options popup uses the shared file menu border and shadow');
                const itemAppearance = await defaultApp.evaluate(item => {
                  const icon = item.querySelector('svg').getBoundingClientRect();
                  const label = item.querySelector('[data-slot="menu-item-label"]').getBoundingClientRect();
                  return {
                    rowHeight: item.getBoundingClientRect().height,
                    fontSize: getComputedStyle(item).fontSize,
                    iconSize: [icon.width, icon.height],
                    iconGap: label.left - icon.right,
                  };
                });
                assert.deepEqual(itemAppearance, { rowHeight: 28, fontSize: '12px', iconSize: [14, 14], iconGap: 4 });
                if (!usesSystemPicker) {
                  assert.ok(await choice.isDisabled());
                  assert.equal(await choice.evaluate(item => getComputedStyle(item).opacity), '0.4', 'Disabled status uses the shared file menu opacity');
                }
                await page.screenshot({ path: join(artifacts, `${engine.name()}-${locale}-${theme}-${json ? 'remote' : 'local'}-menu.png`) });
                await page.keyboard.press('Escape');
                await menu.waitFor({ state: 'hidden' });
                assert.ok(await dialog.isVisible(), 'Escape closes the menu before the preview');
              }
              if (engine.name() === 'chromium' && locale === 'zh-CN' && theme === 'light' && width === 1280 && !image && !json) {
                const [popup] = await Promise.all([page.waitForEvent('popup'), openButton.click()]);
                await popup.waitForLoadState();
                assert.equal(decodeURIComponent(new URL(popup.url()).pathname), `/@fs${file.path}`);
                await popup.close();
              }
              const actions = image
                ? ['checkerboard', 'rotate', 'actualSize', 'zoomOut', 'zoomIn', 'reset']
                : ['find', 'lineNumbers', 'wrap', 'copy'];
              const toolbar = surface.locator('[data-slot="sftp-preview-toolbar"]');
              assert.equal(await toolbar.count(), 1, 'Text and images share a single preview toolbar');
              const toolbarBounds = await toolbar.boundingBox();
              assert.equal(toolbarBounds.height, 33, 'Toolbar height includes its 1px separator');
              assert.deepEqual(
                await toolbar.locator('> div').first().evaluate(element => {
                  const style = getComputedStyle(element);
                  return [style.paddingLeft, style.paddingRight];
                }),
                ['12px', '12px'],
                'Preview toolbar matches the 12px horizontal padding of the dialog header',
              );
              assert.ok(await toolbar.evaluate(element => element.scrollWidth <= element.clientWidth));
              const contentViewport = surface.locator('[data-slot="scroll-area-viewport"]');
              const viewportBounds = await contentViewport.boundingBox();
              const toolbarBottom = toolbarBounds.y + toolbarBounds.height;
              assert.ok(Math.abs(viewportBounds.y - toolbarBottom) < 1, 'The preview viewport starts immediately below the toolbar');
              for (const action of actions) {
                await page.mouse.move(0, 0);
                const button = dialog.getByRole('button', { name: labels[action], exact: true });
                await waitForBackground(button, action === 'lineNumbers');
                assert.equal(await button.evaluate(element => getComputedStyle(element).borderTopWidth), '0px', `${action} has no persistent border`);
                const bounds = await button.boundingBox();
                assert.equal(bounds.width, 24, `${action} uses the shared icon button width`);
                assert.equal(bounds.height, 24, `${action} uses the shared icon button height`);
                assert.ok(Math.abs(bounds.y + bounds.height / 2 - toolbarBounds.y - toolbarBounds.height / 2) <= 1, `${action} stays in the preview toolbar`);
                assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, `${action} remains visible at ${width}px`);
                assert.equal(await button.locator('svg').count(), 1);
                assert.ok(await button.evaluate(element => {
                  const noVisibleText = [...element.childNodes].every(node => node.nodeType !== Node.TEXT_NODE || !node.textContent.trim());
                  if (!noVisibleText) return false;
                  if (element.getAttribute('aria-label')?.trim()) return true;
                  const label = element.querySelector('.sr-only');
                  const bounds = label?.getBoundingClientRect();
                  return bounds?.width === 1 && bounds.height === 1
                    && getComputedStyle(label).position === 'absolute';
                }), `${action} keeps its label visually hidden`);
                if (await button.isEnabled()) {
                  await button.hover();
                  await waitForBackground(button, true);
                  try {
                    await page.locator('[data-slot="tooltip-content"]').filter({ hasText: labels[action] }).waitFor({ timeout: 3000 });
                  } catch (error) {
                    await page.screenshot({ path: join(artifacts, 'tooltip-failure.png') });
                    throw new Error(`${action}: ${await page.locator('body').ariaSnapshot()}`, { cause: error });
                  }
                }
              }
              if (image) {
                const zoomButtons = toolbar.getByRole('button');
                assert.deepEqual(await zoomButtons.allTextContents(), actions.map(action => labels[action]));
                const [zoomOutBounds, zoomInBounds, resetBounds] = await Promise.all([
                  dialog.getByRole('button', { name: labels.zoomOut, exact: true }).boundingBox(),
                  dialog.getByRole('button', { name: labels.zoomIn, exact: true }).boundingBox(),
                  dialog.getByRole('button', { name: labels.reset, exact: true }).boundingBox(),
                ]);
                assert.ok(zoomOutBounds.x < zoomInBounds.x && zoomInBounds.x < resetBounds.x,
                  'Zoom out and zoom in appear together before reset');
                const picture = dialog.getByRole('img', { name: file.name });
                await picture.evaluate(image => image.decode());
                const baseline = await picture.boundingBox();
                assert.ok(baseline.y >= viewportBounds.y - 1);
                assert.ok(await contentViewport.evaluate(element => element.scrollHeight <= element.clientHeight && element.scrollWidth <= element.clientWidth),
                  'The fitted image and its canvas padding stay inside the viewport');
                const reset = dialog.getByRole('button', { name: labels.reset, exact: true });
                assert.ok(await reset.isDisabled());
                await dialog.getByRole('button', { name: labels.zoomIn, exact: true }).click();
                assert.ok((await picture.boundingBox()).width > baseline.width);
                await reset.click();
                assert.equal((await picture.boundingBox()).width, baseline.width);
              } else {
                assert.equal(await contentViewport.locator('[data-slot="sftp-preview-line-numbers"]').evaluate(element => getComputedStyle(element).paddingTop), '8px',
                  'The first code line has 8px of space inside the preview');
                const lineCount = file.content.split('\n').length;
                assert.ok(await toolbar.getByText(locale === 'zh-CN' ? `${lineCount} 行` : `${lineCount} lines`, { exact: true }).isVisible());
                const wrap = dialog.getByRole('button', { name: labels.wrap, exact: true });
                const highlightedBeforeWrap = await dialog.locator('code').evaluateAll(nodes => nodes.map(node => node.innerHTML));
                const workersBeforeWrap = workerCount;
                if (json) {
                  assert.equal(
                    await dialog.locator('[data-slot="sftp-preview-line-numbers"] code').evaluateAll(nodes => nodes.map(node => node.textContent).join('\n')),
                    file.content,
                    'JSON preserves the original indentation and content',
                  );
                  assert.equal(await dialog.getByRole('table').count(), 0, 'JSON opens as source instead of a table');
                  assert.equal(await dialog.getByRole('tab').count(), 0, 'JSON needs no preview/source tab switch');
                }
                assert.equal(await wrap.getAttribute('aria-pressed'), 'false');
                await wrap.focus();
                await page.keyboard.press('Space');
                assert.equal(await wrap.getAttribute('aria-pressed'), 'true');
                await waitForBackground(wrap, true);
                await wrap.hover();
                await waitForBackground(wrap, true);
                await page.mouse.move(0, 0);
                await waitForBackground(wrap, true);
                assert.ok(await dialog.locator('[data-slot="sftp-preview-line-numbers"] code').first().evaluate(element => getComputedStyle(element).whiteSpace === 'pre-wrap'));
                assert.deepEqual(await dialog.locator('code').evaluateAll(nodes => nodes.map(node => node.innerHTML)), highlightedBeforeWrap, 'Wrapping preserves the highlighted tokens');
                assert.equal(workerCount, workersBeforeWrap, 'Wrapping does not start another highlighting worker');
                const headerBefore = await dialog.locator('[data-slot="dialog-header"]').boundingBox();
                const viewport = dialog.locator('[data-slot="scroll-area-viewport"]');
                const scrollTop = await viewport.evaluate(element => {
                  element.scrollTop = element.scrollHeight;
                  return element.scrollTop;
                });
                if (!json) assert.ok(scrollTop > 0, 'Long text scrolls inside the enlarged preview');
                assert.deepEqual(await dialog.locator('[data-slot="dialog-header"]').boundingBox(), headerBefore);
                await viewport.evaluate(element => { element.scrollTop = 0; });
                if (engine.name() === 'chromium' && locale === 'zh-CN' && theme === 'light' && width === 1280) {
                  await dialog.getByRole('button', { name: labels.copy, exact: true }).click();
                  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), file.content, 'Copying highlighted source returns the original file');
                  if (!json) {
                    const lineNumbersButton = dialog.getByRole('button', { name: labels.lineNumbers, exact: true });
                    assert.equal(await lineNumbersButton.getAttribute('aria-pressed'), 'true');
                    assert.equal(await dialog.locator('[data-slot="sftp-preview-line-number"]').count(), lineCount, 'Line numbers render by default alongside wrapped code');
                    await dialog.getByRole('button', { name: labels.find, exact: true }).click();
                    const findInput = dialog.getByRole('searchbox', { name: labels.find, exact: true });
                    await findInput.fill('variant');
                    assert.ok(await dialog.locator('mark[data-preview-match="active"]').count() > 0, 'Find highlights active match');
                    assert.ok(await dialog.locator('code[data-highlighted="true"] .hljs-keyword').count() > 0, 'Syntax highlighting stays active during find');
                    const findBarBounds = await dialog.locator('[data-slot="sftp-preview-find-bar"]').boundingBox();
                    const firstLineBounds = await dialog.locator('[data-slot="sftp-preview-line-number"]').first().boundingBox();
                    assert.ok(firstLineBounds.y >= findBarBounds.y + findBarBounds.height, 'Floating find bar clears the first code line');
                    await page.screenshot({ path: join(artifacts, 'chromium-zh-CN-light-1280-text-find-lines.png') });
                    await page.keyboard.press('Escape');
                    await lineNumbersButton.click();
                    assert.equal(await dialog.locator('[data-slot="sftp-preview-line-number"]').count(), 0, 'Line numbers can be hidden');
                    await lineNumbersButton.click();
                    assert.equal(await dialog.locator('[data-slot="sftp-preview-line-number"]').count(), lineCount, 'Line numbers can be shown again');
                  }
                }
              }
              await page.mouse.move(0, 0);
              await dialog.locator('[data-slot="dialog-header"]').click();
              await Promise.all((await page.locator('[data-slot="tooltip-content"]').all()).map(tooltip => tooltip.waitFor({ state: 'hidden' })));
              await page.screenshot({ path: join(artifacts, `${engine.name()}-${locale}-${theme}-${width}-${image ? 'image' : json ? 'json' : 'text'}.png`) });
              await page.keyboard.press('Escape');
              await dialog.waitFor({ state: 'hidden' });
            }
          }
        }
        const workersBeforeCache = workerCount;
        const cachedHtml = await page.evaluate(async file => {
          const { highlightSftpCode } = await import('/src/lib/sftp/sftp-code-highlight.ts');
          return highlightSftpCode(file.content, file.name);
        }, files[2]);
        assert.ok(cachedHtml?.includes('hljs-attr'), 'Previously highlighted JSON is cached');
        assert.equal(workerCount, workersBeforeCache, 'Reopening cached source does not create another worker');
        const fallback = await page.evaluate(async source => {
          const { highlightSftpCode } = await import('/src/lib/sftp/sftp-code-highlight.ts');
          const unknown = await highlightSftpCode(source, 'notes.txt');
          const controller = new AbortController();
          const pending = highlightSftpCode(source, 'zh-CN.ts', controller.signal);
          controller.abort();
          return { unknown, cancelled: await pending, large: await highlightSftpCode(source, 'zh-CN.ts') };
        }, largeSource);
        assert.equal(fallback.unknown, null, 'Unknown file types retain plain source');
        assert.equal(fallback.cancelled, null, 'Cancelled workers do not apply stale markup');
        assert.ok(fallback.large?.includes('hljs-string'), 'Large real files highlight in a worker');
        for (const [width, height, theme] of [[380, 320, 'dark'], [1280, 800, 'light']]) {
          await page.setViewportSize({ width, height });
          for (const file of richFiles) {
            const binary = file.name.endsWith('.icns');
            await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__sftp_preview_toolbar`);
            await page.evaluate(async ({ file, locale, theme }) => {
              document.documentElement.dataset.theme = theme;
              const { mountPreview } = await import('/src/components/sftp/__tests__/sftp-preview-toolbar.browser.tsx');
              await mountPreview(file, locale);
            }, { file, locale, theme });
            const dialog = page.getByRole('dialog', { name: file.name, exact: true });
            await dialog.waitFor();
            await dialog.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
            const header = dialog.locator('[data-slot="dialog-header"]');
            const surface = dialog.locator('[data-slot="sftp-preview-surface"]');
            const toolbar = surface.locator('[data-slot="sftp-preview-toolbar"]');
            const viewport = surface.locator('[data-slot="scroll-area-viewport"]:visible');
            const surfaceBounds = await surface.boundingBox();
            const headerBounds = await header.boundingBox();
            assert.ok(Math.abs(surfaceBounds.y - headerBounds.y - headerBounds.height) < 1, 'The preview panel starts immediately below the header');
            assert.ok(await header.getByRole('button', { name: labels.open, exact: true }).isVisible());
            assert.ok(await header.locator('[data-slot="sftp-preview-metadata"]').isVisible());
            assert.ok(await dialog.evaluate(element => document.activeElement === element), 'The preview opens with focus inside the dialog');
            const viewportBounds = await viewport.boundingBox();
            assert.equal(viewportBounds.width, surfaceBounds.width, 'The scroll layer follows the full width of the preview panel');
            const toolbarBounds = await toolbar.count() ? await toolbar.boundingBox() : null;
            const contentTop = toolbarBounds
              ? toolbarBounds.y + toolbarBounds.height
              : surfaceBounds.y + await surface.evaluate(element => Number.parseFloat(getComputedStyle(element).borderTopWidth));
            assert.ok(Math.abs(viewportBounds.y - contentTop) < 1, 'The preview viewport starts immediately below its top divider');
            if (file.name.endsWith('.woff2')) {
              await surface.getByText(locale === 'zh-CN' ? '字体样张' : 'Font specimen', { exact: true }).waitFor();
              assert.equal(await toolbar.count(), 0, 'A font preview needs no toolbar');
            }
            if (file.name.endsWith('.md') || file.name.endsWith('.woff2')) {
              const previewPage = await surface.locator('[data-slot="sftp-preview-page"]').boundingBox();
              assert.ok(Math.abs((previewPage.x - surfaceBounds.x) - (surfaceBounds.x + surfaceBounds.width - previewPage.x - previewPage.width)) < 1, 'Document and font pages are centered');
              assert.ok(previewPage.width < surfaceBounds.width);
              assert.ok(await viewport.evaluate(element => element.scrollWidth <= element.clientWidth));
              assert.ok(Math.abs(previewPage.y - viewportBounds.y - 8) < 1, 'Document and font cards retain an 8px inset inside the viewport');
            }
            if (file.name.endsWith('.tsv')) {
              const tableHeader = surface.getByRole('row').first();
              const before = await tableHeader.boundingBox();
              assert.ok(Math.abs(before.y - viewportBounds.y) < 1, 'The data table header starts at the top of the viewport');
              assert.ok(await viewport.evaluate(element => {
                element.scrollTop = 500;
                return element.scrollTop > 0;
              }), 'Tabular data scrolls inside the preview panel');
              assert.ok(Math.abs((await tableHeader.boundingBox()).y - before.y) < 1, 'Table headers stay visible while scrolling');
              await viewport.evaluate(element => { element.scrollTop = 0; });
            }
            if (file.name.endsWith('.zip')) {
              const tableHeader = await surface.getByRole('row').first().boundingBox();
              assert.ok(Math.abs(tableHeader.y - viewportBounds.y) < 1, 'The archive header starts at the top of the viewport');
              assert.ok(await surface.getByRole('cell', { name: 'README.md', exact: true }).isVisible());
            }
            if (binary) {
              const heading = await surface.getByRole('heading', { level: 2 }).boundingBox();
              assert.ok(Math.abs(heading.y - viewportBounds.y - 8) < 1, 'The binary heading starts 8px inside the scroll area');
              const table = surface.getByRole('table', { name: locale === 'zh-CN' ? '二进制检查视图' : 'Binary inspection view' });
              assert.deepEqual(await table.getByRole('columnheader').allTextContents(), locale === 'zh-CN'
                ? ['偏移量', '十六进制字节', 'ASCII'] : ['Offset', 'Hex bytes', 'ASCII']);
              const [offset, hex, ascii] = await table.getByRole('row').nth(1).getByRole('cell').allTextContents();
              assert.equal(offset, '00000000');
              assert.equal(hex.replaceAll(' ', ''), Buffer.from(file.content, 'base64').subarray(0, 16).toString('hex'));
              assert.ok(ascii.startsWith('icns'));
              const tableHeader = table.getByRole('row').first();
              await viewport.evaluate(element => { element.scrollTop = 500; });
              assert.ok(Math.abs((await tableHeader.boundingBox()).y - viewportBounds.y) < 1, 'Hex column headings stay visible while scrolling');
              await viewport.evaluate(element => { element.scrollTop = 0; });
              if (width === 380) {
                assert.ok(await viewport.evaluate(element => {
                  element.scrollLeft = element.scrollWidth;
                  return element.scrollLeft > 0;
                }), 'All hex columns remain reachable on narrow screens');
                await viewport.evaluate(element => { element.scrollLeft = 0; });
              }
              assert.equal(await toolbar.count(), 0, 'The binary inspection notice stays with its content');
            }
            await page.screenshot({ path: join(artifacts, `${engine.name()}-${locale}-${theme}-${width}-${file.name}.png`) });
            if (file.name.endsWith('.md') || file.name.endsWith('.tsv')) {
              const sourceLabel = locale === 'zh-CN' ? '源码' : 'Source';
              const sourceTab = toolbar.getByRole('tab', { name: sourceLabel, exact: true });
              await sourceTab.press('Enter');
              await toolbar.getByRole('tab', { name: sourceLabel, exact: true, selected: true }).waitFor();
              assert.equal(await toolbar.count(), 1, 'Switching to source keeps a single preview toolbar');
              await surface.locator('[role="tabpanel"][inert]').waitFor({ state: 'hidden' });
              const sourceViewport = surface.getByRole('tabpanel', { name: sourceLabel, exact: true }).locator('[data-slot="scroll-area-viewport"]');
              const source = sourceViewport.locator('[data-slot="sftp-preview-line-numbers"]');
              assert.ok(Math.abs((await sourceViewport.boundingBox()).y - contentTop) < 1, 'The source viewport starts immediately below the toolbar');
              assert.equal(await source.evaluate(element => getComputedStyle(element).paddingTop), '8px',
                'The source tab keeps 8px of space inside the preview');
              const wrap = toolbar.getByRole('button', { name: labels.wrap, exact: true });
              await wrap.focus();
              await page.keyboard.press('Space');
              assert.equal(await wrap.getAttribute('aria-pressed'), 'true');
              assert.equal(await source.locator('code').evaluateAll(nodes => nodes.map(node => node.textContent).join('\n')), file.content);
              assert.deepEqual(await surface.boundingBox(), surfaceBounds, 'Source and rendered content share the same panel bounds');
              assert.deepEqual(await header.boundingBox(), headerBounds);
              await dialog.focus();
              await page.mouse.move(0, 0);
              await page.screenshot({ path: join(artifacts, `${engine.name()}-${locale}-${theme}-${width}-${file.name}-source.png`) });
            }
            await page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'hidden' });
          }
        }
        await page.setViewportSize({ width: 380, height: 600 });
        for (const file of [
          { path: join(root, 'LICENSE'), name: 'LICENSE', content: licenseSource, size: Buffer.byteLength(licenseSource), truncated: false },
          { path: join(root, 'src/locales/zh-CN.ts'), name: 'zh-CN.ts', content: largeSource.slice(0, largeSource.indexOf('\n', 1000)), size: Buffer.byteLength(largeSource), truncated: true },
        ]) {
          await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__sftp_preview_toolbar`);
          await page.evaluate(async ({ file, locale }) => {
            const { mountPreview } = await import('/src/components/sftp/__tests__/sftp-preview-toolbar.browser.tsx');
            await mountPreview({ ...file, isText: true, contentEncoding: 'utf8' }, locale);
          }, { file, locale });
          const dialog = page.getByRole('dialog');
          await dialog.waitFor();
          await dialog.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
          const metadata = dialog.locator('[data-slot="sftp-preview-metadata"]');
          assert.equal(await dialog.locator('[data-slot="sftp-preview-line-numbers"] code').evaluateAll(nodes => nodes.map(node => node.textContent).join('\n')), file.content);
          if (file.truncated) {
            const partial = metadata.locator('[data-slot="badge"][data-preview-partial="true"]');
            const badgeBounds = await partial.boundingBox();
            const metadataBounds = await metadata.boundingBox();
            assert.ok(badgeBounds.x >= metadataBounds.x && badgeBounds.x + badgeBounds.width <= metadataBounds.x + metadataBounds.width + 1, `Partial-preview status stays visible in ${engine.name()} ${locale}, badge width ${badgeBounds.width}px and metadata width ${metadataBounds.width}px`);
            assert.equal(await metadata.locator('[data-slot="badge"]:not([data-preview-partial="true"])').getAttribute('title'), null, 'File type badges do not render native title tooltips');
            await dialog.locator('code[data-highlighted="true"]').first().waitFor();
          } else {
            assert.equal(await metadata.getByText(locale === 'zh-CN' ? '文本' : 'Text', { exact: true }).count(), 1, 'Extensionless readable files have a readable type label');
          }
          await page.screenshot({ path: join(artifacts, `${engine.name()}-${locale}-${file.truncated ? 'partial' : 'extensionless'}-380.png`) });
        }
        if (desktopApplication && locale === 'zh-CN') {
          const file = {
            path: join(root, 'LICENSE'), name: 'LICENSE', content: licenseSource,
            size: Buffer.byteLength(licenseSource), truncated: false, isText: true, contentEncoding: 'utf8',
          };
          for (const blocked of [false, true]) {
            await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__sftp_preview_toolbar${blocked ? '?block-icons' : ''}`);
            await page.evaluate(async ({ application, file, locale, blocked }) => {
              document.documentElement.dataset.theme = blocked ? 'dark' : 'light';
              const { mountPreview } = await import('/src/components/sftp/__tests__/sftp-preview-toolbar.browser.tsx');
              await mountPreview(file, locale, blocked, [application]);
            }, { application: desktopApplication, file, locale, blocked });
            const dialog = page.getByRole('dialog');
            const openButton = dialog.getByRole('button', { name: labels.open, exact: true });
            const optionsButton = dialog.getByRole('button', { name: labels.options, exact: true });
            if (!blocked) {
              const buttonIcon = openButton.locator('img[data-icon="inline-start"]');
              await buttonIcon.evaluate(image => image.decode());
              assert.deepEqual(await buttonIcon.evaluate(image => [image.clientWidth, image.clientHeight]), [14, 14]);
              const buttonIconGap = await buttonIcon.evaluate(icon => {
                const button = icon.closest('button');
                const label = Array.from(button.childNodes).find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
                const text = document.createRange();
                text.selectNode(label);
                return text.getBoundingClientRect().left - icon.getBoundingClientRect().right;
              });
              assert.ok(Math.abs(buttonIconGap - 4) < 1, 'The default application icon is 4px left of the Open label');
              const header = dialog.locator('[data-slot="dialog-header"]');
              await page.mouse.move(0, 0);
              await header.screenshot({ path: join(artifacts, `${engine.name()}-open-idle.png`), animations: 'disabled' });
              await openButton.hover();
              await Promise.all([waitForBackground(openButton, true, '::before'), waitForBackground(optionsButton, true, '::before')]);
              await header.screenshot({ path: join(artifacts, `${engine.name()}-open-hover.png`), animations: 'disabled' });
              await optionsButton.hover();
              await Promise.all([waitForBackground(optionsButton, true, '::before'), waitForBackground(openButton, true, '::before')]);
              await header.screenshot({ path: join(artifacts, `${engine.name()}-open-options-hover.png`), animations: 'disabled' });
            }
            await optionsButton.click();
            const menu = page.getByRole('menu');
            const appItem = menu.getByRole('menuitem', { name: desktopApplication.name, exact: true });
            const icon = appItem.locator(blocked ? 'svg' : 'img');
            await icon.waitFor();
            if (blocked) {
              await openButton.locator('img, svg').waitFor({ state: 'hidden' });
              assert.equal(await openButton.textContent(), labels.open, 'Open keeps the label when the icon fails to load');
            } else {
              await icon.evaluate(image => image.decode());
            }
            await menu.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
            const iconBounds = await icon.boundingBox();
            const labelBounds = await appItem.getByText(desktopApplication.name, { exact: true }).boundingBox();
            assert.equal(iconBounds.width, 14);
            assert.equal(iconBounds.height, 14);
            assert.ok(Math.abs(labelBounds.x - iconBounds.x - iconBounds.width - 4) < 1, 'The app icon is 4px left of the app name');
            await page.screenshot({ path: join(artifacts, `${engine.name()}-application-icon-${blocked ? 'fallback' : 'native'}.png`) });
          }
          for (const height of [800, 320]) {
            await page.setViewportSize({ width: 760, height });
            await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__sftp_preview_toolbar`);
            await page.evaluate(async ({ applications, file, locale }) => {
              const { mountPreview } = await import('/src/components/sftp/__tests__/sftp-preview-toolbar.browser.tsx');
              await mountPreview(file, locale, true, applications);
            }, { applications: installedApplications, file, locale });
            const options = page.getByRole('button', { name: labels.options, exact: true });
            await options.focus();
            await page.keyboard.press('Enter');
            const menu = page.getByRole('menu');
            const list = menu.locator('[data-slot="sftp-preview-open-applications"]');
            const lastApplication = list.getByRole('menuitem').last();
            await list.getByRole('menuitem', { name: installedApplications.at(-1).name, exact: true }).waitFor({ state: 'attached' });
            await menu.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));

            const menuBounds = await menu.boundingBox();
            const listBounds = await list.boundingBox();
            const borderRight = await menu.evaluate(element => Number.parseFloat(getComputedStyle(element).borderRightWidth));
            assert.ok(Math.abs((menuBounds.x + menuBounds.width - borderRight) - (listBounds.x + listBounds.width)) < 1,
              'The application list scrollbar reaches the popup’s inside edge');
            assert.ok(menuBounds.y >= 0 && menuBounds.y + menuBounds.height <= height + 1, 'The full menu fits the viewport');
            assert.ok(listBounds.height <= 280 && (height === 800 ? listBounds.height === 280 : listBounds.height < 280));
            assert.ok(await list.evaluate(element => element.scrollHeight > element.clientHeight), 'Only the application list needs to scroll');

            const reveal = menu.getByRole('menuitem', { name: labels.revealRemote, exact: true });
            const saveAs = menu.getByRole('menuitem', { name: labels.saveAs, exact: true });
            const footer = () => Promise.all([reveal.boundingBox(), saveAs.boundingBox()]);
            const initialFooter = await footer();
            assert.ok(initialFooter.every(bounds => bounds.y >= listBounds.y + listBounds.height
              && bounds.y + bounds.height <= menuBounds.y + menuBounds.height + 1), 'Both footer actions are fully visible');

            await list.hover();
            await page.mouse.wheel(0, 240);
            await page.waitForFunction(() => document.querySelector('[data-slot="sftp-preview-open-applications"]').scrollTop > 0);
            assert.deepEqual(await footer(), initialFooter, 'Wheel scrolling keeps the footer fixed');

            await list.evaluate(element => { element.scrollTop = 0; });
            await page.keyboard.press('End');
            await page.keyboard.press('ArrowUp');
            await page.keyboard.press('ArrowUp');
            await page.waitForFunction(() => document.querySelector('[data-slot="sftp-preview-open-applications"]').scrollTop > 0);
            assert.ok(await lastApplication.evaluate(item => item === document.activeElement), 'Keyboard navigation reveals the last application');
            assert.deepEqual(await footer(), initialFooter, 'Keyboard scrolling keeps the footer fixed');
            assert.equal(await menu.evaluate(element => element.scrollTop), 0);
            await page.screenshot({ path: join(artifacts, `${engine.name()}-application-list-${height}.png`) });
          }
        }
        assert.deepEqual(errors, []);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }
  console.log(`SFTP preview size and toolbar passed in Chromium/WebKit, both languages and themes, at 380px/1280px/1600px. Screenshots: ${artifacts}`);
} finally {
  await server.close();
}
