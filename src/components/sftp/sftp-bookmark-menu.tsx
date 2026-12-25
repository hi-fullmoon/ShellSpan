import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { BookmarkIcon, BookmarkMinusIcon, BookmarkPlusIcon, XIcon } from 'lucide-react';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';
import { useContextMenuNavigation } from '@/hooks/useContextMenuNavigation';
import { useViewportConstrainedPosition } from '@/hooks/useViewportConstrainedPosition';
import { useI18n } from '@/hooks/useI18n';

export interface SftpBookmarkMenuProps {
  open: boolean;
  x: number;
  y: number;
  bookmarks: string[];
  currentPath?: string;
  isCurrentPathBookmarked?: boolean;
  onToggleCurrentBookmark?: () => void;
  onRemoveBookmark?: (path: string) => void;
  onNavigate: (path: string) => void;
  onClose: () => void;
}

export const SftpBookmarkMenu: React.FC<SftpBookmarkMenuProps> = ({
  open,
  x,
  y,
  bookmarks,
  currentPath,
  isCurrentPathBookmarked = false,
  onToggleCurrentBookmark,
  onRemoveBookmark,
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

  const handleRemoveBookmark = (path: string, index: number): void => {
    if (!onRemoveBookmark) return;
    onRemoveBookmark(path);
    requestAnimationFrame(() => {
      const menu = menuRef.current;
      if (!menu) return;
      const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])'));
      if (items.length === 0) {
        menu.focus();
        return;
      }
      const nextTarget = items[Math.min(index, items.length - 1)] ?? items[0];
      nextTarget?.focus();
    });
  };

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
        tabIndex={-1}
        aria-label={t('sftp.bookmarks')}
        className="fixed z-[1700] max-h-[min(320px,calc(100vh-1rem))] w-56 max-w-[calc(100vw-1rem)] overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
        style={position}
        {...navigation}
      >
        {onToggleCurrentBookmark && currentPath && (
          <>
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                onToggleCurrentBookmark();
                onClose();
              }}
              className="flex w-full items-center gap-1 rounded-md px-2.5 py-1.5 text-left text-xs text-popover-foreground transition-colors focus:bg-accent focus:text-accent-foreground focus-visible:outline-hidden!"
            >
              {isCurrentPathBookmarked
                ? <BookmarkMinusIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                : <BookmarkPlusIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />}
              <span className="leading-4">
                {isCurrentPathBookmarked
                  ? t('sftp.contextMenu.bookmark.remove')
                  : t('sftp.contextMenu.bookmark.add')}
              </span>
            </button>
            <Separator className="my-0.5" />
          </>
        )}
        {bookmarks.length === 0 ? (
          <div
            data-slot="sftp-bookmark-empty"
            className="cursor-default select-none px-2.5 py-2 text-center text-[11px] leading-4 text-muted-foreground/75"
          >
            {t('sftp.bookmark.empty')}
          </div>
        ) : (
          <div className="flex flex-col gap-0">
            {bookmarks.map((path, index) => (
              <div key={path} className="group/bookmark relative flex items-center">
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => {
                    onNavigate(path);
                    onClose();
                  }}
                  onKeyDown={(event) => {
                    if (onRemoveBookmark && (event.key === 'Delete' || event.key === 'Backspace')) {
                      event.preventDefault();
                      event.stopPropagation();
                      handleRemoveBookmark(path, index + (onToggleCurrentBookmark && currentPath ? 1 : 0));
                    }
                  }}
                  className={cn(
                    'flex w-full items-center gap-1 rounded-md px-2.5 py-1.5 text-left text-xs text-popover-foreground transition-colors focus:bg-accent focus:text-accent-foreground focus-visible:outline-hidden!',
                    onRemoveBookmark && 'pr-7',
                  )}
                >
                  <BookmarkIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono leading-4">{path}</span>
                </button>
                {onRemoveBookmark && (
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={t('sftp.bookmark.remove', { path })}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleRemoveBookmark(path, index + (onToggleCurrentBookmark && currentPath ? 1 : 0));
                    }}
                    className="absolute right-1 flex size-5 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 group-hover/bookmark:opacity-100 group-focus-within/bookmark:opacity-100"
                  >
                    <XIcon aria-hidden="true" className="size-3" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </>,
    document.body,
  );
};
