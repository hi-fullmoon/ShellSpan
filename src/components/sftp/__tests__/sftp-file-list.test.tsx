import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SftpFileList } from '../sftp-file-list';
import type { FileEntry } from '../utils';

const translationSpy = vi.hoisted(() => vi.fn((key: string) => key));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: translationSpy,
    locale: 'en-US',
  }),
}));

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: () => number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        start: index * estimateSize(),
        end: (index + 1) * estimateSize(),
        size: estimateSize(),
        key: index,
        lane: 0,
      })),
    getTotalSize: () => count * estimateSize(),
    scrollToIndex: vi.fn(),
  }),
}));

// File names render as separate stem + extension spans, so match the name
// container element by its combined text content.
function getFileName(name: string): HTMLElement {
  return screen.getByText(
    (_, element) =>
      element?.classList.contains('text-[13px]') === true &&
      element.textContent === name,
  );
}

const sampleEntries: FileEntry[] = [
  { path: '/home/user/z.txt', name: 'z.txt', kind: 'file', size: 10, modifiedAt: 1000 },
  { path: '/home/user/a.txt', name: 'a.txt', kind: 'file', size: 20, modifiedAt: 2000 },
  { path: '/home/user/report.txt', name: 'report.txt', kind: 'file', size: 30, modifiedAt: 3000 },
];

interface RenderOptions {
  entries?: FileEntry[];
  currentPath?: string;
  filterQuery?: string;
  side?: 'local' | 'remote';
  localMode?: boolean;
  batchMode?: boolean;
  selectedPaths?: ReadonlySet<string>;
  onSelect?: (paths: Set<string>) => void;
  onDoubleClick?: (entry: FileEntry) => void;
  onParentDirectory?: () => void;
}

function renderFileList(options: RenderOptions = {}) {
  const {
    entries = sampleEntries,
    currentPath,
    filterQuery = '',
    side = 'local',
    localMode,
    batchMode = false,
    selectedPaths = new Set(),
    onSelect = vi.fn(),
    onDoubleClick = vi.fn(),
    onParentDirectory = vi.fn(),
  } = options;

  return render(
    <SftpFileList
      entries={entries}
      side={side}
      localMode={localMode}
      selectedPaths={selectedPaths}
      filterQuery={filterQuery}
      batchMode={batchMode}
      currentPath={currentPath}
      onSelect={onSelect}
      onDoubleClick={onDoubleClick}
      onContextMenu={vi.fn()}
      onBlankContextMenu={vi.fn()}
      onParentDirectory={onParentDirectory}
    />,
  );
}

