import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useDraggable, useDroppable } from '@dnd-kit/core';
import { FolderIcon, LinkIcon, FileIcon as LucideFileIcon } from 'lucide-react';
import { cn, formatBytes, formatDate } from '@/lib/utils';
import { elideMiddle, measureTextWidth } from '@/lib/elide-middle';
import { useI18n } from '@/hooks/useI18n';
import { Checkbox } from '@/components/ui/checkbox';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { RemoteFileKind } from '@/types';
import type { SftpResolvedOwners, SftpSide } from '@/stores/sftpStore';
import type { FileEntry } from './utils';
import {
  formatGroup,
  formatOwner,
  formatPermissionSymbolic,
  isRemoteEntry,
} from './utils';
import { resolveSftpColumnLayout } from './sftp-columns';
import type { SftpDndPayload } from './sftp-dnd-context';

export interface SftpFileListRowProps {
  entry: FileEntry;
  filterQuery?: string;
  side: SftpSide;
  presentationSide?: SftpSide;
  selected: boolean;
  batchMode: boolean;
  listWidth?: number;
  nameMaxWidth?: number;
  nameFont?: string;
  fontRevision?: number;
  resolvedOwners?: SftpResolvedOwners;
  isDropTarget?: boolean;
  selectedEntries: FileEntry[];
  onSelect: (entry: FileEntry, e: React.MouseEvent) => void;
  onDoubleClick: (entry: FileEntry) => void;
  onContextMenu: (entry: FileEntry, e: React.MouseEvent) => void;
}

export const FileIcon: React.FC<{ kind: RemoteFileKind; selected?: boolean }> = ({ kind, selected }) => {
  if (kind === 'directory') {
    return <FolderIcon className="h-4 w-4 shrink-0 text-app-primary" />;
  }
  if (kind === 'symlink') {
    return <LinkIcon className="h-4 w-4 shrink-0 text-app-primary" />;
  }
  return <LucideFileIcon className={cn('h-4 w-4 shrink-0', selected ? 'text-app-primary' : 'text-app-text-soft')} />;
};

// Split a file name into stem + extension so the extension can stay pinned
// visible while only the stem truncates (like Finder/Explorer file lists).
// Dotfiles (".gitignore"), names ending with a dot, and overly long
// "extensions" are treated as having none.
function splitFileName(
  name: string,
  kind: RemoteFileKind,
): { stem: string; extension: string } {
  if (kind === 'directory') return { stem: name, extension: '' };
  const dotIndex = name.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === name.length - 1) {
    return { stem: name, extension: '' };
  }
  const extension = name.slice(dotIndex);
  if (extension.length > 10) return { stem: name, extension: '' };
  return { stem: name.slice(0, dotIndex), extension };
}

function getKindLabel(
  kind: RemoteFileKind,
  t: ReturnType<typeof useI18n>['t'],
): string {
  switch (kind) {
    case 'directory':
      return t('sftp.kind.directory');
    case 'file':
      return t('sftp.kind.file');
    case 'symlink':
      return t('sftp.kind.symlink');
    case 'other':
    default:
      return t('sftp.kind.other');
  }
}

