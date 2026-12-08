import React from 'react';
import { FolderUpIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { SftpSide } from '@/stores/sftpStore';
import { resolveSftpColumnLayout } from './sftp-columns';

export interface SftpParentRowProps {
  side: SftpSide;
  listWidth?: number;
  batchMode: boolean;
  onParentDirectory: () => void;
  onBlankContextMenu?: (e: React.MouseEvent) => void;
}

export const SftpParentRow: React.FC<SftpParentRowProps> = ({
  side,
  listWidth,
  batchMode,
  onParentDirectory,
  onBlankContextMenu,
}) => {
  const layout = resolveSftpColumnLayout(side, listWidth);

  const handleDoubleClick = (e: React.MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    onParentDirectory();
  };

  const handleContextMenu = (e: React.MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    onBlankContextMenu?.(e);
  };

  const cellClass = 'flex h-full items-center border-b border-app-border/50 transition-colors group-hover:bg-accent';

  return (
    <div
      onDoubleClick={handleDoubleClick}
      onContextMenu={handleContextMenu}
      className="group grid h-full cursor-default select-none items-center px-2 text-xs"
      style={{ gridTemplateColumns: layout.gridTemplateColumns }}
      data-testid="sftp-parent-row"
    >
      <div data-sftp-file-cell className={cn(cellClass, 'min-w-0 gap-1 -ml-2 pr-2 pl-2 text-app-text')}>
        {batchMode && <div className="h-3.5 w-3.5 shrink-0" />}
        <FolderUpIcon className="h-4 w-4 shrink-0 text-app-primary" />
        <span className="truncate text-[13px] font-medium">..</span>
      </div>
      <div data-sftp-file-cell className={cellClass} />
      <div data-sftp-file-cell className={cn(cellClass, !layout.showKind && '-mr-2')} />
      {layout.showKind && (
        <div data-sftp-file-cell className={cn(cellClass, !layout.showOwnerGroup && '-mr-2')} />
      )}
      {layout.showOwnerGroup && (
        <>
          <div data-sftp-file-cell className={cellClass} />
          <div data-sftp-file-cell className={cn(cellClass, '-mr-2')} />
        </>
      )}
    </div>
  );
};