describe('SftpFileList', () => {
  it('keeps the header aligned with horizontal content scrolling', () => {
    const { container } = renderFileList({ side: 'remote' });
    const viewport = container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
    const headerViewport = screen.getByTestId('sftp-file-list-header-viewport');

    expect(viewport).not.toBeNull();
    viewport!.scrollLeft = 180;
    fireEvent.scroll(viewport!);

    expect(headerViewport.scrollLeft).toBe(180);
  });

  it('places the scrolling header background on each column cell', () => {
    renderFileList({ side: 'remote' });
    const headerViewport = screen.getByTestId('sftp-file-list-header-viewport');
    const headerCells = headerViewport.querySelectorAll('button');

    expect(headerViewport).not.toHaveClass('bg-app-bg');
    expect(headerCells).toHaveLength(6);
    headerCells.forEach((cell) => {
      expect(cell).toHaveClass('bg-app-bg');
      expect(cell).not.toHaveClass('bg-app-surface-muted');
    });
  });

  it('cycles sort direction through asc, desc, default on name column', async () => {
    renderFileList({ entries: sampleEntries });
    const nameHeader = screen.getByText('sftp.columns.name');

    await userEvent.click(nameHeader);
    expect(screen.getAllByTestId('sftp-row')[0]).toHaveTextContent('a.txt');

    await userEvent.click(nameHeader);
    expect(screen.getAllByTestId('sftp-row')[0]).toHaveTextContent('z.txt');

    await userEvent.click(nameHeader);
    expect(screen.getAllByTestId('sftp-row')[0]).toHaveTextContent('a.txt');
  });

  it('sorts the kind column in both ascending and descending directions', async () => {
    const mixedEntries: FileEntry[] = [
      { path: '/home/user/file.txt', name: 'file.txt', kind: 'file' },
      { path: '/home/user/folder', name: 'folder', kind: 'directory' },
      { path: '/home/user/link', name: 'link', kind: 'symlink' },
      { path: '/home/user/device', name: 'device', kind: 'other' },
    ];
    renderFileList({ entries: mixedEntries });
    const kindHeader = screen.getByText('sftp.columns.type');

    await userEvent.click(kindHeader);
    expect(screen.getAllByTestId('sftp-row').map((row) => row.textContent)).toEqual([
      expect.stringContaining('folder'),
      expect.stringContaining('file.txt'),
      expect.stringContaining('device'),
      expect.stringContaining('link'),
    ]);

    await userEvent.click(kindHeader);
    expect(screen.getAllByTestId('sftp-row').map((row) => row.textContent)).toEqual([
      expect.stringContaining('link'),
      expect.stringContaining('device'),
      expect.stringContaining('file.txt'),
      expect.stringContaining('folder'),
    ]);
  });

  it('keeps parent row at top after sorting', () => {
    renderFileList({ entries: sampleEntries, currentPath: '/home/user' });
    expect(screen.getAllByTestId('sftp-parent-row')[0]).toHaveTextContent('..');

    fireEvent.click(screen.getByText('sftp.columns.size'));
    expect(screen.getAllByTestId('sftp-parent-row')[0]).toHaveTextContent('..');
  });

  it('does not treat a remote double-slash path in the left pane as a local UNC root', () => {
    renderFileList({
      side: 'local',
      localMode: false,
      currentPath: '//server/share',
    });

    expect(screen.getAllByTestId('sftp-parent-row')[0]).toBeInTheDocument();
  });

  it('filters entries but keeps parent row', () => {
    renderFileList({
      entries: sampleEntries,
      currentPath: '/home/user',
      filterQuery: 'report',
    });

    const rows = screen.getAllByTestId(/sftp-row|sftp-parent-row/);
    expect(rows[0]).toHaveTextContent('..');
    expect(rows.length).toBeGreaterThan(1);
  });

  it('navigates to parent directory only when parent row is double-clicked', () => {
    const onParentDirectory = vi.fn();
    render(
      <SftpFileList
        entries={sampleEntries}
        side="local"
        selectedPaths={new Set()}
        filterQuery=""
        batchMode={false}
        currentPath="/home/user"
        onSelect={vi.fn()}
        onDoubleClick={vi.fn()}
        onContextMenu={vi.fn()}
        onBlankContextMenu={vi.fn()}
        onParentDirectory={onParentDirectory}
      />,
    );
    fireEvent.click(screen.getByText('..'));
    expect(onParentDirectory).not.toHaveBeenCalled();

    fireEvent.doubleClick(screen.getByText('..'));
    expect(onParentDirectory).toHaveBeenCalledTimes(1);
  });

  it('calls blank context menu exactly once when right-clicking parent row', () => {
    const onBlankContextMenu = vi.fn();
    render(
      <SftpFileList
        entries={sampleEntries}
        side="local"
        selectedPaths={new Set()}
        filterQuery=""
        batchMode={false}
        currentPath="/home/user"
        onSelect={vi.fn()}
        onDoubleClick={vi.fn()}
        onContextMenu={vi.fn()}
        onBlankContextMenu={onBlankContextMenu}
        onParentDirectory={vi.fn()}
      />,
    );
    fireEvent.contextMenu(screen.getByText('..'));
    expect(onBlankContextMenu).toHaveBeenCalledTimes(1);
  });

  it('only opens the file context menu when right-clicking a file row', () => {
    const onContextMenu = vi.fn();
    const onBlankContextMenu = vi.fn();
    render(
      <SftpFileList
        entries={sampleEntries}
        side="local"
        selectedPaths={new Set()}
        filterQuery=""
        batchMode={false}
        onSelect={vi.fn()}
        onDoubleClick={vi.fn()}
        onContextMenu={onContextMenu}
        onBlankContextMenu={onBlankContextMenu}
        onParentDirectory={vi.fn()}
      />,
    );

    fireEvent.contextMenu(getFileName('a.txt'));

    expect(onContextMenu).toHaveBeenCalledTimes(1);
    expect(onBlankContextMenu).not.toHaveBeenCalled();
  });

  it('toggles multiple rows with plain clicks in batch mode', () => {
    const Harness = () => {
      const [selectedPaths, setSelectedPaths] = useState(new Set<string>());
      return (
        <SftpFileList
          entries={sampleEntries}
          side="local"
          selectedPaths={selectedPaths}
          filterQuery=""
          batchMode
          onSelect={setSelectedPaths}
          onDoubleClick={vi.fn()}
          onContextMenu={vi.fn()}
          onBlankContextMenu={vi.fn()}
          onParentDirectory={vi.fn()}
        />
      );
    };

    render(<Harness />);
    const firstRow = getFileName('a.txt').closest('.grid');
    const secondRow = getFileName('z.txt').closest('.grid');
    const firstRowCells = firstRow?.querySelectorAll('[data-sftp-file-cell]') ?? [];
    const secondRowCells = secondRow?.querySelectorAll('[data-sftp-file-cell]') ?? [];

    fireEvent.click(getFileName('a.txt'));
    fireEvent.click(getFileName('z.txt'));

    expect(firstRow).not.toHaveClass('bg-app-primary/10', 'border-b');
    expect(secondRow).not.toHaveClass('bg-app-primary/10', 'border-b');
    firstRowCells.forEach((cell) => expect(cell).toHaveClass('bg-app-primary/10', 'border-b'));
    secondRowCells.forEach((cell) => expect(cell).toHaveClass('bg-app-primary/10', 'border-b'));

    fireEvent.click(getFileName('a.txt'));
    firstRowCells.forEach((cell) => expect(cell).not.toHaveClass('bg-app-primary/10'));
    secondRowCells.forEach((cell) => expect(cell).toHaveClass('bg-app-primary/10'));
  });

  it('does not rerender unaffected rows when the batch selection changes', () => {
    const stableHandler = vi.fn();
    const Harness = () => {
      const [selectedPaths, setSelectedPaths] = useState(new Set<string>());
      return (
        <SftpFileList
          entries={sampleEntries}
          side="local"
          selectedPaths={selectedPaths}
          filterQuery=""
          batchMode
          onSelect={setSelectedPaths}
          onDoubleClick={stableHandler}
          onContextMenu={stableHandler}
          onBlankContextMenu={stableHandler}
          onParentDirectory={stableHandler}
        />
      );
    };

    render(<Harness />);
    translationSpy.mockClear();

    fireEvent.click(getFileName('a.txt'));
    expect(
      translationSpy.mock.calls.filter(([key]) => key === 'sftp.kind.file'),
    ).toHaveLength(1);

    translationSpy.mockClear();
    fireEvent.click(getFileName('z.txt'));
    expect(
      translationSpy.mock.calls.filter(([key]) => key === 'sftp.kind.file'),
    ).toHaveLength(2);
  });

  it('resets the shift-range anchor when the directory changes', () => {
    const onSelect = vi.fn();
    const firstEntries: FileEntry[] = [
      { path: '/a/first.txt', name: 'first.txt', kind: 'file' },
      { path: '/a/second.txt', name: 'second.txt', kind: 'file' },
    ];
    const secondEntries: FileEntry[] = [
      { path: '/b/x.txt', name: 'x.txt', kind: 'file' },
      { path: '/b/y.txt', name: 'y.txt', kind: 'file' },
      { path: '/b/z.txt', name: 'z.txt', kind: 'file' },
    ];

    const { rerender } = render(
      <SftpFileList
        entries={firstEntries}
        side="local"
        selectedPaths={new Set()}
        filterQuery=""
        batchMode
        currentPath="/a"
        onSelect={onSelect}
        onDoubleClick={vi.fn()}
        onContextMenu={vi.fn()}
        onBlankContextMenu={vi.fn()}
        onParentDirectory={vi.fn()}
      />,
    );

    fireEvent.click(getFileName('first.txt'));

    rerender(
      <SftpFileList
        entries={secondEntries}
        side="local"
        selectedPaths={new Set()}
        filterQuery=""
        batchMode
        currentPath="/b"
        onSelect={onSelect}
        onDoubleClick={vi.fn()}
        onContextMenu={vi.fn()}
        onBlankContextMenu={vi.fn()}
        onParentDirectory={vi.fn()}
      />,
    );

    // With a stale anchor (index 0 from /a), this shift-click would select the
    // whole x..z range; after the reset it toggles only z.txt.
    fireEvent.click(getFileName('z.txt'), { shiftKey: true });
    expect(onSelect).toHaveBeenLastCalledWith(new Set(['/b/z.txt']));
  });

  it('resets the shift-range anchor when the filter changes', () => {
    const onSelect = vi.fn();
    const entries: FileEntry[] = [
      { path: '/a/apple.txt', name: 'apple.txt', kind: 'file' },
      { path: '/a/banana.txt', name: 'banana.txt', kind: 'file' },
      { path: '/a/cherry.txt', name: 'cherry.txt', kind: 'file' },
    ];

    const renderList = (filterQuery: string) => (
      <SftpFileList
        entries={entries}
        side="local"
        selectedPaths={new Set()}
        filterQuery={filterQuery}
        batchMode
        currentPath="/a"
        onSelect={onSelect}
        onDoubleClick={vi.fn()}
        onContextMenu={vi.fn()}
        onBlankContextMenu={vi.fn()}
        onParentDirectory={vi.fn()}
      />
    );

    const { rerender } = render(renderList(''));
    fireEvent.click(getFileName('cherry.txt'));

    // The stale anchor (index 2 of the unfiltered list) would extend the
    // shift-range over apple..banana; after the reset only apple is toggled.
    rerender(renderList('a'));
    fireEvent.click(getFileName('apple.txt'), { shiftKey: true });
    expect(onSelect).toHaveBeenLastCalledWith(new Set(['/a/apple.txt']));
  });

  it('moves keyboard focus with arrow keys and scrolls it into view', () => {
    renderFileList();
    const listbox = screen.getByRole('listbox');

    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveTextContent('a.txt');
    expect(options[0]).toHaveClass('ring-1', 'ring-app-primary');
    expect(options[1]).not.toHaveClass('ring-1');

    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    expect(options[0]).not.toHaveClass('ring-1');
    expect(options[1]).toHaveClass('ring-1', 'ring-app-primary');

    // Clamped at the last row.
    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    expect(options[2]).toHaveClass('ring-1', 'ring-app-primary');

    fireEvent.keyDown(listbox, { key: 'ArrowUp' });
    expect(options[1]).toHaveClass('ring-1', 'ring-app-primary');
  });

  it('opens the focused entry with Enter like a double-click', () => {
    const onDoubleClick = vi.fn();
    renderFileList({ onDoubleClick });
    const listbox = screen.getByRole('listbox');

    fireEvent.keyDown(listbox, { key: 'Enter' });
    expect(onDoubleClick).not.toHaveBeenCalled();

    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    fireEvent.keyDown(listbox, { key: 'Enter' });
    expect(onDoubleClick).toHaveBeenCalledTimes(1);
    expect(onDoubleClick).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/home/user/a.txt' }),
    );
  });

  it('navigates to the parent directory with Enter on the parent row', () => {
    const onDoubleClick = vi.fn();
    const onParentDirectory = vi.fn();
    renderFileList({ currentPath: '/home/user', onDoubleClick, onParentDirectory });
    const listbox = screen.getByRole('listbox');

    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    fireEvent.keyDown(listbox, { key: 'Enter' });

    expect(onParentDirectory).toHaveBeenCalledTimes(1);
    expect(onDoubleClick).not.toHaveBeenCalled();
  });

  it('selects the focused entry with Space in non-batch mode', () => {
    const onSelect = vi.fn();
    renderFileList({ onSelect });
    const listbox = screen.getByRole('listbox');

    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    fireEvent.keyDown(listbox, { key: ' ' });

    expect(onSelect).toHaveBeenCalledWith(new Set(['/home/user/a.txt']));
  });

  it('toggles the focused entry with Space in batch mode', () => {
    const Harness = () => {
      const [selectedPaths, setSelectedPaths] = useState(new Set<string>());
      return (
        <SftpFileList
          entries={sampleEntries}
          side="local"
          selectedPaths={selectedPaths}
          filterQuery=""
          batchMode
          onSelect={setSelectedPaths}
          onDoubleClick={vi.fn()}
          onContextMenu={vi.fn()}
          onBlankContextMenu={vi.fn()}
          onParentDirectory={vi.fn()}
        />
      );
    };

    render(<Harness />);
    const listbox = screen.getByRole('listbox');
    const options = screen.getAllByRole('option');

    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    fireEvent.keyDown(listbox, { key: ' ' });
    expect(options[0]).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(listbox, { key: ' ' });
    expect(options[0]).toHaveAttribute('aria-selected', 'false');
  });

  it('clears the selection with Escape', () => {
    const onSelect = vi.fn();
    renderFileList({ selectedPaths: new Set(['/home/user/a.txt']), onSelect });
    const listbox = screen.getByRole('listbox');

    fireEvent.keyDown(listbox, { key: 'Escape' });

    expect(onSelect).toHaveBeenCalledWith(new Set());
  });

  it('extends the selection range with Shift+Arrow from the anchor', () => {
    const Harness = () => {
      const [selectedPaths, setSelectedPaths] = useState(new Set<string>());
      return (
        <SftpFileList
          entries={sampleEntries}
          side="local"
          selectedPaths={selectedPaths}
          filterQuery=""
          batchMode
          onSelect={setSelectedPaths}
          onDoubleClick={vi.fn()}
          onContextMenu={vi.fn()}
          onBlankContextMenu={vi.fn()}
          onParentDirectory={vi.fn()}
        />
      );
    };

    render(<Harness />);
    const listbox = screen.getByRole('listbox');
    const options = screen.getAllByRole('option');

    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    fireEvent.keyDown(listbox, { key: ' ' });
    fireEvent.keyDown(listbox, { key: 'ArrowDown', shiftKey: true });

    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(options[1]).toHaveAttribute('aria-selected', 'true');
    expect(options[2]).toHaveAttribute('aria-selected', 'false');

    fireEvent.keyDown(listbox, { key: 'ArrowDown', shiftKey: true });
    expect(options[2]).toHaveAttribute('aria-selected', 'true');
  });

  it('ignores keys pressed in the filter input outside the list', () => {
    const onSelect = vi.fn();
    const onDoubleClick = vi.fn();
    render(
      <div>
        <input data-testid="filter-input" />
        <SftpFileList
          entries={sampleEntries}
          side="local"
          selectedPaths={new Set()}
          filterQuery=""
          batchMode={false}
          onSelect={onSelect}
          onDoubleClick={onDoubleClick}
          onContextMenu={vi.fn()}
          onBlankContextMenu={vi.fn()}
          onParentDirectory={vi.fn()}
        />
      </div>,
    );

    const filterInput = screen.getByTestId('filter-input');
    fireEvent.keyDown(filterInput, { key: 'ArrowDown' });
    fireEvent.keyDown(filterInput, { key: 'Enter' });
    fireEvent.keyDown(filterInput, { key: ' ' });
    fireEvent.keyDown(filterInput, { key: 'Escape' });

    screen.getAllByRole('option').forEach((option) => {
      expect(option).not.toHaveClass('ring-1');
      expect(option).toHaveAttribute('aria-selected', 'false');
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onDoubleClick).not.toHaveBeenCalled();
  });

  it('hides the vertical scrollbar when navigating into a shorter directory', async () => {
    const observers = new Map<Element, ResizeObserverCallback>();
    const OriginalResizeObserver = globalThis.ResizeObserver;
    const originalGetAnimations = HTMLElement.prototype.getAnimations;

    class MockResizeObserver implements ResizeObserver {
      private readonly callback: ResizeObserverCallback;
      private targets: Element[] = [];

      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }

      observe(target: Element): void {
        this.targets.push(target);
        observers.set(target, this.callback);
      }

      unobserve(target: Element): void {
        this.targets = this.targets.filter((item) => item !== target);
        observers.delete(target);
      }

      disconnect(): void {
        this.targets.forEach((target) => observers.delete(target));
        this.targets = [];
      }
    }

    globalThis.ResizeObserver = MockResizeObserver;
    HTMLElement.prototype.getAnimations = () => [];

    try {
      const longEntries: FileEntry[] = Array.from({ length: 30 }, (_, index) => ({
        path: `/home/user/dir/file-${index}.txt`,
        name: `file-${index}.txt`,
        kind: 'file',
        size: 100,
        modifiedAt: 1000,
      }));
      const shortEntries: FileEntry[] = [
        { path: '/home/user/dir/sub/only.txt', name: 'only.txt', kind: 'file', size: 10, modifiedAt: 1000 },
      ];

      let viewportScrollHeight = 1116;
      const { container, rerender, unmount } = render(
        <SftpFileList
          entries={longEntries}
          side="local"
          selectedPaths={new Set()}
          filterQuery=""
          batchMode={false}
          currentPath="/home/user/dir"
          onSelect={vi.fn()}
          onDoubleClick={vi.fn()}
          onContextMenu={vi.fn()}
          onBlankContextMenu={vi.fn()}
          onParentDirectory={vi.fn()}
        />,
      );

      const viewport = container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
      const content = container.querySelector<HTMLElement>('[data-slot="scroll-area-content"]');
      expect(viewport).not.toBeNull();
      expect(content).not.toBeNull();

      Object.defineProperties(viewport!, {
        clientHeight: { configurable: true, get: () => 400 },
        clientWidth: { configurable: true, get: () => 500 },
        scrollHeight: { configurable: true, get: () => viewportScrollHeight },
        scrollWidth: { configurable: true, get: () => 500 },
      });

      const contentCallback = observers.get(content!);
      expect(contentCallback).toBeDefined();

      // First ResizeObserver notification is skipped by ScrollAreaContent on initial mount;
      // trigger initial + layout measurement so Base UI observes the tall directory.
      await act(async () => {
        contentCallback!([], {} as ResizeObserver);
        contentCallback!([], {} as ResizeObserver);
      });
      expect(
        container.querySelector('[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]'),
      ).not.toBeNull();

      // Navigate into a shorter subdirectory: content height shrinks below the viewport height.
      viewport!.scrollTop = 180;
      viewportScrollHeight = 400;
      rerender(
        <SftpFileList
          entries={shortEntries}
          side="local"
          selectedPaths={new Set()}
          filterQuery=""
          batchMode={false}
          currentPath="/home/user/dir/sub"
          onSelect={vi.fn()}
          onDoubleClick={vi.fn()}
          onContextMenu={vi.fn()}
          onBlankContextMenu={vi.fn()}
          onParentDirectory={vi.fn()}
        />,
      );

      expect(viewport!.scrollTop).toBe(0);
      expect(content!.style.height).toBe('72px');

      await vi.waitFor(() => {
        expect(
          container.querySelector('[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]'),
        ).toBeNull();
      });

      unmount();
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
      HTMLElement.prototype.getAnimations = originalGetAnimations;
    }
  });

  it('shows the empty folder state even when the parent row is present in a non-root directory', () => {
    renderFileList({
      entries: [],
      currentPath: '/home/user/empty',
    });

    expect(screen.getAllByTestId('sftp-parent-row')[0]).toBeInTheDocument();
    expect(screen.getByText('sftp.emptyFolder')).toBeInTheDocument();
  });

  it('shows the filtered empty state with a clear filter action in a non-root directory', async () => {
    const onClearFilter = vi.fn();
    render(
      <SftpFileList
        entries={sampleEntries}
        side="local"
        selectedPaths={new Set()}
        filterQuery="not-found"
        batchMode={false}
        currentPath="/home/user"
        onSelect={vi.fn()}
        onDoubleClick={vi.fn()}
        onContextMenu={vi.fn()}
        onBlankContextMenu={vi.fn()}
        onParentDirectory={vi.fn()}
        onClearFilter={onClearFilter}
      />,
    );

    expect(screen.getAllByTestId('sftp-parent-row')[0]).toBeInTheDocument();
    expect(screen.getByText('sftp.filteredEmpty')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'sftp.clearFilter' }));
    expect(onClearFilter).toHaveBeenCalledTimes(1);
  });

  it('supports Ctrl/Cmd and Shift multi-selection outside batch mode', () => {
    const Harness = () => {
      const [selectedPaths, setSelectedPaths] = useState(new Set<string>());
      return (
        <SftpFileList
          entries={sampleEntries}
          side="local"
          selectedPaths={selectedPaths}
          filterQuery=""
          batchMode={false}
          onSelect={setSelectedPaths}
          onDoubleClick={vi.fn()}
          onContextMenu={vi.fn()}
          onBlankContextMenu={vi.fn()}
          onParentDirectory={vi.fn()}
        />
      );
    };

    render(<Harness />);
    fireEvent.click(getFileName('a.txt'));
    fireEvent.click(getFileName('z.txt'), { metaKey: true });

    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(options[1]).toHaveAttribute('aria-selected', 'false');
    expect(options[2]).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(getFileName('a.txt'));
    fireEvent.click(getFileName('z.txt'), { shiftKey: true });
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(options[1]).toHaveAttribute('aria-selected', 'true');
    expect(options[2]).toHaveAttribute('aria-selected', 'true');
  });

  it('supports Home, End, Backspace, Mod+A, F2, and Delete shortcuts', () => {
    const onSelect = vi.fn();
    const onParentDirectory = vi.fn();
    const onRenameEntry = vi.fn();
    const onDeleteEntries = vi.fn();
    render(
      <SftpFileList
        entries={sampleEntries}
        side="local"
        selectedPaths={new Set(['/home/user/a.txt'])}
        filterQuery=""
        batchMode={false}
        currentPath="/home/user"
        onSelect={onSelect}
        onDoubleClick={vi.fn()}
        onContextMenu={vi.fn()}
        onBlankContextMenu={vi.fn()}
        onParentDirectory={onParentDirectory}
        onRenameEntry={onRenameEntry}
        onDeleteEntries={onDeleteEntries}
      />,
    );

    const listbox = screen.getByRole('listbox');
    fireEvent.keyDown(listbox, { key: 'End' });
    expect(screen.getAllByRole('option')[3]).toHaveClass('ring-1', 'ring-app-primary');
    fireEvent.keyDown(listbox, { key: 'Home' });
    expect(screen.getAllByRole('option')[0]).toHaveClass('ring-1', 'ring-app-primary');

    fireEvent.keyDown(listbox, { key: 'Backspace' });
    expect(onParentDirectory).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(listbox, { key: 'a', metaKey: true });
    expect(onSelect).toHaveBeenCalledWith(new Set([
      '/home/user/a.txt',
      '/home/user/report.txt',
      '/home/user/z.txt',
    ]));

    fireEvent.keyDown(listbox, { key: 'F2' });
    expect(onRenameEntry).toHaveBeenCalledWith(expect.objectContaining({ path: '/home/user/a.txt' }));

    fireEvent.keyDown(listbox, { key: 'Delete' });
    expect(onDeleteEntries).toHaveBeenCalledWith([expect.objectContaining({ path: '/home/user/a.txt' })]);
  });
});
