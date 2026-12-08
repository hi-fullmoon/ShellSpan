import React from 'react';
import { cn } from '@/lib/utils';
import { useI18n } from '@/hooks/useI18n';
import { resolveSftpColumnLayout } from './sftp-columns';

export type SftpFileListSortColumn = 'name' | 'modifiedAt' | 'size' | 'kind';
export type SftpFileListSortDirection = 'asc' | 'desc' | 'default';

export interface SftpFileListHeaderProps {
  side: 'local' | 'remote';
  listWidth?: number;
  sortColumn: SftpFileListSortColumn;
  sortDirection: SftpFileListSortDirection;
  onSort: (column: SftpFileListSortColumn) => void;
}

interface HeaderColumn {
  key: SftpFileListSortColumn | 'owner' | 'group';
  label: string;
  sortable?: SftpFileListSortColumn;
  alignRight?: boolean;
}

const SortIcon: React.FC<{ direction: 'asc' | 'desc' }> = ({
  direction,
}) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    className={cn(
      'h-3 w-3 shrink-0 opacity-60',
      direction === 'desc' && 'rotate-180',
    )}
  >
    <path d="M18 15l-6-6-6 6" />
  </svg>
);

export const SftpFileListHeader: React.FC<SftpFileListHeaderProps> = ({
  side,
  listWidth,
  sortColumn,
  sortDirection,
  onSort,
}) => {
  const { t } = useI18n();
  const layout = resolveSftpColumnLayout(side, listWidth);

  const columns: HeaderColumn[] = [
    {
      key: 'name',
      label: t('sftp.columns.name'),
      sortable: 'name',
    },
    {
      key: 'modifiedAt',
      label: t('sftp.columns.dateModified'),
      sortable: 'modifiedAt',
    },
    { key: 'size', label: t('sftp.columns.size'), sortable: 'size', alignRight: true },
  ];

  if (layout.showKind) {
    columns.push({ key: 'kind', label: t('sftp.columns.type'), sortable: 'kind' });
  }

  if (layout.showOwnerGroup) {
    columns.push(
      { key: 'owner', label: t('sftp.columns.owner') },
      { key: 'group', label: t('sftp.columns.group') },
    );
  }

  return (
    <div
      className="grid h-8 shrink-0 items-center px-2 text-[11px] font-semibold uppercase tracking-wide"
      style={{ gridTemplateColumns: layout.gridTemplateColumns }}
    >
      {columns.map((column) => {
        const isSorted = column.sortable === sortColumn;
        const isActiveSort = isSorted && sortDirection !== 'default';
        return (
          <button
            key={column.key}
            onClick={() => column.sortable && onSort(column.sortable)}
            disabled={!column.sortable}
            aria-pressed={column.sortable ? isActiveSort : undefined}
            className={cn(
              'flex h-full cursor-default items-center gap-1 truncate border-b border-app-border/50 bg-app-bg pr-2 text-left text-muted-foreground first:-ml-2 first:pl-2 last:-mr-2',
              column.alignRight && 'justify-end pr-3 text-right',
              column.sortable && 'hover:text-app-text',
              isActiveSort && 'text-app-text',
            )}
          >
            <span className="truncate">{column.label}</span>
            {isSorted && sortDirection !== 'default' && (
              <span data-testid={`sort-icon-${column.sortable}`}>
                <SortIcon direction={sortDirection} />
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};
