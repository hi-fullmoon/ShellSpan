import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { cn } from '@/lib/utils';
import { useI18n } from '@/hooks/useI18n';
import type { SftpSide } from '@/stores/sftpStore';
import type { FileEntry } from './utils';
import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import {
  SftpFileListHeader,
  type SftpFileListSortColumn,
  type SftpFileListSortDirection,
} from './sftp-file-list-header';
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
}) => {
  const { t } = useI18n();
  const isLocal = localMode ?? side === 'local';
  const presentationSide: SftpSide = isLocal ? 'local' : 'remote';
  const parentRef = useRef<HTMLDivElement>(null);
  const headerViewportRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [sortColumn, setSortColumn] = useState<SftpFileListSortColumn>('name');
  const [sortDirection, setSortDirection] = useState<SftpFileListSortDirection>('default');
  const [listWidth, setListWidth] = useState<number | undefined>(undefined);
  const lastSelectedIndexRef = useRef<number | undefined>(undefined);
  const [focusedPath, setFocusedPath] = useState<string | null | undefined>(undefined);
  const selectedPathsRef = useRef(selectedPaths);
  selectedPathsRef.current = selectedPaths;

  // Shift-range selection is anchored to an index into the current listing;
  // drop the anchor whenever the directory or filter reshapes that listing.
  useEffect(() => {
    lastSelectedIndexRef.current = undefined;
  }, [currentPath, filterQuery]);

  // Start keyboard navigation afresh when the user changes the listing.
  useEffect(() => {
    setFocusedPath(undefined);
  }, [currentPath, filterQuery, sortColumn, sortDirection]);

  const filteredEntries = useMemo(() => {
    const query = filterQuery.trim().toLowerCase();
    if (!query) return entries;
    return entries.filter((entry) => entry.name.toLowerCase().includes(query),
    );
  }, [entries, filterQuery]);

  const sortedEntries = useMemo(() => {
    if (sortDirection === 'default') {
      return [...filteredEntries].sort((a, b) => compareEntries(a, b, 'name', 'asc'));
    }
    return [...filteredEntries].sort((a, b) => compareEntries(a, b, sortColumn, sortDirection));
  }, [filteredEntries, sortColumn, sortDirection]);

  const showParent = useMemo(() => !isRootPath(currentPath, isLocal), [currentPath, isLocal]);
  const displayCount = showParent ? sortedEntries.length + 1 : sortedEntries.length;

  const virtualizer = useVirtualizer({
    count: displayCount,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 36,
    overscan: 8,
  });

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
    (entry: FileEntry, e: { shiftKey: boolean }): void => {
      const index = entryLookup.get(entry.path)?.index;
      if (index === undefined) return;
      const isShift = e.shiftKey;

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
      if (displayCount === 0) return;
      const parentOffset = showParent ? 1 : 0;
      switch (e.key) {
        case 'ArrowDown':
        case 'ArrowUp': {
          e.preventDefault();
          if (e.target !== e.currentTarget) e.currentTarget.focus({ preventScroll: true });
          const delta = e.key === 'ArrowDown' ? 1 : -1;
          const base = focusedIndex ?? (delta > 0 ? -1 : displayCount);
          const next = Math.min(Math.max(base + delta, 0), displayCount - 1);
          const entry = sortedEntries[next - parentOffset];
          setFocusedPath(entry?.path ?? null);
          virtualizer.scrollToIndex(next, { align: 'auto' });
          if (e.shiftKey) {
            const entryIndex = next - parentOffset;
            if (entryIndex >= 0) extendSelectionToIndex(entryIndex);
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
      virtualizer,
      extendSelectionToIndex,
      handleParentDirectory,
      onDoubleClick,
      handleSelect,
      selectedPaths.size,
      onSelect,
    ],
  );

  const virtualItems = virtualizer.getVirtualItems();
  const activeOption = virtualItems.find((item) => item.index === focusedIndex);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div
        ref={headerViewportRef}
        data-testid="sftp-file-list-header-viewport"
        className="shrink-0 overflow-hidden"
      >
        <SftpFileListHeader
          side={presentationSide}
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
            displayCount === 0 && 'flex h-full items-center justify-center text-xs text-app-text-soft',
          )}
          style={
            displayCount === 0
              ? { minWidth: 0 }
              : {
                  height: `${contentHeight}px`,
                }
          }
        >
          {displayCount === 0 ? (
            filterQuery.trim()
              ? t('sftp.filteredEmpty')
              : t('sftp.emptyFolder')
          ) : (
            virtualItems.map((virtualItem) => {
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
            })
          )}
        </ScrollAreaContent>
      </ScrollArea>
    </div>
  );
};
