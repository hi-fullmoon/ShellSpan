import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { BookmarkIcon } from 'lucide-react';
import { useContextMenuNavigation } from '@/hooks/useContextMenuNavigation';
import { useViewportConstrainedPosition } from '@/hooks/useViewportConstrainedPosition';
import { useI18n } from '@/hooks/useI18n';

export interface SftpBookmarkMenuProps {
  open: boolean;
  x: number;
  y: number;
  bookmarks: string[];
  onNavigate: (path: string) => void;
  onClose: () => void;
}

export const SftpBookmarkMenu: React.FC<SftpBookmarkMenuProps> = ({
  open,
  x,
  y,
  bookmarks,
  onNavigate,
  onClose,
}) => {
  const { t } = useI18n();
  const { menuRef, position } = useViewportConstrainedPosition<HTMLDivElement>(open, x, y);
  const navigation = useContextMenuNavigation(menuRef, open);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <>
      <div
        className="fixed inset-0 z-[1600]"
        role="presentation"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div
        ref={menuRef}
        role="menu"
        aria-label={t('sftp.contextMenu.bookmark.add')}
        className="fixed z-[1700] max-h-[min(320px,calc(100vh-1rem))] w-56 max-w-[calc(100vw-1rem)] overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
        style={position}
        {...navigation}
      >
        {bookmarks.length === 0 ? (
          <div className="px-2.5 py-1.5 text-xs text-muted-foreground">
            {t('sftp.bookmark.empty')}
          </div>
        ) : (
          <div className="flex flex-col gap-0">
            {bookmarks.map((path) => (
              <button
                key={path}
                type="button"
                role="menuitem"
                tabIndex={-1}
                onClick={() => {
                  onNavigate(path);
                  onClose();
                }}
                className="flex w-full items-center gap-1 rounded-md px-2.5 py-1.5 text-left text-xs text-popover-foreground transition-colors focus:bg-accent focus:text-accent-foreground focus-visible:outline-hidden!"
              >
                <BookmarkIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-mono leading-4">{path}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </>,
    document.body,
  );
};
