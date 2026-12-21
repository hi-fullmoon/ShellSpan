import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { initI18n, t } from '@/locales';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  FOCUS_CHANGES_TAB_ID,
  FOCUS_FILE_EXPLORER_DEFAULT_WIDTH,
  FOCUS_FILE_EXPLORER_MAX_WIDTH,
  FOCUS_FILE_EXPLORER_MIN_WIDTH,
  useFocusStore,
} from '@/stores/focusStore';
import { FocusFilePreviewPanel } from '../focus-file-preview-panel';

const invokePreviewLocalFileMock = vi.fn();
const invokeListLocalDirectoryMock = vi.fn();

vi.mock('@/lib/ipc/tauri', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/ipc/tauri')>();
  return {
    ...original,
    invokePreviewLocalFile: (...args: unknown[]) => invokePreviewLocalFileMock(...args),
    invokeListLocalDirectory: (...args: unknown[]) => invokeListLocalDirectoryMock(...args),
    isTauriRuntime: () => false,
  };
});

beforeAll(async () => {
  await initI18n('zh-CN');
});

afterEach(() => {
  invokePreviewLocalFileMock.mockReset();
  invokeListLocalDirectoryMock.mockReset();
  useFocusStore.setState({
    enabled: false,
    hasOpened: false,
    activeLane: 'project',
    terminalOpen: false,
    rightPaneMaximized: false,
    fileExplorerOpen: false,
    fileExplorerWidth: FOCUS_FILE_EXPLORER_DEFAULT_WIDTH,
    rightPaneTab: 'changes',
    companionTabs: [{ id: FOCUS_CHANGES_TAB_ID, kind: 'changes' }],
    activeCompanionTabId: FOCUS_CHANGES_TAB_ID,
    rightPaneTabOrder: [FOCUS_CHANGES_TAB_ID],
    changesTarget: null,
  });
});

