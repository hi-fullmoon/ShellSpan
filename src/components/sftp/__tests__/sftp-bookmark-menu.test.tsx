import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SftpBookmarkMenu } from '../sftp-bookmark-menu';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe('SftpBookmarkMenu', () => {
  it('renders an accessible scrollable menu with popover surface and keyboard navigation', () => {
    const onNavigate = vi.fn();
    const onClose = vi.fn();
    render(
      <SftpBookmarkMenu
        open
        x={100}
        y={100}
        bookmarks={['/var/log', '/etc/nginx']}
        onNavigate={onNavigate}
        onClose={onClose}
      />,
    );

    const menu = screen.getByRole('menu', { name: 'sftp.bookmarks' });
    expect(menu).toHaveClass('bg-popover', 'overflow-y-auto', 'shadow-md');
    const items = screen.getAllByRole('menuitem');
    expect(items).toHaveLength(2);

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(items[1]).toHaveFocus();

    fireEvent.click(items[1]);
    expect(onNavigate).toHaveBeenCalledWith('/etc/nginx');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('supports toggling the current directory bookmark and deleting individual bookmarks', () => {
    const onToggleCurrentBookmark = vi.fn();
    const onRemoveBookmark = vi.fn();
    const onClose = vi.fn();
    render(
      <SftpBookmarkMenu
        open
        x={100}
        y={100}
        bookmarks={['/var/log', '/etc/nginx']}
        currentPath="/srv/app"
        isCurrentPathBookmarked={false}
        onToggleCurrentBookmark={onToggleCurrentBookmark}
        onRemoveBookmark={onRemoveBookmark}
        onNavigate={vi.fn()}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getAllByRole('button', { name: 'sftp.bookmark.remove' })[0]);
    expect(onRemoveBookmark).toHaveBeenCalledWith('/var/log');
    expect(onClose).not.toHaveBeenCalled();

    const secondBookmark = screen.getByRole('menuitem', { name: '/etc/nginx' });
    secondBookmark.focus();
    fireEvent.keyDown(secondBookmark, { key: 'Delete' });
    expect(onRemoveBookmark).toHaveBeenCalledWith('/etc/nginx');

    fireEvent.click(screen.getByRole('menuitem', { name: 'sftp.contextMenu.bookmark.add' }));
    expect(onToggleCurrentBookmark).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders a compact centered non-selectable empty state when there are no bookmarks', () => {
    render(
      <SftpBookmarkMenu
        open
        x={100}
        y={100}
        bookmarks={[]}
        currentPath="/srv/app"
        isCurrentPathBookmarked={false}
        onToggleCurrentBookmark={vi.fn()}
        onNavigate={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const empty = screen.getByText('sftp.bookmark.empty');
    expect(empty).toHaveAttribute('data-slot', 'sftp-bookmark-empty');
    expect(empty).toHaveClass('cursor-default', 'select-none', 'text-center', 'text-[11px]', 'leading-4', 'text-muted-foreground/75');
  });
});