export const SftpFileListRow = React.memo(function SftpFileListRow({
  entry,
  filterQuery = '',
  side,
  presentationSide = side,
  selected,
  batchMode,
  listWidth,
  nameMaxWidth,
  nameFont,
  fontRevision = 0,
  resolvedOwners,
  isDropTarget = false,
  selectedEntries,
  onSelect,
  onDoubleClick,
  onContextMenu,
}: SftpFileListRowProps) {
  const { t } = useI18n();
  const { stem: nameStem, extension: nameExtension } = splitFileName(
    entry.name,
    entry.kind,
  );
  const containerRef = useRef<HTMLSpanElement>(null);
  const fileNameRef = useRef<HTMLSpanElement>(null);
  const fontRef = useRef('');
  const [measuredDisplayStem, setMeasuredDisplayStem] = useState(nameStem);
  const [measuredTruncated, setMeasuredTruncated] = useState(false);

  // Fast path: when the parent list supplies the shared column width and font,
  // compute truncation purely via cached canvas metrics without any per-row
  // DOM reads (getComputedStyle / clientWidth) or follow-up setState renders.
  const precomputedElision = useMemo(() => {
    void fontRevision;
    if (nameMaxWidth === undefined || !nameFont) return null;
    const extensionWidth = nameExtension ? measureTextWidth(nameExtension, nameFont) : 0;
    const fullWidth = measureTextWidth(nameStem, nameFont);
    if (fullWidth === null || extensionWidth === null) return null;
    const measure = (s: string): number => measureTextWidth(s, nameFont) ?? 0;
    const maxStemWidth = nameMaxWidth - extensionWidth - 1;
    const truncated = fullWidth > maxStemWidth;
    const stem = truncated ? elideMiddle(nameStem, maxStemWidth, measure) : nameStem;
    return { stem, truncated };
  }, [fontRevision, nameExtension, nameFont, nameMaxWidth, nameStem]);

  const displayStem = precomputedElision ? precomputedElision.stem : measuredDisplayStem;
  const isFileNameTruncated = precomputedElision ? precomputedElision.truncated : measuredTruncated;

  const query = filterQuery.trim().toLowerCase();
  const matches: Array<{ start: number; end: number }> = [];
  if (query) {
    const name = entry.name.toLowerCase();
    let start = name.indexOf(query);
    while (start !== -1) {
      matches.push({ start, end: start + query.length });
      start = name.indexOf(query, start + query.length);
    }
  }
  const highlightSlice = (text: string, offset: number): React.ReactNode => {
    const nodes: React.ReactNode[] = [];
    let cursor = 0;
    for (const match of matches) {
      const start = Math.max(0, match.start - offset);
      const end = Math.min(text.length, match.end - offset);
      if (start >= end) continue;
      nodes.push(text.slice(cursor, start));
      nodes.push(
        <mark key={match.start} className="rounded-[2px] bg-app-warning/30 text-inherit">
          {text.slice(start, end)}
        </mark>,
      );
      cursor = end;
    }
    nodes.push(text.slice(cursor));
    return nodes;
  };
  const renderStem = (): React.ReactNode => {
    if (displayStem === nameStem) return highlightSlice(displayStem, 0);
    const characters = Array.from(displayStem);
    const headLength = Math.ceil((characters.length - 1) / 2);
    const head = characters.slice(0, headLength).join('');
    const tail = characters.slice(headLength + 1).join('');
    return <>{highlightSlice(head, 0)}…{highlightSlice(tail, nameStem.length - tail.length)}</>;
  };

  const updateFileNameDisplay = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    // The font string only changes with theme/density switches, so reuse the
    // list-provided font or cache the computed style locally instead of
    // forcing a style recalculation on every resize callback.
    let font = nameFont || fontRef.current;
    if (!font) {
      const style = window.getComputedStyle(container);
      font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      fontRef.current = font;
    }
    const extensionWidth = nameExtension ? measureTextWidth(nameExtension, font) : 0;
    const fullWidth = measureTextWidth(nameStem, font);
    if (fullWidth === null || extensionWidth === null) {
      // Canvas measurement unavailable (e.g. jsdom): plain CSS truncation.
      setMeasuredDisplayStem(nameStem);
      const element = fileNameRef.current;
      if (element) {
        const nextIsTruncated = element.scrollWidth > element.clientWidth;
        setMeasuredTruncated((current) =>
          current === nextIsTruncated ? current : nextIsTruncated,
        );
      }
      return;
    }
    // Canvas is available past this point; the fallback only narrows the type.
    const measure = (s: string): number => measureTextWidth(s, font) ?? 0;
    // 1px safety margin: canvas metrics can differ from real DOM layout by
    // subpixel amounts, which would otherwise add a second, CSS ellipsis.
    const maxStemWidth = container.clientWidth - extensionWidth - 1;
    const nextIsTruncated = fullWidth > maxStemWidth;
    const nextDisplayStem = nextIsTruncated
      ? elideMiddle(nameStem, maxStemWidth, measure)
      : nameStem;
    setMeasuredDisplayStem((current) =>
      current === nextDisplayStem ? current : nextDisplayStem,
    );
    setMeasuredTruncated((current) =>
      current === nextIsTruncated ? current : nextIsTruncated,
    );
  }, [nameFont, nameStem, nameExtension]);

  useLayoutEffect(() => {
    if (precomputedElision !== null) return;
    updateFileNameDisplay();
    if (listWidth !== undefined) return;
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(updateFileNameDisplay);
    observer.observe(element);
    return () => observer.disconnect();
  }, [batchMode, listWidth, precomputedElision, updateFileNameDisplay]);

  // Web fonts may load after the first measurement; re-measure once they are
  // ready so elision is computed against the real font metrics (only in the
  // standalone fallback path; list-level elision observes fonts once).
  useEffect(() => {
    if (precomputedElision !== null) return;
    const fonts = typeof document === 'undefined' ? undefined : document.fonts;
    if (!fonts || fonts.status === 'loaded') return;
    let cancelled = false;
    void fonts.ready.then(() => {
      if (!cancelled) updateFileNameDisplay();
    });
    return () => {
      cancelled = true;
    };
  }, [precomputedElision, updateFileNameDisplay]);

  const dragPayload: SftpDndPayload = useMemo(() => {
    const entries = selected ? selectedEntries : [entry];
    return { side, entries };
  }, [selected, selectedEntries, entry, side]);

  const { attributes, listeners, setNodeRef: setDragRef, isDragging } = useDraggable({
    id: `sftp-row-${side}-${entry.path}`,
    data: dragPayload,
    disabled: false,
    // The file list handles keyboard navigation. Rows only need pointer drag.
    attributes: { tabIndex: -1 },
  });

  const { setNodeRef: setDropRef } = useDroppable({
    id: `sftp-dir-${side}-${entry.path}`,
    data: { side, targetPath: entry.path },
    disabled: entry.kind !== 'directory',
  });

  const setNodeRef = useCallback(
    (node: HTMLDivElement | null) => {
      setDragRef(node);
      if (entry.kind === 'directory') {
        setDropRef(node);
      }
    },
    [entry.kind, setDragRef, setDropRef],
  );
  const showDirectoryDropHighlight = isDropTarget;

  const handleClick = (e: React.MouseEvent): void => {
    e.preventDefault();
    // On the second click of a double-click sequence (detail=2), skip the
    // single-click action and let handleDoubleClick take over. This prevents
    // onSelect from firing twice before onDoubleClick.
    if (e.detail === 2) {
      return;
    }
    onSelect(entry, e);
  };

  const handleDoubleClick = (e: React.MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    onDoubleClick(entry);
  };

  const handleContextMenu = (e: React.MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    onContextMenu(entry, e);
  };

  const remote = isRemoteEntry(entry);
  const layout = resolveSftpColumnLayout(presentationSide, listWidth);
  const permissionText = remote
    ? formatPermissionSymbolic(entry.permissions, entry.kind)
    : undefined;
  const mutedTextClass = selected ? 'text-app-primary' : 'text-app-text-soft';
  const cellStateClass = cn(
    'border-b border-app-border/50 transition-colors',
    // Paint over the preceding divider with the same composited color as the
    // selected bottom border, without adding height or doubling shared borders.
    showDirectoryDropHighlight
      ? 'bg-app-primary/15'
      : selected
        ? 'bg-app-primary/10 shadow-[0_-1px_0_color-mix(in_srgb,var(--app-border)_50%,transparent),0_-1px_0_color-mix(in_srgb,var(--app-primary)_10%,var(--app-surface))]'
        : 'group-hover:bg-accent',
  );

  return (
    <div
      ref={setNodeRef}
      data-drop-target={showDirectoryDropHighlight ? 'true' : undefined}
      {...attributes}
      {...listeners}
      onMouseDownCapture={(e) => {
        // Tauri's WebView (WebKit) starts a native mouse-drag autoscroll when a
        // drag gesture crosses a scrollable edge — this is what makes the source
        // list scroll horizontally during a cross-pane drag. The drag itself is
        // driven by dnd-kit via pointer events, so cancelling the mouse gesture
        // here (and restoring the focus preventDefault would otherwise swallow)
        // suppresses that autoscroll without affecting click, drag, or focus.
        if (e.button === 0) {
          e.preventDefault();
          e.currentTarget.closest<HTMLElement>('[role="listbox"]')?.focus({ preventScroll: true, focusVisible: false });
        }
      }}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onContextMenu={handleContextMenu}
      className={cn(
        'group grid h-full cursor-default select-none items-center px-2 text-xs',
        isDragging && 'opacity-50',
        showDirectoryDropHighlight && 'ring-1 ring-inset ring-app-primary',
      )}
      style={{ gridTemplateColumns: layout.gridTemplateColumns }}
    >
      <div
        data-sftp-file-cell
        className={cn(
          'flex h-full min-w-0 items-center gap-1 -ml-2 pr-2 pl-2',
          cellStateClass,
          selected ? 'text-app-primary' : 'text-app-text',
        )}
      >
        {batchMode && (
          <Checkbox checked={selected} className="h-3.5 w-3.5 shrink-0" />
        )}
        <FileIcon kind={entry.kind} selected={selected} />
        {/* flex-1 keeps this box at full available width even after the stem
            is elided, so the ResizeObserver on the name container still sees
            real layout width changes instead of the shrunken content width. */}
        <div className="flex min-w-0 flex-1 flex-col justify-center leading-tight">
          <Tooltip disabled={!isFileNameTruncated}>
            <TooltipTrigger
              render={
                <span
                  ref={containerRef}
                  className="flex min-w-0 text-[13px] font-medium"
                  onMouseEnter={precomputedElision === null ? updateFileNameDisplay : undefined}
                />
              }
            >
              <span ref={fileNameRef} className="truncate">
                {renderStem()}
              </span>
              {nameExtension && <span className="shrink-0">{highlightSlice(nameExtension, nameStem.length)}</span>}
            </TooltipTrigger>
            <TooltipContent className="break-all">{highlightSlice(entry.name, 0)}</TooltipContent>
          </Tooltip>
          {permissionText && (
            <span className={cn('truncate font-mono text-[11px]', mutedTextClass)}>
              {permissionText}
            </span>
          )}
        </div>
      </div>

      <div data-sftp-file-cell className={cn('flex h-full items-center truncate pr-2 tabular-nums', cellStateClass, mutedTextClass)}>
        {entry.modifiedAt ? formatDate(entry.modifiedAt) : '--'}
      </div>

      <div
        data-sftp-file-cell
        className={cn(
          'flex h-full items-center justify-end truncate pr-3 text-right tabular-nums',
          !layout.showKind && '-mr-2',
          cellStateClass,
          mutedTextClass,
        )}
      >
        {entry.kind === 'directory' ? '--' : formatBytes(entry.size)}
      </div>

      {layout.showKind && (
        <div
          data-sftp-file-cell
          className={cn(
            'flex h-full items-center truncate pr-2',
            !layout.showOwnerGroup && '-mr-2',
            cellStateClass,
            mutedTextClass,
          )}
        >
          {getKindLabel(entry.kind, t)}
        </div>
      )}

      {layout.showOwnerGroup && (
        <>
          <div data-sftp-file-cell className={cn('flex h-full items-center truncate pr-2 font-mono', cellStateClass, mutedTextClass)}>
            {remote
              ? formatOwner(
                  entry.ownerName === undefined && entry.ownerUid !== undefined && resolvedOwners?.ownerNames[entry.ownerUid]
                    ? { ...entry, ownerName: resolvedOwners.ownerNames[entry.ownerUid] }
                    : entry,
                )
              : '--'}
          </div>
          <div data-sftp-file-cell className={cn('flex h-full items-center truncate -mr-2 pr-2 font-mono', cellStateClass, mutedTextClass)}>
            {remote
              ? formatGroup(
                  entry.groupName === undefined && entry.groupGid !== undefined && resolvedOwners?.groupNames[entry.groupGid]
                    ? { ...entry, groupName: resolvedOwners.groupNames[entry.groupGid] }
                    : entry,
                )
              : '--'}
          </div>
        </>
      )}
    </div>
  );
});
