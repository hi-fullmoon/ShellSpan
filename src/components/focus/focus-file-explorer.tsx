import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  FolderIcon,
  FolderOpenIcon,
  RotateCwIcon,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { invokeListLocalDirectory } from '@/lib/ipc/tauri';
import { cn } from '@/lib/utils';
import type { LocalFileEntry } from '@/types';
import { FocusFileIcon, normalizeFocusSlashes } from './focus-file-icon';

export interface FocusFileExplorerProps {
  readonly rootPath: string;
  readonly activeFilePath: string;
  readonly onSelectFile: (path: string, name: string, options?: { readonly preview?: boolean }) => void;
}

function sortEntries(entries: readonly LocalFileEntry[]): LocalFileEntry[] {
  return [...entries].sort((a, b) => {
    const aDir = a.kind === 'directory' ? 0 : 1;
    const bDir = b.kind === 'directory' ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

function rootDisplayName(rootPath: string): string {
  const normalized = normalizeFocusSlashes(rootPath);
  const segments = normalized.split('/').filter(Boolean);
  return segments[segments.length - 1] ?? rootPath;
}

function computeAncestorDirectories(rootPath: string, filePath: string): string[] {
  const normRoot = normalizeFocusSlashes(rootPath);
  const normFile = normalizeFocusSlashes(filePath);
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

export function FocusFileExplorer({
  rootPath,
  activeFilePath,
  onSelectFile,
}: FocusFileExplorerProps): ReactNode {
  const { t } = useI18n();
  const [entriesByDir, setEntriesByDir] = useState<Readonly<Record<string, readonly LocalFileEntry[]>>>({});
  const [loadingDirs, setLoadingDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [rootError, setRootError] = useState<string | null>(null);
  const [dirErrors, setDirErrors] = useState<Readonly<Record<string, string>>>({});
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(() => new Set());

  const normalizedRoot = useMemo(() => normalizeFocusSlashes(rootPath), [rootPath]);
  const normalizedActive = useMemo(() => normalizeFocusSlashes(activeFilePath), [activeFilePath]);
  const rootLabel = useMemo(() => rootDisplayName(rootPath), [rootPath]);

  const inFlightRef = useRef<Set<string>>(new Set());
  const loadedDirsRef = useRef<Set<string>>(new Set());
  const dirPathByKeyRef = useRef<Map<string, string>>(new Map());
  const expandedDirsRef = useRef<ReadonlySet<string>>(expandedDirs);
  const mountedRef = useRef(true);
  const activeItemRef = useRef<HTMLButtonElement | null>(null);
  const lastScrolledActiveRef = useRef<string | null>(null);

  expandedDirsRef.current = expandedDirs;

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
    const key = normalizeFocusSlashes(dirPath);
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
      const sorted = sortEntries(Array.isArray(listing.entries) ? listing.entries : []);
      loadedDirsRef.current.add(key);
      setEntriesByDir((prev) => ({ ...prev, [key]: sorted }));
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
          const key = normalizeFocusSlashes(dir);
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

  useEffect(() => {
    if (!activeItemRef.current || lastScrolledActiveRef.current === normalizedActive) return;
    lastScrolledActiveRef.current = normalizedActive;
    activeItemRef.current.scrollIntoView?.({ block: 'nearest' });
  }, [entriesByDir, normalizedActive]);

  const handleRefresh = useCallback(() => {
    inFlightRef.current.clear();
    loadedDirsRef.current.clear();
    void loadDirectory(rootPath, { isRoot: true, force: true });
    const dirsToReload = new Map<string, string>();
    for (const dir of computeAncestorDirectories(rootPath, activeFilePath)) {
      dirsToReload.set(normalizeFocusSlashes(dir), dir);
    }
    for (const key of expandedDirsRef.current) {
      if (!dirsToReload.has(key)) {
        dirsToReload.set(key, dirPathByKeyRef.current.get(key) ?? key);
      }
    }
    for (const dir of dirsToReload.values()) {
      void loadDirectory(dir, { force: true });
    }
  }, [activeFilePath, loadDirectory, rootPath]);

  const handleToggleDirectory = useCallback((entry: LocalFileEntry) => {
    const key = normalizeFocusSlashes(entry.path);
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

  const renderTree = (entries: readonly LocalFileEntry[], depth: number): ReactNode => (
    <ul className="m-0 flex min-w-0 list-none flex-col gap-0.5 p-0">
      {entries.map((entry) => {
        const entryKey = normalizeFocusSlashes(entry.path);
        const isDir = entry.kind === 'directory';
        const isExpanded = isDir && expandedDirs.has(entryKey);
        const isLoading = isDir && loadingDirs.has(entryKey);
        const isActive = !isDir && entryKey === normalizedActive;
        const children = isDir ? entriesByDir[entryKey] : undefined;
        const dirError = isDir ? dirErrors[entryKey] : undefined;
        const paddingLeft = depth * 12 + 8;

        return (
          <li key={entryKey} className="min-w-0">
            <button
              ref={isActive ? activeItemRef : undefined}
              type="button"
              data-slot={isDir ? 'focus-explorer-dir' : 'focus-explorer-file'}
              data-path={entry.path}
              data-active={isActive || undefined}
              aria-expanded={isDir ? isExpanded : undefined}
              style={{ paddingLeft: `${paddingLeft}px` }}
              className={cn(
                'flex h-7 w-full min-w-0 items-center gap-1 rounded-md pr-2 text-left text-xs transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
                isActive
                  ? 'bg-accent font-medium text-foreground'
                  : 'text-foreground/85 hover:bg-accent/60 hover:text-foreground',
              )}
              onClick={() => {
                if (isDir) {
                  handleToggleDirectory(entry);
                } else {
                  onSelectFile(entry.path, entry.name, { preview: true });
                }
              }}
              onDoubleClick={() => {
                if (!isDir) {
                  onSelectFile(entry.path, entry.name, { preview: false });
                }
              }}
            >
              {isDir ? (
                isExpanded
                  ? <FolderOpenIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  : <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <FocusFileIcon path={entry.path} />
              )}
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
              {isLoading && <Spinner className="size-3 shrink-0 text-muted-foreground" />}
            </button>
            {isDir && isExpanded && (
              dirError ? (
                <div
                  style={{ paddingLeft: `${(depth + 1) * 12 + 8}px` }}
                  className="py-1 pr-2 text-[11px] break-words text-destructive/80"
                >
                  {dirError}
                </div>
              ) : children ? (
                children.length > 0 ? (
                  renderTree(children, depth + 1)
                ) : (
                  <div
                    style={{ paddingLeft: `${(depth + 1) * 12 + 8}px` }}
                    className="py-1 pr-2 text-[11px] text-muted-foreground/75"
                  >
                    {t('focus.fileExplorer.emptyDir')}
                  </div>
                )
              ) : null
            )}
          </li>
        );
      })}
    </ul>
  );

  return (
    <aside
      data-slot="focus-file-explorer"
      aria-label={t('focus.fileExplorer.title')}
      className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-card"
    >
      <div className="flex h-8 shrink-0 items-center justify-between gap-1 px-2.5">
        <span className="min-w-0 truncate text-xs font-medium text-muted-foreground">
          {t('focus.fileExplorer.workspace')}
        </span>
        <Tooltip>
          <TooltipTrigger
            render={(
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="size-6 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
                data-slot="focus-explorer-refresh"
                aria-label={t('focus.fileExplorer.refresh')}
                disabled={rootLoading}
                onClick={handleRefresh}
              />
            )}
          >
            <RotateCwIcon aria-hidden="true" className={rootLoading ? 'animate-spin' : undefined} />
          </TooltipTrigger>
          <TooltipContent>{t('focus.fileExplorer.refresh')}</TooltipContent>
        </Tooltip>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex min-w-0 flex-col gap-0.5 px-1.5 pb-3">
          <div
            data-slot="focus-explorer-root"
            className="flex h-7 min-w-0 items-center gap-1 px-2 text-xs font-medium text-foreground"
          >
            <FolderOpenIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate">{rootLabel}</span>
          </div>

          {rootLoading && !rootEntries ? (
            <div className="flex items-center justify-center py-6">
              <Spinner className="size-4 text-muted-foreground" />
            </div>
          ) : rootError ? (
            <div className="flex flex-col items-start gap-2 px-2 py-3 text-xs text-muted-foreground">
              <span className="break-words">{rootError}</span>
              <Button type="button" variant="outline" size="sm" onClick={handleRefresh}>
                {t('focus.filePreview.retry')}
              </Button>
            </div>
          ) : rootEntries && rootEntries.length > 0 ? (
            renderTree(rootEntries, 1)
          ) : (
            <div className="px-2 py-3 text-xs text-muted-foreground">
              {t('focus.fileExplorer.emptyDir')}
            </div>
          )}
        </div>
      </ScrollArea>
    </aside>
  );
}
