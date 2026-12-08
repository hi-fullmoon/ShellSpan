import { useState } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SftpBlankContextMenu } from '../sftp-blank-context-menu';
import { useSftpStore } from '@/stores/sftpStore';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: 'en-US',
  }),
}));

const initialState = useSftpStore.getState();

describe('SftpBlankContextMenu', () => {
  it('closes the menu immediately when copying the current directory', () => {
    const { onAction, onClose } = renderMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'sftp.contextMenu.copyCurrentDirectoryPath' }));
    expect(onAction).toHaveBeenCalledExactlyOnceWith('copyCurrentDirectoryPath');
    expect(onClose).toHaveBeenCalledOnce();
  });

  beforeEach(() => {
    useSftpStore.setState(initialState, true);
  });

  const renderMenu = (props: Partial<React.ComponentProps<typeof SftpBlankContextMenu>> = {}) => {
    const onAction = vi.fn();
    const onClose = vi.fn();
    const utils = render(
      <SftpBlankContextMenu
        open
        x={100}
        y={100}
        side="remote"
        currentPath="/home"
        hasClipboard={false}
        isBookmarked={false}
        batchMode={false}
        onClose={onClose}
        onAction={onAction}
        {...props}
      />,
    );
    return { onAction, onClose, ...utils };
  };

  it('renders all menu items for remote blank area', () => {
    renderMenu();
    for (const item of screen.getAllByRole('menuitem')) {
      expect(item.lastElementChild).toHaveClass('leading-4');
      expect(item).toHaveClass('items-center', 'gap-1');
      expect(item.firstElementChild).toHaveClass('size-3.5');
    }
    expect(screen.getByText('sftp.contextMenu.newFile')).toBeInTheDocument();
    expect(screen.getByText('common.newFolder')).toBeInTheDocument();
    expect(screen.getByText('sftp.contextMenu.uploadFile')).toBeInTheDocument();
    expect(screen.getByText('sftp.contextMenu.uploadFolder')).toBeInTheDocument();
    expect(screen.getByText('sftp.contextMenu.paste')).toBeInTheDocument();
    expect(screen.getByText('sftp.contextMenu.copyCurrentDirectoryPath')).toBeInTheDocument();
    expect(screen.getByText('sftp.contextMenu.batch.enter')).toBeInTheDocument();
    expect(screen.getByText('common.refresh')).toBeInTheDocument();
    expect(screen.getByText('sftp.contextMenu.bookmark.add')).toBeInTheDocument();
  });

  it('disables paste when clipboard is empty', () => {
    renderMenu({ hasClipboard: false });
    const pasteButton = screen.getByText('sftp.contextMenu.paste').closest('button');
    expect(pasteButton).toBeDisabled();
  });

  it('enables paste when clipboard has data', () => {
    renderMenu({ hasClipboard: true });
    const pasteButton = screen.getByText('sftp.contextMenu.paste').closest('button');
    expect(pasteButton).not.toBeDisabled();
  });

  it('shows bookmark remove when path is bookmarked', () => {
    renderMenu({ isBookmarked: true });
    expect(screen.getByText('sftp.contextMenu.bookmark.remove')).toBeInTheDocument();
  });

  it('shows batch exit when batch mode is active', () => {
    renderMenu({ batchMode: true });
    expect(screen.getByText('sftp.contextMenu.batch.exit')).toBeInTheDocument();
  });

  it('hides upload items and shows local creation, reveal, and bookmark items for local side', () => {
    const { onAction } = renderMenu({ side: 'local' });
    expect(screen.queryByText('sftp.contextMenu.uploadFile')).not.toBeInTheDocument();
    expect(screen.queryByText('sftp.contextMenu.uploadFolder')).not.toBeInTheDocument();
    expect(screen.getByText('sftp.contextMenu.newFile')).toBeInTheDocument();
    expect(screen.getByText('common.newFolder')).toBeInTheDocument();
    expect(screen.getByText('sftp.contextMenu.bookmark.add')).toBeInTheDocument();

    fireEvent.click(screen.getByText(/ai\.path\.reveal/));
    expect(onAction).toHaveBeenCalledWith('revealInFileManager');
  });

  it('shows paste for the local side when the local clipboard has data', () => {
    renderMenu({ side: 'local', hasClipboard: true });
    expect(screen.getByText('sftp.contextMenu.paste').closest('button')).not.toBeDisabled();
  });

  it('fires action when clicking a menu item', () => {
    const { onAction } = renderMenu();
    fireEvent.click(screen.getByText('sftp.contextMenu.newFile'));
    expect(onAction).toHaveBeenCalledWith('newFile');
  });

  it('reopens on the second consecutive right click', () => {
    const Harness = () => {
      const [open, setOpen] = useState(false);
      return (
        <>
          <div
            data-testid="context-target"
            onContextMenu={(event) => {
              event.preventDefault();
              setOpen(true);
            }}
          />
          <SftpBlankContextMenu
            open={open}
            x={100}
            y={100}
            side="remote"
            currentPath="/home"
            hasClipboard={false}
            isBookmarked={false}
            batchMode={false}
            onClose={() => setOpen(false)}
            onAction={vi.fn()}
          />
        </>
      );
    };

    render(<Harness />);
    const target = screen.getByTestId('context-target');

    fireEvent.contextMenu(target);
    expect(screen.getByText('sftp.contextMenu.newFile')).toBeInTheDocument();

    fireEvent.pointerDown(target);
    fireEvent.contextMenu(target);
    expect(screen.getByText('sftp.contextMenu.newFile')).toBeInTheDocument();
  });
});
