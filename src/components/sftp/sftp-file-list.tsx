import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useDndContext } from '@dnd-kit/core';
import { useVirtualizer } from '@tanstack/react-virtual';
import { cn } from '@/lib/utils';
import { useI18n } from '@/hooks/useI18n';
import type { SftpResolvedOwners, SftpSide } from '@/stores/sftpStore';
import type { FileEntry } from './utils';
import { Button } from '@/components/ui/button';
import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import {
  SftpFileListHeader,
  type SftpFileListSortColumn,
  type SftpFileListSortDirection,
} from './sftp-file-list-header';
import { resolveSftpColumnLayout } from './sftp-columns';
import type { SftpDndDropData, SftpDndPayload } from './sftp-dnd-context';
import { SftpParentRow } from './sftp-parent-row';
import { SftpFileListRow } from './sftp-file-list-row';
import { isPortableRootPath, isPosixRootPath } from '@/lib/path-utils';

const EMPTY_SELECTED_ENTRIES: FileEntry[] = [];
const entryNameCollator = typeof Intl !== 'undefined' ? new Intl.Collator(undefined) : null;

function compareText(a: string, b: string): number {
  return entryNameCollator ? entryNameCollator.compare(a, b) : a.localeCompare(b);
}

export interface SftpFileListProps {
  entries: FileEntry[];
  /** When true, `entries` have already been filtered by `filterQuery`. */
  entriesPreFiltered?: boolean;
  resolvedOwners?: SftpResolvedOwners;
  side: SftpSide;
  localMode?: boolean;
  selectedPaths: ReadonlySet<string>;
  revealRequest?: { path: string };
  filterQuery: string;
  batchMode: boolean;
  currentPath?: string;
  onSelect: (paths: Set<string>) => void;
  onDoubleClick: (entry: FileEntry) => void;
  onContextMenu: (entry: FileEntry, e: React.MouseEvent) => void;
  onBlankContextMenu?: (e: React.MouseEvent) => void;
  onParentDirectory?: () => void;
  onClearFilter?: () => void;
  onRenameEntry?: (entry: FileEntry) => void;
  onDeleteEntries?: (entries: FileEntry[]) => void;
  onVisibleFilesChange?: (files: FileEntry[]) => void;
}

function isRootPath(currentPath: string | undefined, isLocal: boolean): boolean {
  return isLocal ? isPortableRootPath(currentPath) : isPosixRootPath(currentPath);
}

function compareEntries(
  a: FileEntry,
  b: FileEntry,
  column: SftpFileListSortColumn,
  direction: 'asc' | 'desc',
): number {
  // Keep directories first for name sorting. Kind sorting must honor the
  // selected direction so ascending and descending produce distinct orders.
  if (column === 'name') {
    if (a.kind === 'directory' && b.kind !== 'directory') return -1;
    if (a.kind !== 'directory' && b.kind === 'directory') return 1;
  }

  let comparison = 0;
  switch (column) {
    case 'name':
      comparison = compareText(a.name, b.name);
      break;
    case 'modifiedAt': {
      const ma = a.modifiedAt ?? 0;
      const mb = b.modifiedAt ?? 0;
      comparison = ma - mb;
      break;
    }
    case 'size': {
      const sa = a.size ?? 0;
      const sb = b.size ?? 0;
      comparison = sa - sb;
      break;
    }
    case 'kind':
      comparison = compareText(a.kind, b.kind);
      break;
  }

  return direction === 'asc' ? comparison : -comparison;
}

