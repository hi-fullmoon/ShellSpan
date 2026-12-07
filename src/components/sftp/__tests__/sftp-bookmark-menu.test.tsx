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

    const menu = screen.getByRole('menu');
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
});
