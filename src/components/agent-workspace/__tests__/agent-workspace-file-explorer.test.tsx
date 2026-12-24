import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { initI18n, t } from '@/locales';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AgentWorkspaceFileExplorer } from '../agent-workspace-file-explorer';

const invokeListLocalDirectoryMock = vi.fn();

vi.mock('@/lib/ipc/tauri', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/ipc/tauri')>();
  return {
    ...original,
    invokeListLocalDirectory: (...args: unknown[]) => invokeListLocalDirectoryMock(...args),
  };
});

beforeAll(async () => {
  await initI18n('zh-CN');
});

afterEach(() => {
  invokeListLocalDirectoryMock.mockReset();
});

describe('AgentWorkspaceFileExplorer', () => {
  it('uses the shared default ScrollArea and observed ScrollAreaContent with overflow-aware right padding', async () => {
    invokeListLocalDirectoryMock.mockResolvedValueOnce({
      path: '/repo',
      entries: [
        { path: '/repo/src', name: 'src', kind: 'directory' },
        { path: '/repo/README.md', name: 'README.md', kind: 'file' },
      ],
    });

    const { container } = render(
      <TooltipProvider>
        <AgentWorkspaceFileExplorer
          rootPath="/repo"
          activeFilePath="/repo/README.md"
          onSelectFile={vi.fn()}
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-path="/repo/README.md"]')).not.toBeNull();
    });

    const scrollArea = container.querySelector<HTMLElement>('[data-slot="scroll-area"]');
    const content = container.querySelector<HTMLElement>('[data-slot="scroll-area-content"]');
    expect(scrollArea).not.toBeNull();
    expect(content).not.toBeNull();
    expect(content).toHaveClass('px-1.5', 'group-data-[has-overflow-y]/scroll-area:pr-3');
    // Must not use the thin 4px scrollbar variant (`w-1`).
    expect(container.querySelector('[data-slot="scroll-area-scrollbar"].w-1')).toBeNull();
    // Small directories skip virtualization overhead.
    expect(container.querySelector('[data-slot="agent-workspace-explorer-virtual-list"]')).toBeNull();
  });

  it('virtualizes large directory trees, preserves natural sort order, and scrolls to deep active files', async () => {
    const entries = [
      { path: '/big/dir-10', name: 'dir-10', kind: 'directory' as const },
      { path: '/big/dir-2', name: 'dir-2', kind: 'directory' as const },
      { path: '/big/empty-dir', name: 'empty-dir', kind: 'directory' as const },
      { path: '/big/broken-dir', name: 'broken-dir', kind: 'directory' as const },
      ...Array.from({ length: 496 }, (_, index) => ({
        path: `/big/file-${index + 1}.ts`,
        name: `file-${index + 1}.ts`,
        kind: 'file' as const,
      })),
    ];

    let resolveRoot!: (value: { path: string; entries: typeof entries }) => void;
    invokeListLocalDirectoryMock.mockImplementation((dirPath: string) => {
      if (dirPath === '/big') {
        return new Promise((resolve) => {
          resolveRoot = resolve;
        });
      }
      if (dirPath === '/big/empty-dir') {
        return Promise.resolve({ path: dirPath, entries: [] });
      }
      if (dirPath === '/big/broken-dir') {
        return Promise.reject(new Error('Permission denied'));
      }
      return Promise.resolve({ path: dirPath, entries: [] });
    });

    const onSelectFile = vi.fn();
    const { container } = render(
      <TooltipProvider>
        <AgentWorkspaceFileExplorer
          rootPath="/big"
          activeFilePath="/big/file-400.ts"
          onSelectFile={onSelectFile}
        />
      </TooltipProvider>,
    );

    const viewport = container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    Object.defineProperties(viewport, {
      offsetWidth: { configurable: true, value: 240 },
      offsetHeight: { configurable: true, value: 420 },
      clientWidth: { configurable: true, value: 240 },
      clientHeight: { configurable: true, value: 420 },
    });
    const scrollToSpy = vi.fn();
    viewport.scrollTo = scrollToSpy;

    resolveRoot({ path: '/big', entries });

    const virtualList = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-slot="agent-workspace-explorer-virtual-list"]');
      expect(el).not.toBeNull();
      return el!;
    });

    // 500 rows * 28px + 499 * 2px gap = 14998px total height, while DOM mounts only a small window.
    expect(virtualList.style.height).toBe('14998px');
    const renderedButtons = virtualList.querySelectorAll('button');
    expect(renderedButtons.length).toBeGreaterThan(10);
    expect(renderedButtons.length).toBeLessThan(80);

    // Directories sort before files, with natural numeric collation (`dir-2` before `dir-10`).
    const renderedPaths = Array.from(renderedButtons).map((button) => button.getAttribute('data-path'));
    expect(renderedPaths.slice(0, 4)).toEqual([
      '/big/broken-dir',
      '/big/dir-2',
      '/big/dir-10',
      '/big/empty-dir',
    ]);
    expect(renderedPaths[4]).toBe('/big/file-1.ts');
    expect(renderedPaths[5]).toBe('/big/file-2.ts');

    // Scrolls the virtualized viewport toward the deep active file once loaded.
    await waitFor(() => {
      expect(scrollToSpy).toHaveBeenCalled();
    });

    // Expanding an empty folder inserts the empty placeholder row; collapsing removes it without reloading.
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-path="/big/empty-dir"]')!);
    await waitFor(() => {
      expect(virtualList.textContent).toContain(t('agentWorkspace.fileExplorer.emptyDir'));
    });
    expect(virtualList.style.height).toBe('15024px');

    const callCountAfterExpand = invokeListLocalDirectoryMock.mock.calls.length;
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-path="/big/empty-dir"]')!);
    await waitFor(() => {
      expect(virtualList.style.height).toBe('14998px');
    });
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-path="/big/empty-dir"]')!);
    await waitFor(() => {
      expect(virtualList.style.height).toBe('15024px');
    });
    expect(invokeListLocalDirectoryMock).toHaveBeenCalledTimes(callCountAfterExpand);

    // Expanding a failing folder surfaces its inline error row.
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-path="/big/broken-dir"]')!);
    await waitFor(() => {
      expect(virtualList.textContent).toContain('Permission denied');
    });

    // Clicking and double-clicking a virtualized file triggers preview/pin callbacks.
    const fileButton = container.querySelector<HTMLButtonElement>('[data-path="/big/file-1.ts"]')!;
    fireEvent.click(fileButton);
    expect(onSelectFile).toHaveBeenLastCalledWith('/big/file-1.ts', 'file-1.ts', { preview: true });
    fireEvent.doubleClick(fileButton);
    expect(onSelectFile).toHaveBeenLastCalledWith('/big/file-1.ts', 'file-1.ts', { preview: false });
  });

  it('renders a single fixed root header, fold chevrons on directories, and spins refresh only on manual click', async () => {
    let resolveInitial!: (value: { path: string; entries: Array<{ path: string; name: string; kind: 'directory' | 'file' }> }) => void;
    let resolveManual!: (value: { path: string; entries: Array<{ path: string; name: string; kind: 'directory' | 'file' }> }) => void;

    invokeListLocalDirectoryMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveInitial = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveManual = resolve; }));

    const { container } = render(
      <TooltipProvider>
        <AgentWorkspaceFileExplorer
          rootPath="/repo"
          activeFilePath="/repo/README.md"
          onSelectFile={vi.fn()}
        />
      </TooltipProvider>,
    );

    const refreshButton = container.querySelector<HTMLButtonElement>('[data-slot="agent-workspace-explorer-refresh"]')!;
    expect(refreshButton.querySelector('svg')).not.toHaveClass('animate-spin');

    resolveInitial({
      path: '/repo',
      entries: [
        { path: '/repo/src', name: 'src', kind: 'directory' },
        { path: '/repo/README.md', name: 'README.md', kind: 'file' },
      ],
    });

    await waitFor(() => {
      expect(container.querySelector('[data-path="/repo/src"]')).not.toBeNull();
    });

    expect(container.querySelectorAll('[data-slot="agent-workspace-explorer-root"]')).toHaveLength(1);
    const dirRow = container.querySelector<HTMLElement>('[data-path="/repo/src"]')!;
    const fileRow = container.querySelector<HTMLElement>('[data-path="/repo/README.md"]')!;
    expect(dirRow.querySelector('[data-slot="agent-workspace-explorer-chevron"]')).not.toBeNull();
    expect(fileRow.querySelector('[data-slot="agent-workspace-explorer-chevron"]')).toBeNull();

    fireEvent.click(refreshButton);
    expect(refreshButton.querySelector('svg')).toHaveClass('animate-spin');

    resolveManual({
      path: '/repo',
      entries: [
        { path: '/repo/src', name: 'src', kind: 'directory' },
        { path: '/repo/README.md', name: 'README.md', kind: 'file' },
      ],
    });

    await waitFor(() => {
      expect(refreshButton.querySelector('svg')).not.toHaveClass('animate-spin');
    });
  });

  it('supports arrow-key tree navigation (ArrowDown, ArrowUp, ArrowRight expand, ArrowLeft collapse/parent)', async () => {
    invokeListLocalDirectoryMock.mockImplementation(async (dirPath: string) => {
      if (dirPath === '/repo') {
        return {
          path: '/repo',
          entries: [
            { path: '/repo/src', name: 'src', kind: 'directory' as const },
            { path: '/repo/README.md', name: 'README.md', kind: 'file' as const },
          ],
        };
      }
      if (dirPath === '/repo/src') {
        return {
          path: '/repo/src',
          entries: [
            { path: '/repo/src/index.ts', name: 'index.ts', kind: 'file' as const },
          ],
        };
      }
      return { path: dirPath, entries: [] };
    });

    const { container } = render(
      <TooltipProvider>
        <AgentWorkspaceFileExplorer
          rootPath="/repo"
          activeFilePath="/repo/README.md"
          onSelectFile={vi.fn()}
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-path="/repo/src"]')).not.toBeNull();
    });

    const srcRow = container.querySelector<HTMLButtonElement>('[data-path="/repo/src"]')!;
    const readmeRow = container.querySelector<HTMLButtonElement>('[data-path="/repo/README.md"]')!;
    srcRow.focus();
    expect(document.activeElement).toBe(srcRow);

    // ArrowRight expands collapsed directory.
    fireEvent.keyDown(srcRow, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(container.querySelector('[data-path="/repo/src/index.ts"]')).not.toBeNull();
    });

    // ArrowRight on expanded directory moves focus to first child.
    fireEvent.keyDown(srcRow, { key: 'ArrowRight' });
    const indexRow = container.querySelector<HTMLButtonElement>('[data-path="/repo/src/index.ts"]')!;
    expect(document.activeElement).toBe(indexRow);

    // ArrowLeft on child returns focus to parent directory.
    fireEvent.keyDown(indexRow, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(srcRow);

    // ArrowLeft on expanded directory collapses it.
    fireEvent.keyDown(srcRow, { key: 'ArrowLeft' });
    await waitFor(() => {
      expect(container.querySelector('[data-path="/repo/src/index.ts"]')).toBeNull();
    });

    // ArrowDown moves focus to sibling file.
    fireEvent.keyDown(srcRow, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(readmeRow);

    // ArrowUp moves focus back.
    fireEvent.keyDown(readmeRow, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(srcRow);
  });
});