describe('FocusFilePreviewPanel', () => {
  it('renders a single unified breadcrumb toolbar without duplicating SftpPreviewToolbar and supports reload and Changes jump', async () => {
    invokePreviewLocalFileMock.mockResolvedValueOnce({
      path: '/Users/dev/ShellSpan/src/locales/zh-CN.ts',
      name: 'zh-CN.ts',
      size: 42,
      content: 'export const ok = true;',
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
    });

    const summary = {
      files: [
        {
          path: 'src/locales/zh-CN.ts',
          added: 4,
          removed: 1,
          kind: 'modified' as const,
          tool: {} as never,
          tools: [],
          baseText: null,
        },
      ],
      totalAdded: 4,
      totalRemoved: 1,
    };

    render(
      <TooltipProvider>
        <FocusFilePreviewPanel
          path="/Users/dev/ShellSpan/src/locales/zh-CN.ts"
          title="zh-CN.ts"
          workspaceRoot="/Users/dev/ShellSpan"
          changesSummary={summary}
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/export const ok/)).toBeVisible();
    });

    // Only one unified toolbar should render (no stacked SftpPreviewToolbar underneath).
    expect(document.querySelectorAll('[data-slot="focus-file-preview-toolbar"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-slot="sftp-preview-toolbar"]')).toHaveLength(0);

    // Workspace-relative breadcrumb segments render cleanly with full path accessible.
    const breadcrumb = document.querySelector('[data-slot="focus-file-preview-path"]');
    expect(breadcrumb).toHaveAttribute('aria-label', '/Users/dev/ShellSpan/src/locales/zh-CN.ts');
    expect(screen.getByText('ShellSpan')).toBeVisible();
    expect(screen.getByText('locales')).toBeVisible();
    expect(screen.getByText('zh-CN.ts')).toBeVisible();
    expect(screen.getByText('TS')).toBeVisible();
    expect(invokePreviewLocalFileMock).toHaveBeenCalledWith('/Users/dev/ShellSpan/src/locales/zh-CN.ts');

    // View Changes icon jumps to the Changes tab targeting this modified file.
    fireEvent.click(screen.getByRole('button', { name: t('focus.filePreview.viewChanges') }));
    expect(useFocusStore.getState().rightPaneTab).toBe('changes');
    expect(useFocusStore.getState().changesTarget?.filePath).toBe('src/locales/zh-CN.ts');

    // Reload refreshes content.
    invokePreviewLocalFileMock.mockResolvedValueOnce({
      path: '/Users/dev/ShellSpan/src/locales/zh-CN.ts',
      name: 'zh-CN.ts',
      size: 46,
      content: 'export const ok = 100;',
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
    });

    fireEvent.click(screen.getByRole('button', { name: t('focus.filePreview.reload') }));
    await waitFor(() => {
      expect(screen.getByText(/100/)).toBeVisible();
    });
    expect(invokePreviewLocalFileMock).toHaveBeenCalledTimes(2);
  });

  it('shows error state with retry action when loading fails', async () => {
    invokePreviewLocalFileMock.mockRejectedValueOnce(new Error('Permission denied'));

    render(
      <TooltipProvider>
        <FocusFilePreviewPanel path="/repo/secret.txt" title="secret.txt" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(t('focus.filePreview.errorTitle'))).toBeVisible();
    });
    expect(screen.getByText('Permission denied')).toBeVisible();

    invokePreviewLocalFileMock.mockResolvedValueOnce({
      path: '/repo/secret.txt',
      name: 'secret.txt',
      size: 5,
      content: 'fixed',
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
    });

    fireEvent.click(screen.getByRole('button', { name: t('focus.filePreview.retry') }));
    await waitFor(() => {
      expect(screen.getByText('fixed')).toBeVisible();
    });
  });

  it('renders a compact grouped toolbar and system-styled more-actions menu with inset separators and view toggles', async () => {
    invokePreviewLocalFileMock.mockResolvedValueOnce({
      path: '/Users/dev/ShellSpan/src/smoke.js',
      name: 'smoke.js',
      size: 4200,
      content: 'const ok = true;\nexport default ok;',
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
    });

    render(
      <TooltipProvider>
        <FocusFilePreviewPanel
          path="/Users/dev/ShellSpan/src/smoke.js"
          title="smoke.js"
          workspaceRoot="/Users/dev/ShellSpan"
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/const ok/)).toBeVisible();
    });

    const toolbar = document.querySelector<HTMLElement>('[data-slot="focus-file-preview-toolbar"]')!;
    const toolbarButtons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button'));
    expect(toolbarButtons).toHaveLength(4);
    expect(toolbarButtons[toolbarButtons.length - 2]).toHaveAttribute('data-slot', 'focus-file-preview-more');
    expect(toolbarButtons[toolbarButtons.length - 1]).toHaveAttribute('data-slot', 'focus-file-preview-explorer-toggle');
    expect(toolbar.querySelector('[data-slot="focus-file-preview-actions-divider"]')).not.toBeNull();
    for (const button of toolbarButtons) {
      expect(button).toHaveClass('size-6', 'text-muted-foreground');
    }

    fireEvent.click(toolbarButtons[toolbarButtons.length - 2]);
    const menuContent = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]');
      expect(el).not.toBeNull();
      return el!;
    });

    expect(menuContent).toHaveClass('w-max', 'min-w-44');
    expect(menuContent.querySelector('[data-slot="dropdown-menu-label"]')).toBeNull();

    const menuItems = Array.from(menuContent.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"]'));
    expect(menuItems.length).toBeGreaterThanOrEqual(4);
    for (const item of menuItems) {
      expect(item).toHaveClass('text-xs', 'whitespace-nowrap');
    }

    const wrapItem = screen.getByRole('menuitemcheckbox', { name: t('focus.filePreview.wrapLines') });
    const lineNumbersItem = screen.getByRole('menuitemcheckbox', { name: t('focus.filePreview.lineNumbers') });
    expect(wrapItem).toHaveClass('pl-2', 'pr-8');
    expect(wrapItem).toHaveAttribute('aria-checked', 'false');
    expect(lineNumbersItem).toHaveAttribute('aria-checked', 'true');

    // Toggling word wrap updates state without dismissing the menu.
    fireEvent.click(wrapItem);
    await waitFor(() => {
      expect(wrapItem).toHaveAttribute('aria-checked', 'true');
    });

    const separators = Array.from(menuContent.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-separator"]'));
    expect(separators.length).toBeGreaterThanOrEqual(2);
    for (const separator of separators) {
      expect(separator).toHaveAttribute('data-inset', 'true');
    }

    const metadata = menuContent.querySelector<HTMLElement>('[data-slot="focus-file-preview-metadata"]');
    expect(metadata).toHaveClass('whitespace-nowrap', 'px-2');
  });

  it('omits leading ellipsis in deep breadcrumbs and toggles the workspace file explorer tree', async () => {
    invokePreviewLocalFileMock.mockResolvedValueOnce({
      path: '/Users/dev/Desktop/untitled folder/todo-api/test/smoke.js',
      name: 'smoke.js',
      size: 1200,
      content: "'use strict';\nconsole.log('ok');",
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
    });
    invokeListLocalDirectoryMock.mockImplementation(async (dirPath: string) => {
      if (dirPath === '/Users/dev/Desktop/untitled folder') {
        return {
          path: dirPath,
          entries: [
            { path: `${dirPath}/README.md`, name: 'README.md', kind: 'file' },
            { path: `${dirPath}/todo-api`, name: 'todo-api', kind: 'directory' },
          ],
        };
      }
      if (dirPath === '/Users/dev/Desktop/untitled folder/todo-api') {
        return {
          path: dirPath,
          entries: [
            { path: `${dirPath}/test`, name: 'test', kind: 'directory' },
            { path: `${dirPath}/package.json`, name: 'package.json', kind: 'file' },
          ],
        };
      }
      if (dirPath === '/Users/dev/Desktop/untitled folder/todo-api/test') {
        return {
          path: dirPath,
          entries: [
            { path: `${dirPath}/smoke.js`, name: 'smoke.js', kind: 'file' },
          ],
        };
      }
      return { path: dirPath, entries: [] };
    });

    render(
      <TooltipProvider>
        <FocusFilePreviewPanel
          path="/Users/dev/Desktop/untitled folder/todo-api/test/smoke.js"
          title="smoke.js"
          workspaceRoot="/Users/dev/Desktop/untitled folder"
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/use strict/)).toBeVisible();
    });

    // No leading ellipsis in breadcrumb.
    const breadcrumb = document.querySelector('[data-slot="focus-file-preview-path"]')!;
    expect(breadcrumb.textContent).not.toContain('…');

    // Toggle file explorer open.
    fireEvent.click(screen.getByRole('button', { name: t('focus.fileExplorer.show') }));

    const explorer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="focus-file-explorer"]');
      expect(el).not.toBeNull();
      return el!;
    });

    // Ancestor folders auto-expand and the active file is highlighted.
    await waitFor(() => {
      const activeFile = explorer.querySelector<HTMLElement>('[data-slot="focus-explorer-file"][data-active="true"]');
      expect(activeFile).not.toBeNull();
      expect(activeFile?.textContent).toContain('smoke.js');
    });

    // Single-clicking files in explorer reuses a single VS Code-style preview tab instead of piling up tabs.
    fireEvent.click(explorer.querySelector<HTMLButtonElement>('[data-path="/Users/dev/Desktop/untitled folder/README.md"]')!);
    expect(useFocusStore.getState().rightPaneTab).toBe('file');
    expect(useFocusStore.getState().fileExplorerOpen).toBe(true);
    let fileTabs = useFocusStore.getState().companionTabs.filter((tab) => tab.kind === 'file');
    expect(fileTabs).toHaveLength(1);
    expect(fileTabs[0].title).toBe('README.md');
    expect(fileTabs[0].preview).toBe(true);

    // Single-clicking another file replaces the preview tab in-place.
    fireEvent.click(explorer.querySelector<HTMLButtonElement>('[data-path="/Users/dev/Desktop/untitled folder/todo-api/package.json"]')!);
    fileTabs = useFocusStore.getState().companionTabs.filter((tab) => tab.kind === 'file');
    expect(fileTabs).toHaveLength(1);
    expect(fileTabs[0].title).toBe('package.json');
    expect(fileTabs[0].preview).toBe(true);

    // Double-clicking promotes the tab to permanent, so subsequent single-clicks open a fresh preview tab.
    fireEvent.doubleClick(explorer.querySelector<HTMLButtonElement>('[data-path="/Users/dev/Desktop/untitled folder/todo-api/package.json"]')!);
    fileTabs = useFocusStore.getState().companionTabs.filter((tab) => tab.kind === 'file');
    expect(fileTabs).toHaveLength(1);
    expect(fileTabs[0].preview).toBe(false);

    fireEvent.click(explorer.querySelector<HTMLButtonElement>('[data-path="/Users/dev/Desktop/untitled folder/README.md"]')!);
    fileTabs = useFocusStore.getState().companionTabs.filter((tab) => tab.kind === 'file');
    expect(fileTabs).toHaveLength(2);
    expect(fileTabs.map((tab) => [tab.title, Boolean(tab.preview)])).toEqual([
      ['package.json', false],
      ['README.md', true],
    ]);

    // Resizable divider clamps width within [MIN, MAX] and resets on double-click.
    const divider = screen.getByRole('separator', { name: t('focus.fileExplorer.resize') });
    fireEvent.keyDown(divider, { key: 'Home' });
    expect(useFocusStore.getState().fileExplorerWidth).toBe(FOCUS_FILE_EXPLORER_MAX_WIDTH);
    fireEvent.keyDown(divider, { key: 'End' });
    expect(useFocusStore.getState().fileExplorerWidth).toBe(FOCUS_FILE_EXPLORER_MIN_WIDTH);
    fireEvent.doubleClick(divider);
    expect(useFocusStore.getState().fileExplorerWidth).toBe(FOCUS_FILE_EXPLORER_DEFAULT_WIDTH);
  });

  it('preserves expanded folders without reloading the explorer when switching active files, and refreshes expanded folders in place', async () => {
    useFocusStore.setState({ fileExplorerOpen: true });

    invokePreviewLocalFileMock.mockImplementation(async (filePath: string) => ({
      path: filePath,
      name: filePath.split('/').pop() ?? filePath,
      size: 16,
      content: `// ${filePath}`,
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
    }));
    invokeListLocalDirectoryMock.mockImplementation(async (dirPath: string) => {
      if (dirPath === '/repo') {
        return {
          path: dirPath,
          entries: [
            { path: '/repo/src', name: 'src', kind: 'directory' },
            { path: '/repo/README.md', name: 'README.md', kind: 'file' },
          ],
        };
      }
      if (dirPath === '/repo/src') {
        return {
          path: dirPath,
          entries: [
            { path: '/repo/src/app.js', name: 'app.js', kind: 'file' },
            { path: '/repo/src/store.js', name: 'store.js', kind: 'file' },
          ],
        };
      }
      return { path: dirPath, entries: [] };
    });

    const { rerender } = render(
      <TooltipProvider>
        <FocusFilePreviewPanel
          path="/repo/src/store.js"
          title="store.js"
          workspaceRoot="/repo"
        />
      </TooltipProvider>,
    );

    const explorer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="focus-file-explorer"]');
      expect(el).not.toBeNull();
      return el!;
    });

    await waitFor(() => {
      expect(explorer.querySelector('[data-path="/repo/src/app.js"]')).not.toBeNull();
      expect(explorer.querySelector('[data-path="/repo/src/store.js"]')).toHaveAttribute('data-active', 'true');
    });

    const callsBeforeSwitch = invokeListLocalDirectoryMock.mock.calls.length;

    // Switching active file to README.md keeps src expanded and does not re-fetch cached directories.
    rerender(
      <TooltipProvider>
        <FocusFilePreviewPanel
          path="/repo/README.md"
          title="README.md"
          workspaceRoot="/repo"
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(explorer.querySelector('[data-path="/repo/README.md"]')).toHaveAttribute('data-active', 'true');
    });
    expect(explorer.querySelector('[data-path="/repo/src/app.js"]')).not.toBeNull();
    expect(explorer.querySelector('[data-path="/repo/src/store.js"]')).not.toBeNull();
    expect(invokeListLocalDirectoryMock).toHaveBeenCalledTimes(callsBeforeSwitch);

    // Refresh reloads both root and manually expanded directories in place.
    fireEvent.click(screen.getByRole('button', { name: t('focus.fileExplorer.refresh') }));
    await waitFor(() => {
      const refreshedPaths = invokeListLocalDirectoryMock.mock.calls.slice(callsBeforeSwitch).map((call) => call[0]);
      expect(refreshedPaths).toContain('/repo');
      expect(refreshedPaths).toContain('/repo/src');
    });
    expect(explorer.querySelector('[data-path="/repo/src/app.js"]')).not.toBeNull();
  });

  it('keeps text toolbar buttons and previous content stable during fast file switches without flashing a spinner', async () => {
    let resolveSecondFile!: (value: unknown) => void;
    invokePreviewLocalFileMock
      .mockResolvedValueOnce({
        path: '/repo/package.json',
        name: 'package.json',
        size: 20,
        content: '{"name":"first"}',
        isText: true,
        contentEncoding: 'utf8',
        truncated: false,
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveSecondFile = resolve;
      }));

    const { rerender } = render(
      <TooltipProvider>
        <FocusFilePreviewPanel
          path="/repo/package.json"
          title="package.json"
          workspaceRoot="/repo"
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/first/)).toBeVisible();
    });
    expect(screen.getByRole('button', { name: t('sftp.preview.findInFile') })).toBeVisible();

    rerender(
      <TooltipProvider>
        <FocusFilePreviewPanel
          path="/repo/server.js"
          title="server.js"
          workspaceRoot="/repo"
        />
      </TooltipProvider>,
    );

    // While the next file is still resolving (<150ms), toolbar controls remain mounted without flashing disabled/empty.
    expect(screen.getByRole('button', { name: t('sftp.preview.findInFile') })).toBeVisible();
    expect(screen.getByRole('button', { name: t('focus.filePreview.reload') })).not.toBeDisabled();

    resolveSecondFile({
      path: '/repo/server.js',
      name: 'server.js',
      size: 24,
      content: 'console.log("second");',
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
    });

    await waitFor(() => {
      expect(screen.getByText(/second/)).toBeVisible();
    });
  });

  it('virtualizes large text files and keeps line-number toggling and find working smoothly', async () => {
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset?.slot === 'scroll-area-viewport' ? 480 : 24;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset?.slot === 'scroll-area-viewport' ? 800 : 400;
      },
    });

    try {
      const lines = Array.from({ length: 600 }, (_, idx) => (
        idx === 520 ? `const needleLine = "手术麻醉系统_${idx + 1}";` : `const row_${idx + 1} = ${idx + 1};`
      ));
      invokePreviewLocalFileMock.mockResolvedValueOnce({
        path: '/repo/large.html',
        name: 'large.html',
        size: 18_000,
        content: lines.join('\n'),
        isText: true,
        contentEncoding: 'utf8',
        truncated: false,
      });

      render(
        <TooltipProvider>
          <FocusFilePreviewPanel
            path="/repo/large.html"
            title="large.html"
            workspaceRoot="/repo"
          />
        </TooltipProvider>,
      );

      const lineNumbersContainer = await waitFor(() => {
        const el = document.querySelector<HTMLElement>('[data-slot="sftp-preview-line-numbers"]');
        expect(el).not.toBeNull();
        return el!;
      });

      expect(lineNumbersContainer).toHaveAttribute('data-virtualized', 'true');
      await waitFor(() => {
        const renderedRows = document.querySelectorAll('[data-slot="sftp-preview-line-number"]');
        expect(renderedRows.length).toBeGreaterThan(0);
        expect(renderedRows.length).toBeLessThan(120);
      });

      // Open in-file find and search for a token on line 521.
      const viewport = document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
      Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 600 * 24 + 40 });
      Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 480 });
      viewport.scrollTo = ((options?: ScrollToOptions | number, y?: number) => {
        const nextTop = typeof options === 'number' ? (y ?? 0) : (options?.top ?? 0);
        viewport.scrollTop = nextTop;
        fireEvent.scroll(viewport);
      }) as typeof viewport.scrollTo;

      fireEvent.click(screen.getByRole('button', { name: t('sftp.preview.findInFile') }));
      const findInput = screen.getByPlaceholderText(t('sftp.preview.findPlaceholder'));
      fireEvent.change(findInput, { target: { value: 'needleLine' } });
      expect(screen.getByText('1/1')).toBeVisible();
      await waitFor(() => {
        expect(viewport.scrollTop).toBeGreaterThan(10_000);
        const activeMark = document.querySelector<HTMLElement>('[data-preview-match="active"]');
        expect(activeMark?.textContent).toBe('needleLine');
      });
    } finally {
      if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight);
      if (origOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetWidth);
    }
  });
});
