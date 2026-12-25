import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import { Separator } from '@/components/ui/separator';
import { useContextMenuNavigation } from '@/hooks/useContextMenuNavigation';
import { useViewportConstrainedPosition } from '@/hooks/useViewportConstrainedPosition';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import { getShortcutKeys } from '@/lib/shortcuts';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { getSftpPaneSource, useSftpStore, type SftpConnection } from '@/stores/sftpStore';
import { PromptDialog } from './sftp-dialogs';
import type { ConnectionProfile } from '@/types';
import { useProfileStore } from '@/stores/profileStore';
import { countActiveTransfersForOwners, useTransferStore } from '@/stores/transferStore';

interface MenuItemProps {
  onClick: () => void;
  disabled?: boolean;
  shortcut?: string;
  children: React.ReactNode;
}

const MenuItem: React.FC<MenuItemProps> = ({ onClick, disabled, shortcut, children }) => (
  <button
    type="button"
    role="menuitem"
    tabIndex={-1}
    onClick={onClick}
    disabled={disabled}
    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-popover-foreground transition-colors focus:bg-accent focus:text-accent-foreground focus-visible:outline-hidden! disabled:pointer-events-none disabled:opacity-40"
  >
    <span className="leading-4">{children}</span>
    {shortcut && <span className="ml-auto pl-3 text-muted-foreground">{shortcut}</span>}
  </button>
);

export interface SftpTabContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  connection: SftpConnection | null;
  onClose: () => void;
}

