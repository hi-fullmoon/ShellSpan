import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { initI18n, t } from '@/locales';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  buildLocalDocumentKey,
  useCodeEditorDocumentStore,
} from '@/stores/codeEditorDocumentStore';
import {
  AGENT_WORKSPACE_CHANGES_TAB_ID,
  AGENT_WORKSPACE_FILE_EXPLORER_DEFAULT_WIDTH,
  AGENT_WORKSPACE_FILE_EXPLORER_MAX_WIDTH,
  AGENT_WORKSPACE_FILE_EXPLORER_MIN_WIDTH,
  useAgentWorkspaceStore,
} from '@/stores/agentWorkspaceStore';
import type { ReadEditableFileResponse } from '@/types';
import { AgentWorkspaceFilePreviewPanel } from '../agent-workspace-file-preview-panel';

const invokeReadLocalFileForEditMock = vi.fn();
const invokeWriteLocalFileMock = vi.fn();
const invokeStatLocalFileMock = vi.fn();
const invokeListLocalDirectoryMock = vi.fn();
const isTauriRuntimeMock = vi.fn(() => false);

vi.mock('@/lib/ipc/tauri', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/ipc/tauri')>();
  return {
    ...original,
    invokeReadLocalFileForEdit: (...args: unknown[]) => invokeReadLocalFileForEditMock(...args),
    invokeWriteLocalFile: (...args: unknown[]) => invokeWriteLocalFileMock(...args),
    invokeStatLocalFile: (...args: unknown[]) => invokeStatLocalFileMock(...args),
    invokeListLocalDirectory: (...args: unknown[]) => invokeListLocalDirectoryMock(...args),
    isTauriRuntime: () => isTauriRuntimeMock(),
  };
});

function editableFile(
  overrides: Partial<ReadEditableFileResponse> = {},
): ReadEditableFileResponse {
  return {
    path: '/Users/dev/ShellSpan/src/locales/zh-CN.ts',
    name: 'zh-CN.ts',
    size: 42,
    content: 'export const ok = true;',
    isText: true,
    contentEncoding: 'utf8',
    truncated: false,
    editable: true,
    largeFileMode: false,
    readOnlyReason: null,
    lineEnding: 'lf',
    hasBom: false,
    sha256: 'hash-initial',
    modifiedMs: 1_000,
    ...overrides,
  };
}

beforeAll(async () => {
  await initI18n('zh-CN');
});