export const SftpFileList: React.FC<SftpFileListProps> = ({
  entries,
  entriesPreFiltered = false,
  resolvedOwners,
  side,
  localMode,
  selectedPaths,
  revealRequest,
  filterQuery,
  batchMode,
  currentPath,
  onSelect,
  onDoubleClick,
  onContextMenu,
  onBlankContextMenu,
  onParentDirectory,
  onClearFilter,
  onRenameEntry,
  onDeleteEntries,
  onVisibleFilesChange,
}) => {
  const { t } = useI18n();
  const isLocal = localMode ?? side === 'local';
  const presentationSide: SftpSide = isLocal ? 'local' : 'remote';
  const { active: activeDnd, over: overDnd } = useDndContext();
  const activeDrag = activeDnd?.data.current as SftpDndPayload | undefined;
  const overDropData = overDnd?.data.current as SftpDndDropData | undefined;
  const activeDropDirectoryPath =
    activeDrag && activeDrag.side !== side && overDropData?.side === side
      ? overDropData.targetPath
      : undefined;
  const parentRef = useRef<HTMLDivElement>(null);
  const headerViewportRef = useRef<HTMLDivElement>(null);
  const fontProbeRef = useRef<HTMLSpanElement>(null);
  const listId = useId();
  const [sortColumn, setSortColumn] = useState<SftpFileListSortColumn>('name');
  const [sortDirection, setSortDirection] = useState<SftpFileListSortDirection>('default');
  const [listWidth, setListWidth] = useState<number | undefined>(undefined);
  const [nameFont, setNameFont] = useState<string | undefined>(undefined);
  const [fontRevision, setFontRevision] = useState(0);
  const lastSelectedIndexRef = useRef<number | undefined>(undefined);
  const [focusedPath, setFocusedPath] = useState<string | null | undefined>(undefined);
  const selectedPathsRef = useRef(selectedPaths);
  selectedPathsRef.current = selectedPaths;

  // Shift-range selection is anchored to an index into the current listing;
  // drop the anchor whenever the directory, filter, or sort order reshapes that listing.
  useEffect(() => {
    lastSelectedIndexRef.current = undefined;
  }, [currentPath, filterQuery, sortColumn, sortDirection]);

  // Start keyboard navigation afresh when the user changes the listing.
  useEffect(() => {
    setFocusedPath(undefined);
  }, [currentPath, filterQuery, sortColumn, sortDirection]);

  const filteredEntries = useMemo(() => {
    if (entriesPreFiltered) return entries;
    const query = filterQuery.trim().toLowerCase();
    if (!query) return entries;
    return entries.filter((entry) => entry.name.toLowerCase().includes(query));
  }, [entries, entriesPreFiltered, filterQuery]);

  const sortedEntries = useMemo(() => {
    if (sortDirection === 'default') {
      return [...filteredEntries].sort((a, b) => compareEntries(a, b, 'name', 'asc'));
    }
    return [...filteredEntries].sort((a, b) => compareEntries(a, b, sortColumn, sortDirection));
  }, [filteredEntries, sortColumn, sortDirection]);

  useEffect(() => {
    if (!onVisibleFilesChange) return;
    onVisibleFilesChange(sortedEntries.filter((entry) => entry.kind === 'file'));
  }, [onVisibleFilesChange, sortedEntries]);

  const showParent = useMemo(() => !isRootPath(currentPath, isLocal), [currentPath, isLocal]);
  const displayCount = showParent ? sortedEntries.length + 1 : sortedEntries.length;

  const columnLayout = resolveSftpColumnLayout(presentationSide, listWidth);
  // Compute the file-name column budget once at the list level so virtualized
  // rows never perform per-row getComputedStyle / clientWidth reflows while
  // scrolling. Falls back to per-row DOM measurement when listWidth is 0/unset.
  const nameMaxWidth = useMemo(() => {
    if (listWidth === undefined || listWidth <= 0) return undefined;
    const fixedTracksWidth = 148 + 88 + 96 + (columnLayout.showOwnerGroup ? 176 : 0);
    const firstColumnWidth = Math.max(300, listWidth - 16 - fixedTracksWidth);
    const chromeWidth = 8 + 20 + (batchMode ? 18 : 0) + 2;
    return Math.max(0, firstColumnWidth - chromeWidth);
  }, [batchMode, columnLayout.showOwnerGroup, listWidth]);

  useEffect(() => {
    const probe = fontProbeRef.current;
    if (!probe || typeof window === 'undefined') return;
    const readFont = (): void => {
      const style = window.getComputedStyle(probe);
      const nextFont = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      setNameFont((current) => (current === nextFont ? current : nextFont));
    };
    readFont();
    const fonts = typeof document === 'undefined' ? undefined : document.fonts;
    if (!fonts || fonts.status === 'loaded') return;
    let cancelled = false;
    void fonts.ready.then(() => {
      if (cancelled) return;
      readFont();
      setFontRevision((value) => value + 1);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const virtualizer = useVirtualizer({
    count: displayCount,
    getScrollElement: () => parentRef.current,
    estimateSize: () => columnLayout.rowHeight,
    overscan: 8,
  });

  useEffect(() => {
    virtualizer.measure?.();
  }, [columnLayout.rowHeight, virtualizer]);

  const contentHeight = displayCount === 0 ? 0 : virtualizer.getTotalSize() + (batchMode ? 56 : 0);

  // Reset vertical scroll position when entering another directory so the new
  // listing starts at the top (before any revealRequest scrolls to a target).
  useEffect(() => {
    const viewport = parentRef.current;
    if (!viewport) return;
    if (viewport.scrollTop !== 0) {
      viewport.scrollTop = 0;
    }
  }, [currentPath]);

  // Re-sync Base UI ScrollArea thumb/hidden state on the next animation frame
  // after content height changes, covering WKWebView cases where ResizeObserver
  // fires before overflow scrollHeight settles.
  useEffect(() => {
    const viewport = parentRef.current;
    if (!viewport) return;
    const frameId = requestAnimationFrame(() => {
      viewport.dispatchEvent(new Event('scroll'));
    });
    return () => cancelAnimationFrame(frameId);
  }, [contentHeight, currentPath]);

  useEffect(() => {
    const contentViewport = parentRef.current;
    const headerViewport = headerViewportRef.current;
    if (!contentViewport || !headerViewport) return;

    const syncHeaderScroll = (): void => {
      if (headerViewport.scrollLeft !== contentViewport.scrollLeft) {
        headerViewport.scrollLeft = contentViewport.scrollLeft;
      }
    };
    // Tabbing to an offscreen sort button can scroll the header independently.
    const syncContentScroll = (): void => {
      if (contentViewport.scrollLeft !== headerViewport.scrollLeft) {
        contentViewport.scrollLeft = headerViewport.scrollLeft;
      }
    };

    syncHeaderScroll();
    contentViewport.addEventListener('scroll', syncHeaderScroll, { passive: true });
    headerViewport.addEventListener('scroll', syncContentScroll, { passive: true });
    return () => {
      contentViewport.removeEventListener('scroll', syncHeaderScroll);
      headerViewport.removeEventListener('scroll', syncContentScroll);
    };
  }, []);

  // Share a single ResizeObserver at the list viewport level instead of
  // mounting one observer per virtualized row during fast scrolling.
  useEffect(() => {
    const viewport = parentRef.current;
    if (!viewport) return;
    const updateWidth = (): void => {
      const next = viewport.clientWidth;
      setListWidth((current) => (current === next ? current : next));
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  const entryLookup = useMemo(() => {
    const lookup = new Map<string, { entry: FileEntry; index: number }>();
    sortedEntries.forEach((entry, index) => {
      lookup.set(entry.path, { entry, index });
    });
    return lookup;
  }, [sortedEntries]);

  const focusedEntry = typeof focusedPath === 'string' ? entryLookup.get(focusedPath) : undefined;
  const focusedIndex = focusedEntry ? focusedEntry.index + Number(showParent)
    : showParent && focusedPath === null ? 0 : undefined;

  const handledReveal = useRef<SftpFileListProps['revealRequest']>(undefined);
  useEffect(() => {
    if (!revealRequest || revealRequest === handledReveal.current || !selectedPaths.has(revealRequest.path)) return;
    const entry = entryLookup.get(revealRequest.path);
    if (!entry) return;
    handledReveal.current = revealRequest;
    virtualizer.scrollToIndex(entry.index + (showParent ? 1 : 0), { align: 'auto' });
  }, [entryLookup, revealRequest, selectedPaths, showParent, virtualizer]);

  // Selection is normally much smaller than a directory listing. Resolve and
  // order only the selected entries instead of scanning every entry on each
  // click, and reuse the same lookup for shift-click anchors.
  const selectedEntries = useMemo(() => {
    const matches: Array<{ entry: FileEntry; index: number }> = [];
    selectedPaths.forEach((path) => {
      const match = entryLookup.get(path);
      if (match) matches.push(match);
    });
    matches.sort((left, right) => left.index - right.index);
    return matches.map((match) => match.entry);
  }, [entryLookup, selectedPaths]);

  const handleSort = useCallback((column: SftpFileListSortColumn): void => {
    setSortColumn((current) => {
      if (current === column) {
        setSortDirection((dir) => {
          if (dir === 'asc') return 'desc';
          if (dir === 'desc') return 'default';
          return 'asc';
        });
        return current;
      }
      setSortDirection('asc');
      return column;
    });
  }, []);

  const handleSelect = useCallback(
    (entry: FileEntry, e: { shiftKey: boolean; metaKey?: boolean; ctrlKey?: boolean }): void => {
      const index = entryLookup.get(entry.path)?.index;
      if (index === undefined) return;
      const isShift = e.shiftKey;
      const isModifier = Boolean(e.metaKey || e.ctrlKey);

      if (batchMode) {
        if (isShift && lastSelectedIndexRef.current !== undefined) {
          const start = Math.min(lastSelectedIndexRef.current, index);
          const end = Math.max(lastSelectedIndexRef.current, index);
          const range = sortedEntries.slice(start, end + 1);
          const next = new Set(selectedPathsRef.current);
          range.forEach((item) => next.add(item.path));
          onSelect(next);
          return;
        }

        const next = new Set(selectedPathsRef.current);
        if (next.has(entry.path)) {
          next.delete(entry.path);
        } else {
          next.add(entry.path);
        }
        onSelect(next);
        lastSelectedIndexRef.current = index;
        return;
      }

      if (isShift && lastSelectedIndexRef.current !== undefined) {
        const start = Math.min(lastSelectedIndexRef.current, index);
        const end = Math.max(lastSelectedIndexRef.current, index);
        const range = sortedEntries.slice(start, end + 1);
        onSelect(new Set(range.map((item) => item.path)));
        return;
      }

      if (isModifier) {
        const next = new Set(selectedPathsRef.current);
        if (next.has(entry.path)) {
          next.delete(entry.path);
        } else {
          next.add(entry.path);
        }
        onSelect(next);
        lastSelectedIndexRef.current = index;
        return;
      }

      onSelect(new Set([entry.path]));
      lastSelectedIndexRef.current = index;
    },
    [batchMode, entryLookup, onSelect, sortedEntries],
  );

  const handleParentDirectory = useCallback(() => {
    onParentDirectory?.();
  }, [onParentDirectory]);

  // Extend the selection from the shift-range anchor to a sorted-entries
  // index, reusing the same anchor semantics as shift-click.
  const extendSelectionToIndex = useCallback(
    (index: number): void => {
      const anchor = lastSelectedIndexRef.current;
      if (anchor === undefined) {
        const entry = sortedEntries[index];
        if (!entry) return;
        onSelect(new Set([entry.path]));
        lastSelectedIndexRef.current = index;
        return;
      }

      const start = Math.min(anchor, index);
      const end = Math.max(anchor, index);
      const range = sortedEntries.slice(start, end + 1);
      const next = new Set(selectedPathsRef.current);
      range.forEach((item) => next.add(item.path));
      onSelect(next);
    },
    [onSelect, sortedEntries],
  );

  // Keyboard navigation lives on the list container itself so the filter
  // input (which lives outside this component) keeps its own keys. The dnd
  // context only registers a PointerSensor, so keyboard focus never starts a
  // drag.
  const handleListKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>): void => {
      if (e.key === 'Tab' && e.target === e.currentTarget && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const currentPane = e.currentTarget.closest('[data-sftp-pane]');
        const panes = Array.from(document.querySelectorAll<HTMLElement>('[data-sftp-pane]'));
        const otherPane = panes.find((pane) => pane !== currentPane);
        const otherListbox = otherPane?.querySelector<HTMLElement>('[role="listbox"]');
        if (otherListbox) {
          e.preventDefault();
          otherListbox.focus();
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'a') {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        if (sortedEntries.length > 0) {
          onSelect(new Set(sortedEntries.map((entry) => entry.path)));
        }
        return;
      }
      if (displayCount === 0) return;
      const parentOffset = showParent ? 1 : 0;
      const moveFocusTo = (next: number, shiftKey: boolean): void => {
        if (e.target !== e.currentTarget) e.currentTarget.focus({ preventScroll: true });
        const clamped = Math.min(Math.max(next, 0), displayCount - 1);
        const entry = sortedEntries[clamped - parentOffset];
        setFocusedPath(entry?.path ?? null);
        virtualizer.scrollToIndex(clamped, { align: 'auto' });
        if (shiftKey) {
          const entryIndex = clamped - parentOffset;
          if (entryIndex >= 0) extendSelectionToIndex(entryIndex);
        }
      };

      switch (e.key) {
        case 'ArrowDown':
        case 'ArrowUp': {
          e.preventDefault();
          const delta = e.key === 'ArrowDown' ? 1 : -1;
          const base = focusedIndex ?? (delta > 0 ? -1 : displayCount);
          moveFocusTo(base + delta, e.shiftKey);
          break;
        }
        case 'Home': {
          if (e.target !== e.currentTarget) break;
          e.preventDefault();
          moveFocusTo(0, e.shiftKey);
          break;
        }
        case 'End': {
          if (e.target !== e.currentTarget) break;
          e.preventDefault();
          moveFocusTo(displayCount - 1, e.shiftKey);
          break;
        }
        case 'PageDown':
        case 'PageUp': {
          if (e.target !== e.currentTarget) break;
          e.preventDefault();
          const pageStep = Math.max(
            1,
            Math.floor((parentRef.current?.clientHeight ?? 360) / columnLayout.rowHeight) - 1,
          );
          const delta = e.key === 'PageDown' ? pageStep : -pageStep;
          const base = focusedIndex ?? (delta > 0 ? 0 : displayCount - 1);
          moveFocusTo(base + delta, e.shiftKey);
          break;
        }
        case 'Backspace': {
          if (e.target !== e.currentTarget) break;
          if (e.metaKey || e.ctrlKey) {
            const targets = selectedEntries.length > 0 ? selectedEntries : focusedEntry ? [focusedEntry.entry] : [];
            if (targets.length > 0 && onDeleteEntries) {
              e.preventDefault();
              onDeleteEntries(targets);
            }
            break;
          }
          if (!e.altKey && !e.shiftKey && showParent) {
            e.preventDefault();
            handleParentDirectory();
          }
          break;
        }
        case 'Delete': {
          if (e.target !== e.currentTarget) break;
          const targets = selectedEntries.length > 0 ? selectedEntries : focusedEntry ? [focusedEntry.entry] : [];
          if (targets.length > 0 && onDeleteEntries) {
            e.preventDefault();
            onDeleteEntries(targets);
          }
          break;
        }
        case 'F2': {
          if (e.target !== e.currentTarget) break;
          const target = selectedEntries.length === 1
            ? selectedEntries[0]
            : selectedEntries.length === 0
              ? focusedEntry?.entry
              : undefined;
          if (target && onRenameEntry) {
            e.preventDefault();
            onRenameEntry(target);
          }
          break;
        }
        case 'Enter': {
          if (e.target !== e.currentTarget || focusedIndex === undefined) break;
          e.preventDefault();
          // The parent row has no entry; Enter mirrors its double-click.
          if (showParent && focusedIndex === 0) {
            handleParentDirectory();
          } else if (focusedEntry) {
            onDoubleClick(focusedEntry.entry);
          }
          break;
        }
        case ' ': {
          if (e.target !== e.currentTarget || !focusedEntry) break;
          e.preventDefault();
          handleSelect(focusedEntry.entry, { shiftKey: false });
          break;
        }
        case 'Escape': {
          if (selectedPaths.size === 0) break;
          e.preventDefault();
          onSelect(new Set());
          break;
        }
      }
    },
    [
      displayCount,
      showParent,
      focusedIndex,
      focusedEntry,
      sortedEntries,
      selectedEntries,
      virtualizer,
      extendSelectionToIndex,
      handleParentDirectory,
      onDoubleClick,
      handleSelect,
      selectedPaths.size,
      onSelect,
      onRenameEntry,
      onDeleteEntries,
      columnLayout.rowHeight,
    ],
  );

  const virtualItems = virtualizer.getVirtualItems();
  const activeOption = virtualItems.find((item) => item.index === focusedIndex);

  const isEmptyListing = sortedEntries.length === 0;
  const hasFilterQuery = filterQuery.trim().length > 0;
  const emptyStateNode = (
    <div
      data-slot="sftp-empty-state"
      className={cn(
        'flex flex-col items-center justify-center gap-2 text-xs text-app-text-soft',
        showParent && (columnLayout.rowHeight >= 40 ? 'h-full pt-10' : 'h-full pt-9'),
      )}
    >
      <span>{hasFilterQuery ? t('sftp.filteredEmpty') : t('sftp.emptyFolder')}</span>
      {hasFilterQuery && onClearFilter && (
        <Button variant="ghost" size="xs" onClick={onClearFilter}>
          {t('sftp.clearFilter')}
        </Button>
      )}
    </div>
  );

  return (
    <div className="relative flex h-full flex-col overflow-hidden">
      <span
        ref={fontProbeRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute top-0 left-0 text-[13px] font-medium"
      >
        M
      </span>
      <div
        ref={headerViewportRef}
        data-testid="sftp-file-list-header-viewport"
        className="shrink-0 overflow-hidden"
      >
        <SftpFileListHeader
          side={presentationSide}
          listWidth={listWidth}
          sortColumn={sortColumn}
          sortDirection={sortDirection}
          onSort={handleSort}
        />
      </div>
      <ScrollArea
        className="relative min-h-0 flex-1"
        viewportRef={parentRef}
        viewportRender={
          <div
            role="listbox"
            tabIndex={0}
            aria-multiselectable={batchMode || undefined}
            aria-activedescendant={activeOption && `${listId}-${activeOption.index}`}
            onKeyDown={handleListKeyDown}
            onBlur={() => setFocusedPath(undefined)}
          />
        }
        horizontal
        onContextMenu={(e) => {
          e.preventDefault();
          onBlankContextMenu?.(e);
        }}
      >
        <ScrollAreaContent
          className={cn(
            'relative w-full',
            isEmptyListing && !showParent && 'flex h-full items-center justify-center',
            isEmptyListing && showParent && 'h-full',
          )}
          style={
            displayCount === 0
              ? { minWidth: 0 }
              : isEmptyListing
                ? { minHeight: `${contentHeight}px` }
                : {
                    height: `${contentHeight}px`,
                  }
          }
        >
          {displayCount === 0 ? (
            emptyStateNode
          ) : (
            <>
              {virtualItems.map((virtualItem) => {
                const isParent = showParent && virtualItem.index === 0;
                const entry = isParent
                  ? null
                  : sortedEntries[virtualItem.index - (showParent ? 1 : 0)];

                return (
                  <div
                    key={isParent ? '..' : entry!.path}
                    id={`${listId}-${virtualItem.index}`}
                    role="option"
                    aria-selected={isParent ? false : selectedPaths.has(entry!.path)}
                    className={cn(
                      'absolute left-0 w-full',
                      focusedIndex === virtualItem.index && 'ring-1 ring-inset ring-app-primary',
                    )}
                    style={{
                      top: `${virtualItem.start}px`,
                      height: `${virtualItem.size}px`,
                    }}
                    data-testid={isParent ? 'sftp-parent-row' : 'sftp-row'}
                  >
                    {isParent ? (
                      <SftpParentRow
                        side={presentationSide}
                        listWidth={listWidth}
                        batchMode={batchMode}
                        onParentDirectory={handleParentDirectory}
                        onBlankContextMenu={onBlankContextMenu}
                      />
                    ) : (
                      <SftpFileListRow
                        entry={entry!}
                        filterQuery={filterQuery}
                        side={side}
                        presentationSide={presentationSide}
                        selected={selectedPaths.has(entry!.path)}
                        batchMode={batchMode}
                        listWidth={listWidth}
                        nameMaxWidth={nameMaxWidth}
                        nameFont={nameFont}
                        fontRevision={fontRevision}
                        resolvedOwners={resolvedOwners}
                        isDropTarget={entry!.kind === 'directory' && activeDropDirectoryPath === entry!.path}
                        selectedEntries={
                          selectedPaths.has(entry!.path)
                            ? selectedEntries
                            : EMPTY_SELECTED_ENTRIES
                        }
                        onSelect={handleSelect}
                        onDoubleClick={onDoubleClick}
                        onContextMenu={onContextMenu}
                      />
                    )}
                  </div>
                );
              })}
              {isEmptyListing && emptyStateNode}
            </>
          )}
        </ScrollAreaContent>
      </ScrollArea>
    </div>
  );
};
