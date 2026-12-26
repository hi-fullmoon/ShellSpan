import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderIcon,
  FolderOpenIcon,
  RotateCwIcon,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { invokeListLocalDirectory } from '@/lib/ipc/tauri';
import { cn } from '@/lib/utils';
import type { LocalFileEntry } from '@/types';
import { AgentWorkspaceFileIcon, normalizeAgentWorkspaceSlashes } from './agent-workspace-file-icon';

export interface AgentWorkspaceFileExplorerProps {
  readonly rootPath: string;
  readonly activeFilePath: string;
  readonly onSelectFile: (path: string, name: string, options?: { readonly preview?: boolean }) => void;
}

interface ExplorerEntry {
  readonly key: string;
  readonly entry: LocalFileEntry;
}

type ExplorerTreeRow =
  | {
      readonly kind: 'dir' | 'file';
      readonly key: string;
      readonly entry: LocalFileEntry;
      readonly depth: number;
    }
  | {
      readonly kind: 'empty';
      readonly key: string;
      readonly depth: number;
    }
  | {
      readonly kind: 'error';
      readonly key: string;
      readonly depth: number;
      readonly message: string;
    };

const ENTRY_NAME_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

// Small trees render directly without scroll-subscription overhead; larger trees virtualize.
const VIRTUALIZE_AFTER = 60;
const ENTRY_ROW_HEIGHT_PX = 28;
const EMPTY_ROW_HEIGHT_PX = 24;
const ERROR_ROW_ESTIMATE_PX = 28;
const ROW_GAP_PX = 2;
// Top padding (pt-1.5 = 6px) inside ScrollAreaContent; root header is fixed above ScrollArea.
const ROOT_HEADER_SCROLL_MARGIN_PX = 6;
const VIRTUAL_OVERSCAN = 12;

function normalizeAndSortEntries(entries: readonly LocalFileEntry[]): readonly ExplorerEntry[] {
  const sorted = [...entries].sort((a, b) => {
    const aDir = a.kind === 'directory' ? 0 : 1;
    const bDir = b.kind === 'directory' ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return ENTRY_NAME_COLLATOR.compare(a.name, b.name);
  });
  return sorted.map((entry) => ({
    key: normalizeAgentWorkspaceSlashes(entry.path),
    entry,
  }));
}

function rootDisplayName(rootPath: string): string {
  const normalized = normalizeAgentWorkspaceSlashes(rootPath);
  const segments = normalized.split('/').filter(Boolean);
  return segments[segments.length - 1] ?? rootPath;
}

function computeAncestorDirectories(rootPath: string, filePath: string): string[] {
  const normRoot = normalizeAgentWorkspaceSlashes(rootPath);
  const normFile = normalizeAgentWorkspaceSlashes(filePath);
  if (!normRoot || !normFile.startsWith(`${normRoot}/`)) return [];
  const relative = normFile.slice(normRoot.length + 1);
  const parts = relative.split('/').filter(Boolean);
  if (parts.length <= 1) return [];
  const usesBackslash = rootPath.includes('\\') && !rootPath.includes('/');
  const sep = usesBackslash ? '\\' : '/';
  const cleanRoot = rootPath.replace(/[\\/]+$/u, '');
  const ancestors: string[] = [];
  let current = cleanRoot;
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = `${current}${sep}${parts[index]}`;
    ancestors.push(current);
  }
  return ancestors;
}

function flattenVisibleRows(
  rootEntries: readonly ExplorerEntry[] | undefined,
  expandedDirs: ReadonlySet<string>,
  entriesByDir: Readonly<Record<string, readonly ExplorerEntry[]>>,
  dirErrors: Readonly<Record<string, string>>,
): ExplorerTreeRow[] {
  if (!rootEntries || rootEntries.length === 0) return [];
  const rows: ExplorerTreeRow[] = [];
  const appendEntries = (entries: readonly ExplorerEntry[], depth: number): void => {
    for (const item of entries) {
      const { entry, key } = item;
      const isDir = entry.kind === 'directory';
      rows.push({
        kind: isDir ? 'dir' : 'file',
        key,
        entry,
        depth,
      });
      if (!isDir || !expandedDirs.has(key)) continue;
      const dirError = dirErrors[key];
      if (dirError) {
        rows.push({
          kind: 'error',
          key: `error:${key}`,
          depth: depth + 1,
          message: dirError,
        });
        continue;
      }
      const children = entriesByDir[key];
      if (!children) continue;
      if (children.length === 0) {
        rows.push({
          kind: 'empty',
          key: `empty:${key}`,
          depth: depth + 1,
        });
      } else {
        appendEntries(children, depth + 1);
      }
    }
  };
  appendEntries(rootEntries, 1);
  return rows;
}