afterEach(() => {
  invokeReadLocalFileForEditMock.mockReset();
  invokeWriteLocalFileMock.mockReset();
  invokeStatLocalFileMock.mockReset();
  invokeListLocalDirectoryMock.mockReset();
  isTauriRuntimeMock.mockReset();
  isTauriRuntimeMock.mockReturnValue(false);
  useCodeEditorDocumentStore.getState().resetAll();
  useAgentWorkspaceStore.setState({
    enabled: false,
    hasOpened: false,
    activeLane: 'project',
    terminalOpen: false,
    rightPaneMaximized: false,
    fileExplorerOpen: false,
    fileExplorerWidth: AGENT_WORKSPACE_FILE_EXPLORER_DEFAULT_WIDTH,
    rightPaneTab: 'changes',
    companionTabs: [{ id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' }],
    activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
    rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID],
    changesTarget: null,
  });
});

describe('AgentWorkspaceFilePreviewPanel', () => {
  it('renders a single unified breadcrumb toolbar with CodeEditor and supports reload and Changes jump', async () => {
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(editableFile());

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
        <AgentWorkspaceFilePreviewPanel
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
    expect(document.querySelectorAll('[data-slot="agent-workspace-file-preview-toolbar"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-slot="sftp-preview-toolbar"]')).toHaveLength(0);
    expect(document.querySelector('[data-slot="code-editor"]')).toHaveAttribute('data-readonly', 'false');

    // Workspace-relative breadcrumb segments render in full inside a horizontally scrollable track with hidden scrollbar.
    const breadcrumb = document.querySelector<HTMLElement>('[data-slot="agent-workspace-file-preview-path"]')!;
    const breadcrumbWrap = document.querySelector<HTMLElement>('[data-slot="agent-workspace-file-preview-path-wrap"]')!;
    expect(breadcrumb).toHaveAttribute('aria-label', '/Users/dev/ShellSpan/src/locales/zh-CN.ts');
    expect(breadcrumb).toHaveClass('overflow-x-auto', '[scrollbar-width:none]', '[&::-webkit-scrollbar]:hidden');
    expect(screen.getByText('ShellSpan')).toHaveClass('shrink-0', 'whitespace-nowrap');
    expect(screen.getByText('locales')).toBeVisible();
    expect(screen.getByText('zh-CN.ts')).toBeVisible();
    expect(screen.getByText('zh-CN.ts').parentElement).toHaveClass('shrink-0', 'whitespace-nowrap');
    expect(screen.getByText('TS')).toBeVisible();
    expect(invokeReadLocalFileForEditMock).toHaveBeenCalledWith('/Users/dev/ShellSpan/src/locales/zh-CN.ts');

    // Overflowing breadcrumb toggles left/right edge fade masks as the user scrolls horizontally.
    Object.defineProperty(breadcrumb, 'scrollWidth', { configurable: true, value: 360 });
    Object.defineProperty(breadcrumb, 'clientWidth', { configurable: true, value: 180 });
    breadcrumb.scrollLeft = 0;
    fireEvent.scroll(breadcrumb);
    expect(breadcrumbWrap).not.toHaveAttribute('data-fade-left');
    expect(breadcrumbWrap).toHaveAttribute('data-fade-right', 'true');

    fireEvent.wheel(breadcrumb, { deltaY: 60, deltaX: 0 });
    expect(breadcrumb.scrollLeft).toBe(60);
    expect(breadcrumbWrap).toHaveAttribute('data-fade-left', 'true');
    expect(breadcrumbWrap).toHaveAttribute('data-fade-right', 'true');

    breadcrumb.scrollLeft = 180;
    fireEvent.scroll(breadcrumb);
    expect(breadcrumbWrap).toHaveAttribute('data-fade-left', 'true');
    expect(breadcrumbWrap).not.toHaveAttribute('data-fade-right');

    // View Changes icon jumps to the Changes tab targeting this modified file.
    fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.filePreview.viewChanges') }));
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('changes');
    expect(useAgentWorkspaceStore.getState().changesTarget?.filePath).toBe('src/locales/zh-CN.ts');

    // Reload refreshes content.
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(
      editableFile({
        size: 46,
        content: 'export const ok = 100;',
        sha256: 'hash-reloaded',
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.filePreview.reload') }));
    await waitFor(() => {
      expect(screen.getByText(/100/)).toBeVisible();
    });
    expect(invokeReadLocalFileForEditMock).toHaveBeenCalledTimes(2);
  });

  it('shows error state with retry action when loading fails', async () => {
    invokeReadLocalFileForEditMock.mockRejectedValueOnce(new Error('Permission denied'));

    render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel path="/repo/secret.txt" title="secret.txt" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(t('agentWorkspace.filePreview.errorTitle'))).toBeVisible();
    });
    expect(screen.getByText('Permission denied')).toBeVisible();

    invokeReadLocalFileForEditMock.mockResolvedValueOnce(
      editableFile({
        path: '/repo/secret.txt',
        name: 'secret.txt',
        size: 5,
        content: 'fixed',
      }),
    );

    const retryButton = screen.getByRole('button', { name: t('agentWorkspace.filePreview.retry') });
    expect(retryButton).toHaveAttribute('data-variant', 'soft');
    fireEvent.click(retryButton);
    await waitFor(() => {
      expect(screen.getByText('fixed')).toBeVisible();
    });
  });

  it('renders a compact grouped toolbar and system-styled more-actions menu with inset separators and view toggles', async () => {
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(
      editableFile({
        path: '/Users/dev/ShellSpan/src/smoke.js',
        name: 'smoke.js',
        size: 4200,
        content: 'const ok = true;\nexport default ok;',
      }),
    );

    render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel
          path="/Users/dev/ShellSpan/src/smoke.js"
          title="smoke.js"
          workspaceRoot="/Users/dev/ShellSpan"
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/const ok/)).toBeVisible();
    });

    const toolbar = document.querySelector<HTMLElement>('[data-slot="agent-workspace-file-preview-toolbar"]')!;
    expect(toolbar).toHaveClass('h-9', 'min-h-9', 'px-3');
    expect(toolbar.querySelector('[data-slot="agent-workspace-file-preview-actions"]')).toHaveClass('gap-1');
    const toolbarButtons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button'));
    expect(toolbarButtons).toHaveLength(4);
    expect(toolbar.querySelector('[data-slot="agent-workspace-file-preview-save"]')).toBeNull();
    expect(toolbarButtons[toolbarButtons.length - 2]).toHaveAttribute('data-slot', 'agent-workspace-file-preview-more');
    expect(toolbarButtons[toolbarButtons.length - 1]).toHaveAttribute('data-slot', 'agent-workspace-file-preview-explorer-toggle');
    expect(toolbar.querySelector('[data-slot="agent-workspace-file-preview-actions-divider"]')).not.toBeNull();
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
    expect(menuItems.length).toBeGreaterThanOrEqual(5);
    expect(menuItems[0]).toHaveAttribute('data-slot', 'agent-workspace-file-preview-save');
    expect(menuItems[0]).toHaveAttribute('aria-disabled', 'true');
    expect(menuItems[0].querySelector('[data-slot="dropdown-menu-shortcut"]')?.textContent).toMatch(/⌘S|Ctrl\+S/);
    for (const item of menuItems) {
      expect(item).toHaveClass('text-xs', 'whitespace-nowrap');
      const nonIndicatorSvgs = Array.from(item.querySelectorAll('svg')).filter(
        (svg) => !svg.closest('[data-slot="dropdown-menu-checkbox-item-indicator"]'),
      );
      expect(nonIndicatorSvgs).toHaveLength(0);
    }

    const wrapItem = screen.getByRole('menuitemcheckbox', { name: t('agentWorkspace.filePreview.wrapLines') });
    const lineNumbersItem = screen.getByRole('menuitemcheckbox', { name: t('agentWorkspace.filePreview.lineNumbers') });
    expect(wrapItem).toHaveClass('pl-2', 'pr-8');
    expect(wrapItem).toHaveAttribute('aria-checked', 'false');
    expect(lineNumbersItem).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(wrapItem);
    await waitFor(() => {
      expect(wrapItem).toHaveAttribute('aria-checked', 'true');
    });

    const separators = Array.from(menuContent.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-separator"]'));
    expect(separators.length).toBeGreaterThanOrEqual(2);
    for (const separator of separators) {
      expect(separator).toHaveAttribute('data-inset', 'true');
    }

    const metadata = menuContent.querySelector<HTMLElement>('[data-slot="agent-workspace-file-preview-metadata"]');
    expect(metadata).toHaveClass('whitespace-nowrap', 'px-2');
  });

  it('omits leading ellipsis in deep breadcrumbs and toggles the workspace file explorer tree', async () => {
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(
      editableFile({
        path: '/Users/dev/Desktop/untitled folder/todo-api/test/smoke.js',
        name: 'smoke.js',
        size: 1200,
        content: "'use strict';\nconsole.log('ok');",
      }),
    );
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
        <AgentWorkspaceFilePreviewPanel
          path="/Users/dev/Desktop/untitled folder/todo-api/test/smoke.js"
          title="smoke.js"
          workspaceRoot="/Users/dev/Desktop/untitled folder"
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/use strict/)).toBeVisible();
    });

    const breadcrumb = document.querySelector('[data-slot="agent-workspace-file-preview-path"]')!;
    expect(breadcrumb.textContent).not.toContain('…');

    fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.fileExplorer.show') }));

    const explorer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="agent-workspace-file-explorer"]');
      expect(el).not.toBeNull();
      return el!;
    });

    await waitFor(() => {
      const activeFile = explorer.querySelector<HTMLElement>('[data-slot="agent-workspace-explorer-file"][data-active="true"]');
      expect(activeFile).not.toBeNull();
      expect(activeFile?.textContent).toContain('smoke.js');
      expect(activeFile).toHaveClass('bg-app-tab-active', 'text-app-tab-accent');
      expect(activeFile?.querySelector('[data-slot="agent-workspace-explorer-icon"]')).toHaveClass('w-5');
    });
    const rootHeader = explorer.querySelector<HTMLElement>('[data-slot="agent-workspace-explorer-root"]');
    expect(explorer.firstElementChild).toBe(rootHeader);
    expect(rootHeader).toHaveClass('pl-3', 'pr-1.5');
    expect(rootHeader).not.toHaveClass('border-b');

    fireEvent.click(explorer.querySelector<HTMLButtonElement>('[data-path="/Users/dev/Desktop/untitled folder/README.md"]')!);
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('file');
    expect(useAgentWorkspaceStore.getState().fileExplorerOpen).toBe(true);
    let fileTabs = useAgentWorkspaceStore.getState().companionTabs.filter((tab) => tab.kind === 'file');
    expect(fileTabs).toHaveLength(1);
    expect(fileTabs[0].title).toBe('README.md');
    expect(fileTabs[0].preview).toBe(true);

    fireEvent.click(explorer.querySelector<HTMLButtonElement>('[data-path="/Users/dev/Desktop/untitled folder/todo-api/package.json"]')!);
    fileTabs = useAgentWorkspaceStore.getState().companionTabs.filter((tab) => tab.kind === 'file');
    expect(fileTabs).toHaveLength(1);
    expect(fileTabs[0].title).toBe('package.json');
    expect(fileTabs[0].preview).toBe(true);

    fireEvent.doubleClick(explorer.querySelector<HTMLButtonElement>('[data-path="/Users/dev/Desktop/untitled folder/todo-api/package.json"]')!);
    fileTabs = useAgentWorkspaceStore.getState().companionTabs.filter((tab) => tab.kind === 'file');
    expect(fileTabs).toHaveLength(1);
    expect(fileTabs[0].preview).toBe(false);

    fireEvent.click(explorer.querySelector<HTMLButtonElement>('[data-path="/Users/dev/Desktop/untitled folder/README.md"]')!);
    fileTabs = useAgentWorkspaceStore.getState().companionTabs.filter((tab) => tab.kind === 'file');
    expect(fileTabs).toHaveLength(2);
    expect(fileTabs.map((tab) => [tab.title, Boolean(tab.preview)])).toEqual([
      ['package.json', false],
      ['README.md', true],
    ]);

    const divider = screen.getByRole('separator', { name: t('agentWorkspace.fileExplorer.resize') });
    fireEvent.keyDown(divider, { key: 'Home' });
    expect(useAgentWorkspaceStore.getState().fileExplorerWidth).toBe(AGENT_WORKSPACE_FILE_EXPLORER_MAX_WIDTH);
    fireEvent.keyDown(divider, { key: 'End' });
    expect(useAgentWorkspaceStore.getState().fileExplorerWidth).toBe(AGENT_WORKSPACE_FILE_EXPLORER_MIN_WIDTH);
    fireEvent.doubleClick(divider);
    expect(useAgentWorkspaceStore.getState().fileExplorerWidth).toBe(AGENT_WORKSPACE_FILE_EXPLORER_DEFAULT_WIDTH);
  });

  it('preserves expanded folders without reloading the explorer when switching active files, and refreshes expanded folders in place', async () => {
    useAgentWorkspaceStore.setState({ fileExplorerOpen: true });

    invokeReadLocalFileForEditMock.mockImplementation(async (filePath: string) => editableFile({
      path: filePath,
      name: filePath.split('/').pop() ?? filePath,
      size: 16,
      content: `// ${filePath}`,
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
        <AgentWorkspaceFilePreviewPanel
          path="/repo/src/store.js"
          title="store.js"
          workspaceRoot="/repo"
        />
      </TooltipProvider>,
    );

    const explorer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="agent-workspace-file-explorer"]');
      expect(el).not.toBeNull();
      return el!;
    });

    await waitFor(() => {
      expect(explorer.querySelector('[data-path="/repo/src/app.js"]')).not.toBeNull();
      expect(explorer.querySelector('[data-path="/repo/src/store.js"]')).toHaveAttribute('data-active', 'true');
    });

    const callsBeforeSwitch = invokeListLocalDirectoryMock.mock.calls.length;

    rerender(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel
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

    fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.fileExplorer.refresh') }));
    await waitFor(() => {
      const refreshedPaths = invokeListLocalDirectoryMock.mock.calls.slice(callsBeforeSwitch).map((call) => call[0]);
      expect(refreshedPaths).toContain('/repo');
      expect(refreshedPaths).toContain('/repo/src');
    });
    expect(explorer.querySelector('[data-path="/repo/src/app.js"]')).not.toBeNull();
  });

  it('keeps text toolbar buttons and previous content stable during fast file switches without flashing a spinner', async () => {
    let resolveSecondFile!: (value: unknown) => void;
    invokeReadLocalFileForEditMock
      .mockResolvedValueOnce(editableFile({
        path: '/repo/package.json',
        name: 'package.json',
        size: 20,
        content: '{"name":"first"}',
      }))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveSecondFile = resolve;
      }));

    const { rerender } = render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel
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
        <AgentWorkspaceFilePreviewPanel
          path="/repo/server.js"
          title="server.js"
          workspaceRoot="/repo"
        />
      </TooltipProvider>,
    );

    expect(screen.getByRole('button', { name: t('sftp.preview.findInFile') })).toBeVisible();
    expect(screen.getByRole('button', { name: t('agentWorkspace.filePreview.reload') })).not.toBeDisabled();

    resolveSecondFile(editableFile({
      path: '/repo/server.js',
      name: 'server.js',
      size: 24,
      content: 'console.log("second");',
    }));

    await waitFor(() => {
      expect(screen.getByText(/second/)).toBeVisible();
    });
  });

  it('supports editing, saving, and surfacing external conflict alerts with reload and overwrite actions', async () => {
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(editableFile({
      path: '/repo/app.ts',
      name: 'app.ts',
      content: 'const version = 1;\n',
      sha256: 'hash-v1',
    }));

    render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel
          path="/repo/app.ts"
          title="app.ts"
          workspaceRoot="/repo"
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/const version = 1;/)).toBeVisible();
    });

    const moreButton = screen.getByRole('button', { name: t('agentWorkspace.filePreview.moreActions') });
    fireEvent.click(moreButton);
    const initialSaveItem = await screen.findByRole('menuitem', { name: t('editor.save') });
    expect(initialSaveItem).toHaveAttribute('aria-disabled', 'true');

    // Update draft in store as editor change does and test conflict flow on save.
    const docKey = buildLocalDocumentKey('/repo/app.ts');
    act(() => {
      useCodeEditorDocumentStore.getState().updateDraft(docKey, 'const version = 2;\n');
    });

    await waitFor(() => {
      expect(screen.getByRole('menuitem', { name: t('editor.save') })).not.toHaveAttribute('aria-disabled', 'true');
    });

    invokeWriteLocalFileMock.mockResolvedValueOnce({
      status: 'conflict',
      path: '/repo/app.ts',
      size: 22,
      sha256: 'hash-external',
      modifiedMs: 2_000,
    });

    fireEvent.click(screen.getByRole('menuitem', { name: t('editor.save') }));

    await waitFor(() => {
      expect(document.querySelector('[data-slot="code-editor-conflict-alert"]')).toBeInTheDocument();
    });
    expect(screen.getByText(t('editor.conflict.title'))).toBeVisible();
    expect(screen.getByRole('button', { name: t('editor.conflict.reload') })).toHaveAttribute('data-variant', 'soft');

    // Overwrite forces save and clears conflict + dirty state.
    invokeWriteLocalFileMock.mockResolvedValueOnce({
      status: 'saved',
      path: '/repo/app.ts',
      size: 19,
      sha256: 'hash-v2',
      modifiedMs: 3_000,
    });

    fireEvent.click(screen.getByRole('button', { name: t('editor.conflict.overwrite') }));

    await waitFor(() => {
      expect(document.querySelector('[data-slot="code-editor-conflict-alert"]')).toBeNull();
      expect(useCodeEditorDocumentStore.getState().documents[docKey]?.dirty).toBe(false);
    });
    expect(invokeWriteLocalFileMock).toHaveBeenLastCalledWith({
      path: '/repo/app.ts',
      content: 'const version = 2;\n',
      expectedSha256: null,
      force: true,
      lineEnding: 'lf',
      hasBom: false,
    });
  });

  it('shows large-file mode banner and read-only banner based on backend edit metadata', async () => {
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(editableFile({
      path: '/repo/bundle.min.js',
      name: 'bundle.min.js',
      content: 'console.log(1);',
      editable: true,
      largeFileMode: true,
    }));

    const { rerender } = render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel path="/repo/bundle.min.js" title="bundle.min.js" workspaceRoot="/repo" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-slot="code-editor-large-file-banner"]')).toBeInTheDocument();
    });
    expect(document.querySelector('[data-slot="code-editor"]')).toHaveAttribute('data-large-file', 'true');

    invokeReadLocalFileForEditMock.mockResolvedValueOnce(editableFile({
      path: '/repo/huge.log',
      name: 'huge.log',
      content: 'prefix line',
      editable: false,
      truncated: true,
      largeFileMode: true,
      readOnlyReason: 'too_large',
      sha256: null,
    }));

    rerender(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel path="/repo/huge.log" title="huge.log" workspaceRoot="/repo" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-slot="code-editor-readonly-banner"]')).toBeInTheDocument();
    });
    expect(document.querySelector('[data-slot="code-editor"]')).toHaveAttribute('data-readonly', 'true');
    expect(screen.queryByRole('button', { name: t('editor.save') })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.filePreview.moreActions') }));
    await waitFor(() => {
      expect(document.querySelector('[data-slot="dropdown-menu-content"]')).not.toBeNull();
    });
    expect(screen.queryByRole('menuitem', { name: t('editor.save') })).not.toBeInTheDocument();
  });

  it('opens CodeEditor inside Markdown source tab and reflects live edits in preview', async () => {
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(editableFile({
      path: '/repo/README.md',
      name: 'README.md',
      content: '# Initial Heading\n\nBody text.',
    }));

    render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel path="/repo/README.md" title="README.md" workspaceRoot="/repo" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Initial Heading' })).toBeVisible();
    });

    const previewTab = screen.getByRole('tab', { name: t('sftp.preview.view.preview') });
    const sourceTab = screen.getByRole('tab', { name: t('sftp.preview.view.source') });
    expect(document.querySelectorAll('[data-slot="agent-workspace-file-preview-toolbar"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-slot="sftp-preview-toolbar"]')).toHaveLength(0);
    expect(previewTab.parentElement).toHaveClass('h-6', 'group-data-horizontal/tabs:h-6', 'bg-muted/80', 'p-0.5');
    expect(previewTab).toHaveClass('h-5', 'px-2', 'text-xs', 'data-active:bg-card');
    expect(sourceTab).toHaveClass('h-5', 'px-2', 'text-xs', 'data-active:bg-card');

    fireEvent.click(sourceTab);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="code-editor"]')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: t('sftp.preview.findInFile') })).toBeVisible();

    const docKey = buildLocalDocumentKey('/repo/README.md');
    act(() => {
      useCodeEditorDocumentStore.getState().updateDraft(docKey, '# Updated Heading\n\nBody text.');
    });

    fireEvent.click(screen.getByRole('tab', { name: t('sftp.preview.view.preview') }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Updated Heading' })).toBeVisible();
    });
  });

  it('supports in-file search in CodeEditor for large text files', async () => {
    const lines = Array.from({ length: 600 }, (_, idx) => (
      idx === 520 ? `const needleLine = "手术麻醉系统_${idx + 1}";` : `const row_${idx + 1} = ${idx + 1};`
    ));
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(editableFile({
      path: '/repo/large.html',
      name: 'large.html',
      size: 18_000,
      content: lines.join('\n'),
    }));

    render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel
          path="/repo/large.html"
          title="large.html"
          workspaceRoot="/repo"
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-slot="code-editor"]')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: t('sftp.preview.findInFile') }));
    const findInput = await screen.findByPlaceholderText(t('sftp.preview.findPlaceholder'));
    fireEvent.change(findInput, { target: { value: 'needleLine' } });
    await waitFor(() => {
      expect(screen.getByText('1/1')).toBeVisible();
    });
  });

  it('uses a soft button for the binary notice open-external action instead of a muted outline button', async () => {
    isTauriRuntimeMock.mockReturnValue(true);
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(editableFile({
      path: '/repo/App.dll',
      name: 'App.dll',
      size: 1024,
      content: '',
      isText: false,
      contentEncoding: 'base64',
      editable: false,
      readOnlyReason: 'binary',
      sha256: null,
    }));

    render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel path="/repo/App.dll" title="App.dll" workspaceRoot="/repo" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(t('agentWorkspace.filePreview.binaryTitle'))).toBeVisible();
    });
    const openExternalButton = screen.getByRole('button', { name: t('agentWorkspace.filePreview.openExternal') });
    expect(openExternalButton).toHaveAttribute('data-variant', 'soft');
    expect(openExternalButton).toHaveClass('text-foreground', 'rounded-lg', 'bg-foreground/[0.06]');
  });

  it('surfaces an explicit toolbar Save button only while dirty and saves cleanly', async () => {
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(editableFile({
      path: '/repo/config.ts',
      name: 'config.ts',
      content: 'export const v = 1;\n',
      sha256: 'sha-1',
    }));

    render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel path="/repo/config.ts" title="config.ts" workspaceRoot="/repo" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/export const v = 1/)).toBeVisible();
    });

    expect(document.querySelector('[data-slot="agent-workspace-file-preview-toolbar-save"]')).toBeNull();

    const docKey = buildLocalDocumentKey('/repo/config.ts');
    act(() => {
      useCodeEditorDocumentStore.getState().updateDraft(docKey, 'export const v = 2;\n');
    });

    const toolbarSave = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>('[data-slot="agent-workspace-file-preview-toolbar-save"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(toolbarSave).toHaveAttribute('data-variant', 'soft');

    invokeWriteLocalFileMock.mockResolvedValueOnce({
      status: 'saved',
      path: '/repo/config.ts',
      size: 20,
      sha256: 'sha-2',
      modifiedMs: 2_000,
    });

    fireEvent.click(toolbarSave);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="agent-workspace-file-preview-toolbar-save"]')).toBeNull();
      expect(useCodeEditorDocumentStore.getState().documents[docKey]?.dirty).toBe(false);
    });
  });

  it('spins reload only on manual reload and keeps previous content dimmed while switching files', async () => {
    let resolveInitial!: (value: ReadEditableFileResponse) => void;
    let resolveManualReload!: (value: ReadEditableFileResponse) => void;
    let resolveSwitch!: (value: ReadEditableFileResponse) => void;

    invokeReadLocalFileForEditMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveInitial = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveManualReload = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSwitch = resolve; }));

    const { rerender } = render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel path="/repo/first.ts" title="first.ts" workspaceRoot="/repo" />
      </TooltipProvider>,
    );

    const reloadButton = screen.getByRole('button', { name: t('agentWorkspace.filePreview.reload') });
    expect(reloadButton.querySelector('svg')).not.toHaveClass('animate-spin');

    act(() => {
      resolveInitial(editableFile({ path: '/repo/first.ts', name: 'first.ts', content: 'export const initialToken = 1;' }));
    });
    await waitFor(() => {
      expect(screen.getByText(/initialToken/)).toBeVisible();
    });

    // Manual reload spins the icon and resets once resolved.
    fireEvent.click(reloadButton);
    expect(reloadButton.querySelector('svg')).toHaveClass('animate-spin');
    act(() => {
      resolveManualReload(editableFile({
        path: '/repo/first.ts',
        name: 'first.ts',
        content: 'export const reloadedToken = 2;',
        sha256: 'hash-reloaded',
      }));
    });
    await waitFor(() => {
      expect(reloadButton.querySelector('svg')).not.toHaveClass('animate-spin');
      expect(screen.getByText(/reloadedToken/)).toBeVisible();
    });

    // Switching files keeps previous content dimmed instead of clearing to a full-pane spinner.
    rerender(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel path="/repo/second.ts" title="second.ts" workspaceRoot="/repo" />
      </TooltipProvider>,
    );
    expect(screen.getByText(/reloadedToken/)).toBeVisible();
    expect(document.querySelector('[data-switching="true"]')).toHaveClass('opacity-60');
    expect(reloadButton.querySelector('svg')).not.toHaveClass('animate-spin');

    act(() => {
      resolveSwitch(editableFile({ path: '/repo/second.ts', name: 'second.ts', content: 'export const secondToken = 3;' }));
    });
    await waitFor(() => {
      expect(screen.getByText(/secondToken/)).toBeVisible();
      expect(document.querySelector('[data-switching="true"]')).toBeNull();
    });
  });

  it('unifies CSV preview/source switching in the single top toolbar without stacking a second toolbar', async () => {
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(editableFile({
      path: '/repo/metrics.csv',
      name: 'metrics.csv',
      content: 'name,count\nalpha,10\nbeta,20\n',
    }));

    render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel path="/repo/metrics.csv" title="metrics.csv" workspaceRoot="/repo" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('alpha')).toBeVisible();
    });
    expect(document.querySelectorAll('[data-slot="agent-workspace-file-preview-toolbar"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-slot="sftp-preview-toolbar"]')).toHaveLength(0);
    expect(document.querySelector('[data-slot="sftp-preview-table"]')).not.toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: t('sftp.preview.view.source') }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: t('sftp.preview.findInFile') })).toBeVisible();
    });
  });

  it('renders editable TOML files in CodeEditor with a single unified toolbar', async () => {
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(editableFile({
      path: '/repo/Cargo.toml',
      name: 'Cargo.toml',
      content: '[package]\nname = "shellspan"\n',
    }));

    render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel path="/repo/Cargo.toml" title="Cargo.toml" workspaceRoot="/repo" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/shellspan/)).toBeVisible();
    });

    expect(document.querySelectorAll('[data-slot="agent-workspace-file-preview-toolbar"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-slot="sftp-preview-toolbar"]')).toHaveLength(0);
    expect(document.querySelector('[data-slot="code-editor"]')).toHaveAttribute('data-readonly', 'false');
    expect(screen.getByRole('button', { name: t('sftp.preview.findInFile') })).toBeVisible();
  });

  it('blocks Mod+S save and external stat checks while switching files to prevent cross-file writes', async () => {
    isTauriRuntimeMock.mockReturnValue(true);
    let resolveSecond!: (value: ReadEditableFileResponse) => void;
    invokeReadLocalFileForEditMock
      .mockResolvedValueOnce(editableFile({
        path: '/repo/first.ts',
        name: 'first.ts',
        content: 'export const first = 1;',
        sha256: 'sha-first',
      }))
      .mockImplementationOnce(() => new Promise<ReadEditableFileResponse>((resolve) => {
        resolveSecond = resolve;
      }));

    const { rerender } = render(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel path="/repo/first.ts" title="first.ts" workspaceRoot="/repo" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/export const first = 1/)).toBeVisible();
    });

    const firstKey = buildLocalDocumentKey('/repo/first.ts');
    act(() => {
      useCodeEditorDocumentStore.getState().updateDraft(firstKey, 'export const first = 99;');
    });

    rerender(
      <TooltipProvider>
        <AgentWorkspaceFilePreviewPanel path="/repo/second.ts" title="second.ts" workspaceRoot="/repo" />
      </TooltipProvider>,
    );

    expect(document.querySelector('[data-switching="true"]')).not.toBeNull();
    const saveButton = document.querySelector<HTMLButtonElement>('[data-slot="agent-workspace-file-preview-toolbar-save"]');
    expect(saveButton).toBeDisabled();

    // Neither Mod+S nor window focus stat may target the incoming file with the previous file's draft.
    const panel = document.querySelector<HTMLElement>('[data-slot="agent-workspace-file-preview-panel"]')!;
    fireEvent.keyDown(panel, { key: 's', metaKey: true });
    window.dispatchEvent(new Event('focus'));
    expect(invokeWriteLocalFileMock).not.toHaveBeenCalled();
    expect(invokeStatLocalFileMock).not.toHaveBeenCalled();

    act(() => {
      resolveSecond(editableFile({
        path: '/repo/second.ts',
        name: 'second.ts',
        content: 'export const second = 2;',
        sha256: 'sha-second',
      }));
    });
    await waitFor(() => {
      expect(screen.getByText(/export const second = 2/)).toBeVisible();
    });
  });

  it('closes narrow file explorer overlay on Escape or file selection and preserves tree state across 420px resize', async () => {
    invokeReadLocalFileForEditMock.mockResolvedValueOnce(editableFile({
      path: '/repo/README.md',
      name: 'README.md',
      content: '# Hello',
    }));
    invokeListLocalDirectoryMock.mockResolvedValue({
      path: '/repo',
      entries: [
        { path: '/repo/README.md', name: 'README.md', kind: 'file' },
        { path: '/repo/notes.txt', name: 'notes.txt', kind: 'file' },
      ],
    });

    useAgentWorkspaceStore.setState({ fileExplorerOpen: true });

    let panelWidth = 360;
    const resizeCallbacks: Array<() => void> = [];
    const OriginalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockResizeObserver extends OriginalResizeObserver {
      private cb: () => void;
      constructor(cb: ResizeObserverCallback) {
        super(cb);
        this.cb = () => cb([], this);
      }
      override observe(target: Element) {
        super.observe(target);
        if (target.getAttribute('data-slot') === 'agent-workspace-file-preview-panel') {
          resizeCallbacks.push(this.cb);
        }
      }
    };

    const getRectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('data-slot') === 'agent-workspace-file-preview-panel') {
        return { width: panelWidth, height: 600, top: 0, left: 0, right: panelWidth, bottom: 600, x: 0, y: 0, toJSON: () => ({}) };
      }
      return { width: 100, height: 24, top: 0, left: 0, right: 100, bottom: 24, x: 0, y: 0, toJSON: () => ({}) };
    });

    try {
      const { unmount } = render(
        <TooltipProvider>
          <AgentWorkspaceFilePreviewPanel path="/repo/README.md" title="README.md" workspaceRoot="/repo" />
        </TooltipProvider>,
      );

      await waitFor(() => {
        expect(document.querySelector('[data-slot="agent-workspace-file-explorer-overlay"]')).not.toBeNull();
      });

      const explorerNodeBeforeResize = document.querySelector('[data-slot="agent-workspace-file-explorer"]');
      const listCallsBeforeResize = invokeListLocalDirectoryMock.mock.calls.length;

      // Resizing across the 420px breakpoint switches from overlay to docked without unmounting the tree.
      panelWidth = 520;
      act(() => {
        for (const cb of resizeCallbacks) cb();
      });
      await waitFor(() => {
        expect(document.querySelector('[data-slot="agent-workspace-file-explorer-dock"]')).not.toBeNull();
      });
      expect(document.querySelector('[data-slot="agent-workspace-file-explorer"]')).toBe(explorerNodeBeforeResize);
      expect(invokeListLocalDirectoryMock.mock.calls.length).toBe(listCallsBeforeResize);

      // Resize back to narrow overlay and verify Escape dismisses it.
      panelWidth = 360;
      act(() => {
        for (const cb of resizeCallbacks) cb();
      });
      await waitFor(() => {
        expect(document.querySelector('[data-slot="agent-workspace-file-explorer-overlay"]')).not.toBeNull();
      });
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(useAgentWorkspaceStore.getState().fileExplorerOpen).toBe(false);

      // Reopen overlay and verify selecting a file closes the overlay automatically.
      act(() => {
        useAgentWorkspaceStore.getState().setFileExplorerOpen(true);
      });
      await waitFor(() => {
        expect(document.querySelector('[data-path="/repo/notes.txt"]')).not.toBeNull();
      });
      fireEvent.click(document.querySelector('[data-path="/repo/notes.txt"]')!);
      expect(useAgentWorkspaceStore.getState().fileExplorerOpen).toBe(false);
      unmount();
    } finally {
      getRectSpy.mockRestore();
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });
});
