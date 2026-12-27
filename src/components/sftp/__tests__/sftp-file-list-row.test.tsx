import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SftpFileListRow } from '../sftp-file-list-row';
import type { FileEntry } from '../utils';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: 'en-US',
  }),
}));

const entry: FileEntry = {
  path: '/home/user/a-very-long-file-name.txt',
  name: 'a-very-long-file-name.txt',
  kind: 'file',
  size: 100,
};

function renderRow(filterQuery = '', fileEntry = entry) {
  return render(
    <SftpFileListRow
      entry={fileEntry}
      filterQuery={filterQuery}
      side="local"
      selected={false}
      batchMode={false}
      selectedEntries={[]}
      onSelect={vi.fn()}
      onDoubleClick={vi.fn()}
      onContextMenu={vi.fn()}
    />,
  );
}

const nameStem = 'a-very-long-file-name';
const nameExtension = '.txt';

function mockFileNameWidth(scrollWidth: number, clientWidth: number): void {
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(
    function getScrollWidth(this: HTMLElement) {
      return this.textContent === nameStem ? scrollWidth : 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(
    function getClientWidth(this: HTMLElement) {
      return this.textContent === nameStem ? clientWidth : 0;
    },
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SftpFileListRow file name tooltip', () => {
  it('highlights every literal match, ignoring case and surrounding whitespace', () => {
    const { container } = renderRow(' A ', { ...entry, name: 'Alpha-A.txt' });
    expect(Array.from(container.querySelectorAll('mark'), (mark) => mark.textContent)).toEqual(['A', 'a', 'A']);
  });

  it('highlights a match spanning the stem and extension without changing the name', () => {
    const { container } = renderRow('e.tx');
    expect(Array.from(container.querySelectorAll('mark'), (mark) => mark.textContent)).toEqual(['e', '.tx']);
    expect(container.querySelector('[data-slot="tooltip-trigger"]')).toHaveTextContent(entry.name);
  });

  it('treats punctuation literally and removes highlights when the query is cleared', () => {
    const { container, unmount } = renderRow('.txt');
    expect(container.querySelector('mark')).toHaveTextContent('.txt');
    unmount();
    const cleared = renderRow('   ');
    expect(cleared.container.querySelector('mark')).toBeNull();
  });

  it('keeps the extension visible in a separate non-truncating element', () => {
    renderRow();

    expect(screen.getByText(nameStem)).toHaveClass('truncate');
    const extension = screen.getByText(nameExtension);
    expect(extension).toHaveClass('shrink-0');
    expect(extension).not.toHaveClass('truncate');
  });

  it('shows the full file name when the rendered name is truncated', async () => {
    mockFileNameWidth(240, 120);
    renderRow();

    await userEvent.hover(screen.getByText(nameStem));

    await waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent(
        entry.name,
      );
    });
  });

  it('does not show a tooltip when the full file name fits', async () => {
    mockFileNameWidth(120, 120);
    renderRow();

    await userEvent.hover(screen.getByText(nameStem));

    expect(document.querySelector('[data-slot="tooltip-content"]')).not.toBeInTheDocument();
  });

  it('focuses the enclosing listbox without triggering focus-visible on pointer mousedown', () => {
    render(
      <div role="listbox" tabIndex={0}>
        <SftpFileListRow
          entry={entry}
          side="local"
          selected={false}
          batchMode={false}
          selectedEntries={[]}
          onSelect={vi.fn()}
          onDoubleClick={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </div>,
    );

    const listbox = screen.getByRole('listbox');
    const focusSpy = vi.spyOn(listbox, 'focus');

    fireEvent.mouseDown(screen.getByText(nameStem), { button: 0 });

    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true, focusVisible: false });
  });

  it('skips per-row getComputedStyle probes when list-level nameMaxWidth and nameFont are provided', () => {
    const computedStyleSpy = vi.spyOn(window, 'getComputedStyle');
    render(
      <SftpFileListRow
        entry={entry}
        side="local"
        selected={false}
        batchMode={false}
        nameMaxWidth={240}
        nameFont="400 13px sans-serif"
        fontRevision={1}
        selectedEntries={[]}
        onSelect={vi.fn()}
        onDoubleClick={vi.fn()}
        onContextMenu={vi.fn()}
      />,
    );

    expect(computedStyleSpy).not.toHaveBeenCalled();
  });
});