interface AgentWorkspaceExplorerEntryRowProps {
  readonly entry: LocalFileEntry;
  readonly rowKey: string;
  readonly rowIndex: number;
  readonly depth: number;
  readonly isDir: boolean;
  readonly isExpanded: boolean;
  readonly isLoading: boolean;
  readonly isActive: boolean;
  readonly trackActiveRef: boolean;
  readonly onRegisterButton: (key: string, trackActive: boolean, element: HTMLButtonElement | null) => void;
  readonly onToggleDirectory: (entry: LocalFileEntry) => void;
  readonly onSelectFile: (path: string, name: string, options?: { readonly preview?: boolean }) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>, rowIndex: number) => void;
}

const AgentWorkspaceExplorerEntryRow = memo(function AgentWorkspaceExplorerEntryRow({
  entry,
  rowKey,
  rowIndex,
  depth,
  isDir,
  isExpanded,
  isLoading,
  isActive,
  trackActiveRef,
  onRegisterButton,
  onToggleDirectory,
  onSelectFile,
  onKeyDown,
}: AgentWorkspaceExplorerEntryRowProps): ReactNode {
  const paddingLeft = (depth - 1) * 12 + 6;
  const handleButtonRef = useCallback(
    (element: HTMLButtonElement | null) => {
      onRegisterButton(rowKey, trackActiveRef, element);
    },
    [onRegisterButton, rowKey, trackActiveRef],
  );
  return (
    <Tooltip>
      <TooltipTrigger
        render={(
          <button
            ref={handleButtonRef}
            type="button"
            data-slot={isDir ? 'agent-workspace-explorer-dir' : 'agent-workspace-explorer-file'}
            data-path={entry.path}
            data-active={isActive || undefined}
            aria-expanded={isDir ? isExpanded : undefined}
            style={{ paddingLeft: `${paddingLeft}px` }}
            className={cn(
              'flex h-7 w-full min-w-0 items-center gap-1 rounded-md pr-2 text-left text-xs transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
              isActive
                ? 'bg-app-tab-active font-medium text-app-tab-accent'
                : 'text-foreground/85 hover:bg-accent/60 hover:text-foreground',
            )}
            onClick={() => {
              if (isDir) {
                onToggleDirectory(entry);
              } else {
                onSelectFile(entry.path, entry.name, { preview: true });
              }
            }}
            onDoubleClick={() => {
              if (!isDir) {
                onSelectFile(entry.path, entry.name, { preview: false });
              }
            }}
            onKeyDown={(event) => onKeyDown(event, rowIndex)}
          />
        )}
      >
        {isDir ? (
          isExpanded
            ? <ChevronDownIcon data-slot="agent-workspace-explorer-chevron" aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            : <ChevronRightIcon data-slot="agent-workspace-explorer-chevron" aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <span className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <span data-slot="agent-workspace-explorer-icon" className="inline-flex h-4 w-5 shrink-0 items-center justify-center">
          {isDir ? (
            isExpanded
              ? <FolderOpenIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              : <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <AgentWorkspaceFileIcon path={entry.path} />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
        {isLoading && <Spinner className="size-3 shrink-0 text-muted-foreground" />}
      </TooltipTrigger>
      <TooltipContent side="left" align="center" className="max-w-72 break-all">
        {entry.name}
      </TooltipContent>
    </Tooltip>
  );
});

export function AgentWorkspaceFileExplorer({
  rootPath,
  activeFilePath,
  onSelectFile,
}: AgentWorkspaceFileExplorerProps): ReactNode {
  const { t } = useI18n();
  const [entriesByDir, setEntriesByDir] = useState<Readonly<Record<string, readonly ExplorerEntry[]>>>({});
  const [loadingDirs, setLoadingDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [rootError, setRootError] = useState<string | null>(null);
  const [dirErrors, setDirErrors] = useState<Readonly<Record<string, string>>>({});
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [focusedRowKey, setFocusedRowKey] = useState<string | null>(null);
  const [manualRefreshing, setManualRefreshing] = useState(false);

  const normalizedRoot = useMemo(() => normalizeAgentWorkspaceSlashes(rootPath), [rootPath]);
  const normalizedActive = useMemo(() => normalizeAgentWorkspaceSlashes(activeFilePath), [activeFilePath]);
  const rootLabel = useMemo(() => rootDisplayName(rootPath), [rootPath]);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const inFlightRef = useRef<Set<string>>(new Set());
  const loadedDirsRef = useRef<Set<string>>(new Set());
  const dirPathByKeyRef = useRef<Map<string, string>>(new Map());
  const expandedDirsRef = useRef<ReadonlySet<string>>(expandedDirs);
  const mountedRef = useRef(true);
  const activeItemRef = useRef<HTMLButtonElement | null>(null);
  const rowButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const lastScrolledActiveRef = useRef<string | null>(null);

  expandedDirsRef.current = expandedDirs;

  const setRowButtonNode = useCallback((key: string, isActiveRow: boolean, element: HTMLButtonElement | null) => {
    if (element) {
      rowButtonRefs.current.set(key, element);
    } else {
      rowButtonRefs.current.delete(key);
    }
    if (isActiveRow) {
      activeItemRef.current = element;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadDirectory = useCallback(async (
    dirPath: string,
    options?: { readonly isRoot?: boolean; readonly force?: boolean },
  ) => {
    const key = normalizeAgentWorkspaceSlashes(dirPath);
    dirPathByKeyRef.current.set(key, dirPath);
    if (!options?.force && loadedDirsRef.current.has(key)) return;
    if (inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);
    setLoadingDirs((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    if (options?.isRoot) {
      setRootError(null);
    } else {
      setDirErrors((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
    try {
      const listing = await invokeListLocalDirectory(dirPath);
      if (!mountedRef.current) return;
      const normalized = normalizeAndSortEntries(Array.isArray(listing.entries) ? listing.entries : []);
      loadedDirsRef.current.add(key);
      setEntriesByDir((prev) => ({ ...prev, [key]: normalized }));
    } catch (reason: unknown) {
      if (!mountedRef.current) return;
      const message = reason instanceof Error ? reason.message : String(reason);
      if (options?.isRoot) {
        setRootError(message);
      } else {
        setDirErrors((prev) => ({ ...prev, [key]: message }));
      }
    } finally {
      inFlightRef.current.delete(key);
      if (mountedRef.current) {
        setLoadingDirs((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    }
  }, []);

  // Load root directory and auto-expand ancestors of the active file without discarding cached dirs.
  useEffect(() => {
    const ancestors = computeAncestorDirectories(rootPath, activeFilePath);
    if (ancestors.length > 0) {
      setExpandedDirs((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const dir of ancestors) {
          const key = normalizeAgentWorkspaceSlashes(dir);
          dirPathByKeyRef.current.set(key, dir);
          if (!next.has(key)) {
            next.add(key);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    void loadDirectory(rootPath, { isRoot: true });
    for (const dir of ancestors) {
      void loadDirectory(dir);
    }
  }, [activeFilePath, loadDirectory, rootPath]);

  const handleRefresh = useCallback(() => {
    inFlightRef.current.clear();
    loadedDirsRef.current.clear();
    setManualRefreshing(true);
    const tasks: Promise<void>[] = [loadDirectory(rootPath, { isRoot: true, force: true })];
    const dirsToReload = new Map<string, string>();
    for (const dir of computeAncestorDirectories(rootPath, activeFilePath)) {
      dirsToReload.set(normalizeAgentWorkspaceSlashes(dir), dir);
    }
    for (const key of expandedDirsRef.current) {
      if (!dirsToReload.has(key)) {
        dirsToReload.set(key, dirPathByKeyRef.current.get(key) ?? key);
      }
    }
    const retainedKeys = new Set<string>([normalizedRoot, ...dirsToReload.keys()]);
    for (const key of [...dirPathByKeyRef.current.keys()]) {
      if (!retainedKeys.has(key)) {
        dirPathByKeyRef.current.delete(key);
      }
    }
    setEntriesByDir((prev) => {
      let pruned = false;
      const next: Record<string, readonly ExplorerEntry[]> = {};
      for (const [key, value] of Object.entries(prev)) {
        if (retainedKeys.has(key)) next[key] = value;
        else pruned = true;
      }
      return pruned ? next : prev;
    });
    setDirErrors((prev) => {
      let pruned = false;
      const next: Record<string, string> = {};
      for (const [key, value] of Object.entries(prev)) {
        if (retainedKeys.has(key)) next[key] = value;
        else pruned = true;
      }
      return pruned ? next : prev;
    });
    for (const dir of dirsToReload.values()) {
      tasks.push(loadDirectory(dir, { force: true }));
    }
    void Promise.allSettled(tasks).finally(() => {
      if (mountedRef.current) {
        setManualRefreshing(false);
      }
    });
  }, [activeFilePath, loadDirectory, normalizedRoot, rootPath]);

  const handleToggleDirectory = useCallback((entry: LocalFileEntry) => {
    const key = normalizeAgentWorkspaceSlashes(entry.path);
    dirPathByKeyRef.current.set(key, entry.path);
    const willExpand = !expandedDirsRef.current.has(key);
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (willExpand) next.add(key);
      else next.delete(key);
      return next;
    });
    if (willExpand && !loadedDirsRef.current.has(key)) {
      void loadDirectory(entry.path);
    }
  }, [loadDirectory]);

  const rootEntries = entriesByDir[normalizedRoot];
  const rootLoading = loadingDirs.has(normalizedRoot);

  const visibleRows = useMemo(
    () => flattenVisibleRows(rootEntries, expandedDirs, entriesByDir, dirErrors),
    [dirErrors, entriesByDir, expandedDirs, rootEntries],
  );

  const isVirtualized = visibleRows.length > VIRTUALIZE_AFTER;

  const activeRowIndex = useMemo(() => {
    if (!normalizedActive) return -1;
    return visibleRows.findIndex((row) => row.kind === 'file' && row.key === normalizedActive);
  }, [normalizedActive, visibleRows]);

  const focusedRowIndex = useMemo(() => {
    if (!focusedRowKey || !isVirtualized) return -1;
    return visibleRows.findIndex((row) => row.key === focusedRowKey);
  }, [focusedRowKey, isVirtualized, visibleRows]);

  const getItemKey = useCallback(
    (index: number) => visibleRows[index]?.key ?? index,
    [visibleRows],
  );

  const estimateSize = useCallback((index: number) => {
    const row = visibleRows[index];
    if (!row) return ENTRY_ROW_HEIGHT_PX;
    if (row.kind === 'empty') return EMPTY_ROW_HEIGHT_PX;
    if (row.kind === 'error') return ERROR_ROW_ESTIMATE_PX;
    return ENTRY_ROW_HEIGHT_PX;
  }, [visibleRows]);

  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    if (focusedRowIndex >= 0 && range.count > 0) {
      const start = Math.max(0, focusedRowIndex - 1);
      const end = Math.min(range.count - 1, focusedRowIndex + 1);
      for (let index = start; index <= end; index += 1) {
        indexes.push(index);
      }
      return [...new Set(indexes)].sort((left, right) => left - right);
    }
    return indexes;
  }, [focusedRowIndex]);

  const virtualizer = useVirtualizer({
    count: isVirtualized ? visibleRows.length : 0,
    getScrollElement: () => viewportRef.current,
    getItemKey,
    estimateSize,
    gap: ROW_GAP_PX,
    scrollMargin: ROOT_HEADER_SCROLL_MARGIN_PX,
    overscan: VIRTUAL_OVERSCAN,
    initialRect: { width: 240, height: 600 },
    enabled: isVirtualized,
    rangeExtractor,
    useFlushSync: false,
  });

  const hasErrorRows = useMemo(
    () => visibleRows.some((row) => row.kind === 'error'),
    [visibleRows],
  );

  useEffect(() => {
    if (isVirtualized) {
      virtualizer.measure();
    }
  }, [hasErrorRows, isVirtualized, virtualizer]);

  const totalVirtualHeight = isVirtualized ? virtualizer.getTotalSize() : 0;

  // Re-sync Base UI ScrollArea thumb/overflow attributes on the next animation frame
  // after expanding/collapsing directories so WKWebView never leaves stale scrollbar state.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const frameId = requestAnimationFrame(() => {
      viewport.dispatchEvent(new Event('scroll'));
    });
    return () => cancelAnimationFrame(frameId);
  }, [totalVirtualHeight, visibleRows.length]);

  useEffect(() => {
    if (activeRowIndex < 0 || lastScrolledActiveRef.current === normalizedActive) return;
    lastScrolledActiveRef.current = normalizedActive;
    if (isVirtualized) {
      virtualizer.scrollToIndex(activeRowIndex, { align: 'auto' });
      return;
    }
    activeItemRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeRowIndex, isVirtualized, normalizedActive, virtualizer]);

  const focusRowAtIndex = useCallback((targetIndex: number) => {
    const target = visibleRows[targetIndex];
    if (!target || (target.kind !== 'dir' && target.kind !== 'file')) return;
    setFocusedRowKey(target.key);
    if (isVirtualized) {
      virtualizer.scrollToIndex(targetIndex, { align: 'auto' });
    }
    const existing = rowButtonRefs.current.get(target.key);
    if (existing) {
      existing.focus();
      existing.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        rowButtonRefs.current.get(target.key)?.focus();
      });
    }
  }, [isVirtualized, virtualizer, visibleRows]);

  const handleRowKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, rowIndex: number) => {
    const current = visibleRows[rowIndex];
    if (!current || (current.kind !== 'dir' && current.kind !== 'file')) return;
    const isInteractive = (row: ExplorerTreeRow): boolean => row.kind === 'dir' || row.kind === 'file';

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      for (let idx = rowIndex + 1; idx < visibleRows.length; idx += 1) {
        if (isInteractive(visibleRows[idx])) {
          focusRowAtIndex(idx);
          return;
        }
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      for (let idx = rowIndex - 1; idx >= 0; idx -= 1) {
        if (isInteractive(visibleRows[idx])) {
          focusRowAtIndex(idx);
          return;
        }
      }
    } else if (event.key === 'Home') {
      event.preventDefault();
      const firstIdx = visibleRows.findIndex(isInteractive);
      if (firstIdx >= 0) focusRowAtIndex(firstIdx);
    } else if (event.key === 'End') {
      event.preventDefault();
      for (let idx = visibleRows.length - 1; idx >= 0; idx -= 1) {
        if (isInteractive(visibleRows[idx])) {
          focusRowAtIndex(idx);
          return;
        }
      }
    } else if (event.key === 'ArrowRight') {
      if (current.kind !== 'dir') return;
      event.preventDefault();
      if (!expandedDirsRef.current.has(current.key)) {
        handleToggleDirectory(current.entry);
      } else {
        const nextRow = visibleRows[rowIndex + 1];
        if (nextRow && isInteractive(nextRow) && nextRow.depth > current.depth) {
          focusRowAtIndex(rowIndex + 1);
        }
      }
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (current.kind === 'dir' && expandedDirsRef.current.has(current.key)) {
        handleToggleDirectory(current.entry);
        return;
      }
      if (current.depth > 1) {
        for (let idx = rowIndex - 1; idx >= 0; idx -= 1) {
          const candidate = visibleRows[idx];
          if (candidate.kind === 'dir' && candidate.depth === current.depth - 1) {
            focusRowAtIndex(idx);
            return;
          }
        }
      }
    }
  }, [focusRowAtIndex, handleToggleDirectory, visibleRows]);

  const renderRowContent = (row: ExplorerTreeRow, rowIndex: number): ReactNode => {
    if (row.kind === 'error') {
      return (
        <div
          style={{ paddingLeft: `${(row.depth - 1) * 12 + 24}px` }}
          className="py-1 pr-2 text-[11px] break-words text-destructive/80"
        >
          {row.message}
        </div>
      );
    }
    if (row.kind === 'empty') {
      return (
        <div
          style={{ paddingLeft: `${(row.depth - 1) * 12 + 24}px` }}
          className="flex h-6 items-center pr-2 text-[11px] text-muted-foreground/75"
        >
          {t('agentWorkspace.fileExplorer.emptyDir')}
        </div>
      );
    }
    const isDir = row.kind === 'dir';
    const isExpanded = isDir && expandedDirs.has(row.key);
    const isLoading = isDir && loadingDirs.has(row.key);
    const isActive = !isDir && row.key === normalizedActive;

    return (
      <AgentWorkspaceExplorerEntryRow
        entry={row.entry}
        rowKey={row.key}
        rowIndex={rowIndex}
        depth={row.depth}
        isDir={isDir}
        isExpanded={isExpanded}
        isLoading={isLoading}
        isActive={isActive}
        trackActiveRef={isActive && !isVirtualized}
        onRegisterButton={setRowButtonNode}
        onToggleDirectory={handleToggleDirectory}
        onSelectFile={onSelectFile}
        onKeyDown={handleRowKeyDown}
      />
    );
  };

  return (
    <aside
      data-slot="agent-workspace-file-explorer"
      aria-label={t('agentWorkspace.fileExplorer.title')}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card"
    >
      <div
        data-slot="agent-workspace-explorer-root"
        className="flex h-8 shrink-0 items-center justify-between gap-1 pr-1.5 pl-3"
      >
        <Tooltip>
          <TooltipTrigger
            render={(
              <div className="flex min-w-0 flex-1 items-center gap-1 text-xs font-medium text-foreground" />
            )}
          >
            <FolderOpenIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate">{rootLabel}</span>
          </TooltipTrigger>
          <TooltipContent side="bottom" align="start" className="max-w-72 break-all">
            {rootPath}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={(
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
                data-slot="agent-workspace-explorer-refresh"
                aria-label={t('agentWorkspace.fileExplorer.refresh')}
                disabled={manualRefreshing}
                onClick={handleRefresh}
              />
            )}
          >
            <RotateCwIcon aria-hidden="true" className={manualRefreshing ? 'animate-spin' : undefined} />
          </TooltipTrigger>
          <TooltipContent>{t('agentWorkspace.fileExplorer.refresh')}</TooltipContent>
        </Tooltip>
      </div>

      <ScrollArea className="min-h-0 flex-1" viewportRef={viewportRef}>
        <ScrollAreaContent
          className="flex min-w-0 flex-col gap-0.5 px-1.5 pt-1.5 pb-3 group-data-[has-overflow-y]/scroll-area:pr-3"
          style={{ minWidth: 0 }}
          onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) {
              setFocusedRowKey(null);
            }
          }}
        >
          {rootLoading && !rootEntries ? (
            <div className="flex items-center justify-center py-6">
              <Spinner className="size-4 text-muted-foreground" />
            </div>
          ) : rootError ? (
            <div className="flex flex-col items-start gap-2 px-2 py-3 text-xs text-muted-foreground">
              <span className="break-words">{rootError}</span>
              <Button type="button" variant="soft" size="sm" onClick={handleRefresh}>
                {t('agentWorkspace.filePreview.retry')}
              </Button>
            </div>
          ) : visibleRows.length > 0 ? (
            isVirtualized ? (
              <div
                data-slot="agent-workspace-explorer-virtual-list"
                className="relative w-full min-w-0"
                style={{ height: `${totalVirtualHeight}px` }}
              >
                {virtualizer.getVirtualItems().map((virtualRow) => {
                  const row = visibleRows[virtualRow.index];
                  if (!row) return null;
                  const topOffset = virtualRow.start - virtualizer.options.scrollMargin;
                  return (
                    <div
                      key={virtualRow.key}
                      ref={row.kind === 'error' ? virtualizer.measureElement : undefined}
                      data-index={virtualRow.index}
                      className="absolute top-0 left-0 w-full min-w-0 [contain:layout_style]"
                      style={{ transform: `translateY(${topOffset}px)` }}
                      onFocusCapture={() => setFocusedRowKey(row.key)}
                    >
                      {renderRowContent(row, virtualRow.index)}
                    </div>
                  );
                })}
              </div>
            ) : (
              <ul className="m-0 flex min-w-0 list-none flex-col gap-0.5 p-0">
                {visibleRows.map((row, rowIndex) => (
                  <li key={row.key} className="min-w-0 [contain:layout_style]">
                    {renderRowContent(row, rowIndex)}
                  </li>
                ))}
              </ul>
            )
          ) : (
            <div className="px-2 py-3 text-xs text-muted-foreground">
              {t('agentWorkspace.fileExplorer.emptyDir')}
            </div>
          )}
        </ScrollAreaContent>
      </ScrollArea>
    </aside>
  );
}