export const SftpTabContextMenu: React.FC<SftpTabContextMenuProps> = ({
  open,
  x,
  y,
  connection,
  onClose,
}) => {
  const { t } = useI18n();
  const platform = usePlatform();
  const closeBinding = useAppStore((state) => state.shortcuts.closeSftpTab ?? DEFAULT_SHORTCUTS.closeSftpTab);
  const connections = useSftpStore((state) => state.connections);
  const activeConnectionId = useSftpStore((state) => state.activeConnectionId);
  const removeConnection = useSftpStore((state) => state.removeConnection);
  const updateTitle = useSftpStore((state) => state.updateTitle);
  const togglePin = useSftpStore((state) => state.togglePin);
  const addConnection = useSftpStore((state) => state.addConnection);
  const getProfile = useProfileStore((state) => state.getProfile);
  const pathOccupancyRevision = useTransferStore(
    (state) => state.pathOccupancyRevision,
  );
  const transferOperations = useMemo(
    () => useTransferStore.getState().operations,
    [pathOccupancyRevision],
  );
  const [renameTarget, setRenameTarget] = useState<SftpConnection | null>(null);
  const [confirmationTarget, setConfirmationTarget] = useState<SftpConnection | null>(null);
  const [closeConfirm, setCloseConfirm] = useState(false);
  const [closeOthersConfirm, setCloseOthersConfirm] = useState(false);
  const [closeToRightConfirm, setCloseToRightConfirm] = useState(false);
  const { menuRef, position } = useViewportConstrainedPosition<HTMLDivElement>(open && connection !== null, x, y);
  const navigation = useContextMenuNavigation(menuRef, open && connection !== null, connection?.id);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose]);

  const target = connection ?? renameTarget ?? confirmationTarget;
  if (!target) return null;

  const closeOthersCount = connections.filter(
    (c) => c.id !== target.id && !c.pinned,
  ).length;

  const closeToRightCount = (() => {
    const idx = connections.findIndex((c) => c.id === target.id);
    if (idx === -1) return 0;
    return connections.slice(idx + 1).filter((c) => !c.pinned).length;
  })();
  const closeTransferCount = countActiveTransfersForOwners([target.id], transferOperations);
  const closeOthersTransferCount = countActiveTransfersForOwners(
    connections.filter((item) => item.id !== target.id && !item.pinned).map((item) => item.id),
    transferOperations,
  );
  const closeToRightTransferCount = (() => {
    const index = connections.findIndex((item) => item.id === target.id);
    return countActiveTransfersForOwners(
      index < 0
        ? []
        : connections.slice(index + 1).filter((item) => !item.pinned).map((item) => item.id),
      transferOperations,
    );
  })();

  const handleClose = (): void => {
    setConfirmationTarget(target);
    onClose();
    setCloseConfirm(true);
  };

  const handleCloseOthers = (): void => {
    setConfirmationTarget(target);
    onClose();
    setCloseOthersConfirm(true);
  };

  const handleCloseToRight = (): void => {
    setConfirmationTarget(target);
    onClose();
    setCloseToRightConfirm(true);
  };

  const dismissCloseConfirm = (): void => {
    setCloseConfirm(false);
    setConfirmationTarget(null);
  };

  const dismissCloseOthersConfirm = (): void => {
    setCloseOthersConfirm(false);
    setConfirmationTarget(null);
  };

  const dismissCloseToRightConfirm = (): void => {
    setCloseToRightConfirm(false);
    setConfirmationTarget(null);
  };

  const confirmClose = (): void => {
    removeConnection(target.id);
    dismissCloseConfirm();
  };

  const confirmCloseOthers = (): void => {
    connections.forEach((conn) => {
      if (conn.id !== target.id && !conn.pinned) {
        removeConnection(conn.id);
      }
    });
    dismissCloseOthersConfirm();
  };

  const confirmCloseToRight = (): void => {
    const idx = connections.findIndex((conn) => conn.id === target.id);
    if (idx > -1) {
      connections.slice(idx + 1).forEach((conn) => {
        if (!conn.pinned) {
          removeConnection(conn.id);
        }
      });
    }
    dismissCloseToRightConfirm();
  };

  const handleRenameConfirm = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed) {
      if (renameTarget) updateTitle(renameTarget.id, trimmed);
    }
    setRenameTarget(null);
  };

  const handleTogglePin = (): void => {
    togglePin(target.id);
    onClose();
  };

  const canDuplicate = Boolean(
    target.profileId && getSftpPaneSource(target, 'remote') === 'remote',
  );

  const handleDuplicate = (): void => {
    if (!canDuplicate || !target.profileId) {
      onClose();
      return;
    }
    const profile = getProfile(target.profileId) as ConnectionProfile | undefined;
    if (profile) {
      const summary = {
        sessionId: target.sessionId ?? profile.id,
        title: profile.name,
        host: profile.host,
        port: profile.port,
        username: profile.username,
      };
      addConnection(summary, target.connection, profile.id, {
        insertAfterId: target.id,
        pinned: target.pinned,
      });
    }
    onClose();
  };

  return createPortal(
    <>
      {open && connection && (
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
            aria-label={target.title}
            className="fixed z-[1700] max-h-[calc(100vh-1rem)] w-fit min-w-52 max-w-[calc(100vw-1rem)] overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
            style={position}
            {...navigation}
          >
        <MenuItem onClick={handleTogglePin}>
          {target.pinned ? t('sftp.tab.unpin') : t('sftp.tab.pin')}
        </MenuItem>
        <Separator className="my-0.5" />
        <MenuItem
          onClick={() => {
            setRenameTarget(target);
            onClose();
          }}
        >
          {t('common.rename')}
        </MenuItem>
        <MenuItem onClick={handleDuplicate} disabled={!canDuplicate}>
          {t('common.duplicate')}
        </MenuItem>
        <Separator className="my-0.5" />
        <MenuItem
          onClick={handleClose}
          shortcut={target.id === activeConnectionId && closeBinding ? getShortcutKeys(closeBinding, platform).join('+') : undefined}
        >
          {t('common.close')}
        </MenuItem>
        <MenuItem onClick={handleCloseOthers} disabled={closeOthersCount === 0}>
          {t('sftp.tab.closeOthers')}
        </MenuItem>
        <MenuItem onClick={handleCloseToRight} disabled={closeToRightCount === 0}>
          {t('sftp.tab.closeToRight')}
        </MenuItem>
          </div>
        </>
      )}
      <PromptDialog
        open={!!renameTarget}
        onClose={() => setRenameTarget(null)}
        onConfirm={handleRenameConfirm}
        title={t('common.rename')}
        label={t('common.name')}
        confirmText={t('common.save')}
        defaultValue={renameTarget?.title ?? ''}
      />
      <ConfirmationDialog
        open={closeConfirm}
        onOpenChange={(nextOpen) => { if (!nextOpen) dismissCloseConfirm(); }}
        title={t('sftp.tab.closeConfirmTitle')}
        description={closeTransferCount > 0
          ? t('sftp.tab.closeTransferWarning', { title: target.title, count: closeTransferCount })
          : t('sftp.tab.closeConfirmMessage', { title: target.title })}
        confirmLabel={t('common.close')}
        confirmVariant="destructive"
        onConfirm={confirmClose}
      />
      <ConfirmationDialog
        open={closeOthersConfirm}
        onOpenChange={(nextOpen) => { if (!nextOpen) dismissCloseOthersConfirm(); }}
        title={t('sftp.tab.closeOthersConfirmTitle')}
        description={closeOthersTransferCount > 0
          ? t('sftp.tab.closeManyTransferWarning', {
              tabs: closeOthersCount,
              count: closeOthersTransferCount,
            })
          : t('sftp.tab.closeOthersConfirmMessage', { count: closeOthersCount })}
        confirmLabel={t('common.close')}
        confirmVariant="destructive"
        onConfirm={confirmCloseOthers}
      />
      <ConfirmationDialog
        open={closeToRightConfirm}
        onOpenChange={(nextOpen) => { if (!nextOpen) dismissCloseToRightConfirm(); }}
        title={t('sftp.tab.closeToRightConfirmTitle')}
        description={closeToRightTransferCount > 0
          ? t('sftp.tab.closeManyTransferWarning', {
              tabs: closeToRightCount,
              count: closeToRightTransferCount,
            })
          : t('sftp.tab.closeToRightConfirmMessage', { count: closeToRightCount })}
        confirmLabel={t('common.close')}
        confirmVariant="destructive"
        onConfirm={confirmCloseToRight}
      />
    </>,
    document.body,
  );
};
