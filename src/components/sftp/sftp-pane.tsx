import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDndContext, useDroppable } from '@dnd-kit/core';
import { BookmarkIcon, BookmarkMinusIcon, BookmarkPlusIcon, ChevronLeftIcon, ChevronRightIcon, ChevronsUpDownIcon, EllipsisIcon, EyeIcon, EyeOffIcon, FilePlusIcon, FolderOpenIcon, FolderPlusIcon, FolderUpIcon, MoveDownIcon, PlusIcon, RefreshCwIcon, SearchIcon, SquareTerminalIcon, UploadIcon, UserRoundIcon, XIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useI18n } from '@/hooks/useI18n';
import { useToast } from '@/hooks/useToast';
import { classifyError, getErrorMessage, getToastErrorMessage } from '@/lib/error';
import { Button } from '@/components/ui/button';
import { ConfirmDeleteDialog } from '@/components/ui/confirm-delete-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Separator } from '@/components/ui/separator';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { PathBreadcrumb, type PathBreadcrumbHandle } from './path-breadcrumb';
import { SftpFileList } from './sftp-file-list';
import { SftpFileContextMenu, type SftpFileContextMenuAction } from './sftp-file-context-menu';
import { SftpBlankContextMenu, type SftpBlankContextMenuAction } from './sftp-blank-context-menu';
import { useLocalDirectory } from '@/hooks/useLocalDirectory';
import { useSftpConnection } from '@/hooks/useSftpConnection';
import { getSftpPaneConnection, getSftpPaneConnectionKey, getSftpPaneSource, useSftpStore, type SftpConnection, type SftpLocationRequest, type SftpSide } from '@/stores/sftpStore';
import { type UseSftpPaneActionsResult } from '@/hooks/useSftpPaneActions';
import type { FileEntry } from './utils';
import type { SftpDndPayload } from './sftp-dnd-context';
import { isPortableRootPath, isPosixRootPath, parentPortablePath, parentPosixPath } from '@/lib/path-utils';
import { isPaneReadyForDrop } from '@/lib/sftp/transfer-target';
import { hasActivePathOperation, useTransferStore } from '@/stores/transferStore';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { eventMatchesShortcut, getShortcutKeys } from '@/lib/shortcuts';
import { getPlatform } from '@/lib/platform';

export interface SftpPaneProps {
  connection: SftpConnection;
  side: SftpSide;
  actions: UseSftpPaneActionsResult;
  selectedPaths: Set<string>;
  onSelectedPathsChange: (paths: Set<string>) => void;
  onVerifyHostKey?: (onVerified: () => void) => void;
  onReconnect?: () => void;
  systemDropActive?: boolean;
  systemDropHovered?: boolean;
  localMode?: boolean;
  active?: boolean;
  onActivate?: () => void;
  onTitleClick?: () => void;
  onOpenTerminal?: () => void;
}

const HISTORY_CACHE_FRESHNESS_MS = 3_000;

interface HistoryState {
  stack: string[];
  index: number;
}

type NavigationHistoryMode = 'push' | { moveIndex: number; navId: number };

function formatNavigationErrorToast(
  error: unknown,
  targetPath: string,
  t: ReturnType<typeof useI18n>['t'],
): string {
  if (!targetPath) {
    return getToastErrorMessage(error);
  }
  const normalized = getErrorMessage(error).toLowerCase();
  if (normalized.includes('not a directory')) {
    return t('sftp.nav.error.notDirectory', { path: targetPath });
  }
  const { category } = classifyError(error);
  if (
    category === 'not-found'
    || normalized.includes('cannot find the file specified')
    || normalized.includes('cannot find the path specified')
  ) {
    return t('sftp.nav.error.notFound', { path: targetPath });
  }
  if (category === 'permission') {
    return t('sftp.nav.error.permissionDenied', { path: targetPath });
  }
  return t('sftp.nav.error.openFailed', { path: targetPath });
}

export const SftpPane = React.forwardRef<HTMLDivElement, SftpPaneProps>(
  (
    {
      connection,
      side,
      actions,
      selectedPaths,
      onSelectedPathsChange,
      onVerifyHostKey,
      onReconnect,
      systemDropActive,
      systemDropHovered,
      localMode,
      active,
      onActivate,
      onTitleClick,
      onOpenTerminal,
    },
    ref,
  ) => {
    const { t } = useI18n();
    const tRef = useRef(t);
    tRef.current = t;
    const { error: toastError } = useToast();
    const mountedRef = useRef(true);
    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);
    const findShortcut = useAppStore((state) => state.shortcuts.findSftp ?? DEFAULT_SHORTCUTS.findSftp);
    const newFolderBinding = useAppStore((state) => state.shortcuts.sftpNewFolder ?? DEFAULT_SHORTCUTS.sftpNewFolder);
    const toggleHiddenBinding = useAppStore(
      (state) => state.shortcuts.sftpToggleHiddenFiles ?? DEFAULT_SHORTCUTS.sftpToggleHiddenFiles,
    );
    const openTerminalBinding = useAppStore(
      (state) => state.shortcuts.sftpOpenTerminalHere ?? DEFAULT_SHORTCUTS.sftpOpenTerminalHere,
    );
    const platform = getPlatform();
    const formatMenuShortcut = (binding: string): string =>
      binding ? getShortcutKeys(binding, platform).join(platform === 'macos' ? '' : '+') : '';
    const newFolderShortcutLabel = formatMenuShortcut(newFolderBinding);
    const toggleHiddenShortcutLabel = formatMenuShortcut(toggleHiddenBinding);
    const openTerminalShortcutLabel = formatMenuShortcut(openTerminalBinding);
    const paneRef = useRef<HTMLDivElement | null>(null);
    const defaultShowHiddenFiles = useAppStore((state) => state.sftpShowHiddenFiles);
    const canAcceptDrop = isPaneReadyForDrop(connection, side);
    const { active: activeDnd, over: overDnd } = useDndContext();
    const { setNodeRef, isOver } = useDroppable({
      id: `sftp-pane-${side}-${connection.id}`,
      data: { side },
      disabled: !canAcceptDrop,
    });

    const mergedRef = useCallback(
      (node: HTMLDivElement | null) => {
        paneRef.current = node;
        setNodeRef(node);
        if (typeof ref === 'function') {
          ref(node);
        } else if (ref) {
          ref.current = node;
        }
      },
      [setNodeRef, ref],
    );

    const isLocal = localMode ?? side === 'local';
    const activeDrag = activeDnd?.data.current as SftpDndPayload | undefined;
    const overDropData = overDnd?.data.current as { side?: SftpSide; targetPath?: string } | undefined;
    const isTargetingSubdirectory = overDropData?.side === side && Boolean(overDropData?.targetPath);
    const canAcceptActiveDrag = canAcceptDrop && !!activeDrag && activeDrag.side !== side && !isTargetingSubdirectory;
    const path = side === 'local' ? connection.localPath : connection.remotePath;
    const entries = side === 'local' ? connection.localEntries : connection.remoteEntries;
    const pane = side === 'local' ? connection.localPane : connection.remotePane;
    const showHiddenFiles = pane.showHiddenFiles ?? defaultShowHiddenFiles;
    const revealPath = pane.revealRequest && selectedPaths.has(pane.revealRequest.path) ? pane.revealRequest.path : undefined;
    const visibleEntries = useMemo(
      () => (showHiddenFiles ? entries : entries.filter((entry) => !entry.name.startsWith('.')
        || entry.path === revealPath)),
      [entries, revealPath, showHiddenFiles],
    );
    const connecting = connection.connectionAttemptIds?.[side] !== undefined;
    const loading = connecting
      || (side === 'local' ? connection.localLoading : connection.remoteLoading);
    const restorePending = !connecting && !isLocal && connection.restorePending?.[side] === true;
    const [refreshing, setRefreshing] = useState(false);
    const refreshRunIdRef = useRef(0);
    const isRefreshing = refreshing && !connecting && !restorePending;
    const error = restorePending ? t('sftp.restore.disconnected') : side === 'local' ? connection.localError : connection.remoteError;
    const isHostKeyError = !isLocal && pane.hostKeyError;
    const localBookmarks = useSftpStore((state) => state.localBookmarks);
    const hydrateLocalBookmarks = useSftpStore((state) => state.hydrateLocalBookmarks);
    const bookmarks = isLocal ? localBookmarks : connection.remoteBookmarks[side];
    const selectedPathsRef = useRef(selectedPaths);
    selectedPathsRef.current = selectedPaths;

    useEffect(() => {
      if (isLocal) {
        void hydrateLocalBookmarks();
      }
    }, [hydrateLocalBookmarks, isLocal]);

    const { loadLocalDirectory } = useLocalDirectory(connection, side);
    const { loadRemoteDirectory } = useSftpConnection(connection, side);
    const { id: connectionId } = connection;
    const toggleShowHiddenFiles = useCallback((): void => {
      useSftpStore.getState().setPaneState(connectionId, side, (prev) => ({
        showHiddenFiles: !(prev.showHiddenFiles ?? useAppStore.getState().sftpShowHiddenFiles),
      }));
    }, [connectionId, side]);

    const [history, setHistory] = useState<HistoryState>({
      stack: [path],
      index: 0,
    });
    // Mirror of `history` for event handlers: reading the ref keeps back /
    // forward navigation out of setState updaters, so StrictMode's double
    // invocation cannot fire the directory load twice.
    const historyRef = useRef(history);
    const updateHistory = useCallback((next: HistoryState): void => {
      historyRef.current = next;
      setHistory(next);
    }, []);

    // The pane mounts with an empty path and the real path only arrives once
    // the first directory load resolves. Sync that first entry so navigating
    // back can never land on the empty path.
    const initialPathSyncedRef = useRef(false);
    const failedTargetPathRef = useRef<string | undefined>(undefined);
    const pendingHistoryIndexRef = useRef<number | undefined>(undefined);
    const historyNavigationIdRef = useRef(0);
    const paneSourceKey = isLocal
      ? 'local'
      : `remote:${getSftpPaneConnectionKey(connection, side)}`;
    const paneSourceKeyRef = useRef(paneSourceKey);
    paneSourceKeyRef.current = paneSourceKey;
    const previousPaneSourceKeyRef = useRef(paneSourceKey);

    useEffect(() => {
      if (previousPaneSourceKeyRef.current === paneSourceKey) return;
      previousPaneSourceKeyRef.current = paneSourceKey;
      initialPathSyncedRef.current = Boolean(path);
      failedTargetPathRef.current = undefined;
      historyNavigationIdRef.current += 1;
      pendingHistoryIndexRef.current = undefined;
      refreshRunIdRef.current += 1;
      setRefreshing(false);
      updateHistory({ stack: [path], index: 0 });
    }, [paneSourceKey, path, updateHistory]);

    useEffect(() => {
      if (!error) {
        failedTargetPathRef.current = undefined;
      }
    }, [error]);

    useEffect(() => {
      if (initialPathSyncedRef.current || !path) return;
      initialPathSyncedRef.current = true;
      const current = historyRef.current;
      if (current.index === 0 && current.stack.length === 1 && current.stack[0] !== path) {
        updateHistory({ stack: [path], index: 0 });
      }
    }, [path, updateHistory]);
    const [fileContextMenu, setFileContextMenu] = useState<{
      x: number;
      y: number;
      entry: FileEntry;
    } | null>(null);
    const [blankContextMenu, setBlankContextMenu] = useState<{
      x: number;
      y: number;
    } | null>(null);
    const [batchDeleteTargets, setBatchDeleteTargets] = useState<FileEntry[]>([]);
    const [showSearch, setShowSearch] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const searchInputRef = useRef<HTMLInputElement>(null);
    const breadcrumbRef = useRef<PathBreadcrumbHandle>(null);

    useEffect(() => {
      if (showSearch && searchInputRef.current) {
        searchInputRef.current.focus();
      }
    }, [showSearch]);

    // The filter only applies to the directory it was typed in. A path change
    // dismisses it entirely so both entering a folder and navigating through
    // history start with the full listing and the compact toolbar.
    useEffect(() => {
      setShowSearch(false);
      setSearchQuery('');
    }, [path, pane.revealRequest]);

    // Escape dismisses the search the same way the search icon does (clear +
    // collapse). It stands down while a context/bookmark menu owns the key so
    // the menu still handles its own Escape first.
    useEffect(() => {
      if (!showSearch || fileContextMenu || blankContextMenu) {
        return;
      }
      const handleKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape' && !event.defaultPrevented
          && event.target instanceof Element && paneRef.current?.contains(event.target)
          && !event.target.closest('[role="dialog"], [role="alertdialog"]')) {
          event.preventDefault();
          setShowSearch(false);
          setSearchQuery('');
        }
      };
      document.addEventListener('keydown', handleKeyDown);
      return () => document.removeEventListener('keydown', handleKeyDown);
    }, [blankContextMenu, fileContextMenu, showSearch]);

    useEffect(() => {
      const openSearch = (): void => {
        const focusedPane = document.activeElement?.closest('[data-sftp-pane]');
        if (focusedPane ? focusedPane !== paneRef.current : (active !== undefined ? !active : side !== 'local')) return;
        setShowSearch(true);
        searchInputRef.current?.focus();
      };
      document.addEventListener('shellspan:find-sftp', openSearch);
      return () => document.removeEventListener('shellspan:find-sftp', openSearch);
    }, [active, side]);

    useEffect(() => {
      if (connecting || restorePending || pane.locationRequest) return;
      if (isLocal) {
        loadLocalDirectory(path);
      } else {
        loadRemoteDirectory(path);
      }
    }, [connecting, isLocal, loadLocalDirectory, loadRemoteDirectory, restorePending]);

    const triggerRefresh = useCallback((): void => {
      historyNavigationIdRef.current += 1;
      pendingHistoryIndexRef.current = undefined;
      const runId = ++refreshRunIdRef.current;
      const startSourceKey = paneSourceKeyRef.current;
      const finish = (): void => {
        if (
          mountedRef.current
          && refreshRunIdRef.current === runId
          && paneSourceKeyRef.current === startSourceKey
        ) {
          setRefreshing(false);
        }
      };
      try {
        const result = actions.onRefresh();
        if (result && typeof result.then === 'function') {
          setRefreshing(true);
          void result.finally(finish);
        }
      } catch {
        finish();
      }
    }, [actions]);

    const navigateTo = useCallback(
      (
        target: string,
        historyMode: NavigationHistoryMode = 'push',
        location?: SftpLocationRequest,
      ): void => {
        const store = useSftpStore.getState();
        const current = store.connections.find(({ id }) => id === connectionId);
        const currentPane = side === 'local' ? current?.localPane : current?.remotePane;
        if (location && currentPane?.locationRequest !== location) return;
        if (!location && currentPane?.locationRequest) {
          store.setPaneState(connectionId, side, { locationRequest: undefined });
        }
        const currentPath = side === 'local' ? current?.localPath : current?.remotePath;
        const currentError = side === 'local' ? current?.localError : current?.remoteError;
        const preserveCurrentOnError = Boolean(currentPath)
          && !currentError
          && !restorePending
          && target !== currentPath;

        if (!preserveCurrentOnError) {
          onSelectedPathsChange(new Set());
        }
        if (historyMode === 'push') {
          historyNavigationIdRef.current += 1;
          pendingHistoryIndexRef.current = undefined;
        }
        refreshRunIdRef.current += 1;
        setRefreshing(false);

        const startSourceKey = paneSourceKeyRef.current;
        const isCurrentNavigationContext = (): boolean =>
          mountedRef.current && paneSourceKeyRef.current === startSourceKey;

        const loadOptions = {
          preserveCurrentOnError,
          ...(historyMode !== 'push' ? { skipRevalidateWithinMs: HISTORY_CACHE_FRESHNESS_MS } : {}),
        };
        const loadPromise = isLocal
          ? loadLocalDirectory(target, isCurrentNavigationContext, { preserveCurrentOnError })
          : location
            ? loadRemoteDirectory(
              target,
              () => {
                if (!isCurrentNavigationContext()) return false;
                const latest = useSftpStore.getState().connections.find(({ id }) => id === connectionId);
                return latest !== undefined && getSftpPaneSource(latest, side) === 'remote'
                  && getSftpPaneConnectionKey(latest, side) === location.routeKey;
              },
              location,
              { preserveCurrentOnError },
            )
            : loadRemoteDirectory(target, isCurrentNavigationContext, undefined, loadOptions);

        void loadPromise.then((result) => {
          const isCurrentHistoryMove =
            historyMode !== 'push' && historyNavigationIdRef.current === historyMode.navId;
          if (!result || result.status === 'ignored' || !isCurrentNavigationContext()) {
            if (isCurrentHistoryMove) {
              pendingHistoryIndexRef.current = undefined;
            }
            return;
          }
          if (historyMode === 'push' || isCurrentHistoryMove) {
            pendingHistoryIndexRef.current = undefined;
          }
          if (result.status === 'preserved-error') {
            toastError(formatNavigationErrorToast(result.error, target, tRef.current));
            return;
          }
          if (result.status === 'error') {
            failedTargetPathRef.current = target;
            return;
          }
          failedTargetPathRef.current = undefined;
          if (preserveCurrentOnError && !location) {
            onSelectedPathsChange(new Set());
          }
          if (historyMode === 'push') {
            const latestHistory = historyRef.current;
            const stack = latestHistory.stack.slice(0, latestHistory.index + 1);
            if (stack[stack.length - 1] !== result.path) {
              const nextStack = [...stack, result.path].slice(-200);
              updateHistory({ stack: nextStack, index: nextStack.length - 1 });
            }
          } else {
            const latestHistory = historyRef.current;
            if (historyMode.moveIndex >= 0 && historyMode.moveIndex < latestHistory.stack.length) {
              updateHistory({ ...latestHistory, index: historyMode.moveIndex });
            }
          }
        });
      },
      [connectionId, isLocal, loadLocalDirectory, loadRemoteDirectory, onSelectedPathsChange, restorePending, side, toastError, updateHistory],
    );

    useEffect(() => {
      const request = pane.locationRequest;
      if (!request || connecting || restorePending || isLocal) return;
      navigateTo(request.path, 'push', request);
    }, [connecting, isLocal, navigateTo, pane.locationRequest, restorePending]);

    const retryNavigation = (): void => {
      const retryTarget = pane.locationRequest?.path ?? failedTargetPathRef.current ?? path;
      navigateTo(retryTarget, 'push', pane.locationRequest);
    };

    useEffect(() => {
      const handleOpenPath = (event: Event): void => {
        const detail = (
          event as CustomEvent<{
            connectionId?: string;
            side?: SftpSide;
            path?: string;
            preserveSelection?: boolean;
          }>
        ).detail;
        if (detail?.connectionId !== connection.id || detail.side !== side || !detail.path) return;
        if (detail.preserveSelection) {
          if (isLocal) {
            loadLocalDirectory(detail.path);
          } else {
            loadRemoteDirectory(detail.path);
          }
          return;
        }
        navigateTo(detail.path);
      };
      document.addEventListener('shellspan:open-sftp-path', handleOpenPath);
      return () => document.removeEventListener('shellspan:open-sftp-path', handleOpenPath);
    }, [connection.id, isLocal, loadLocalDirectory, loadRemoteDirectory, navigateTo, side]);

    const goBack = useCallback((): void => {
      const current = historyRef.current;
      const baseIndex = pendingHistoryIndexRef.current ?? current.index;
      if (baseIndex <= 0) return;
      const nextIndex = baseIndex - 1;
      const navId = ++historyNavigationIdRef.current;
      pendingHistoryIndexRef.current = nextIndex;
      navigateTo(current.stack[nextIndex], { moveIndex: nextIndex, navId });
    }, [navigateTo]);

    const goForward = useCallback((): void => {
      const current = historyRef.current;
      const baseIndex = pendingHistoryIndexRef.current ?? current.index;
      if (baseIndex >= current.stack.length - 1) return;
      const nextIndex = baseIndex + 1;
      const navId = ++historyNavigationIdRef.current;
      pendingHistoryIndexRef.current = nextIndex;
      navigateTo(current.stack[nextIndex], { moveIndex: nextIndex, navId });
    }, [navigateTo]);

    const handleParentDirectory = useCallback((): void => {
      navigateTo(isLocal ? parentPortablePath(path) : parentPosixPath(path));
    }, [isLocal, path, navigateTo]);

    useEffect(() => {
      const isTargetPane = (fallbackSide: SftpSide = 'local'): boolean => {
        const focusedPane = document.activeElement?.closest('[data-sftp-pane]');
        if (focusedPane) return focusedPane === paneRef.current;
        if (active !== undefined) return active;
        return side === fallbackSide;
      };
      const handleRefresh = (): void => {
        if (!isTargetPane() || connecting || restorePending) return;
        triggerRefresh();
      };
      const handleNewFolder = (): void => {
        if (!isTargetPane() || connecting || restorePending) return;
        actions.onNewFolder();
      };
      const handleFocusPath = (): void => {
        if (!isTargetPane()) return;
        breadcrumbRef.current?.startEditing();
      };
      const handleParent = (): void => {
        if (!isTargetPane() || connecting || restorePending || !path) return;
        handleParentDirectory();
      };
      const handleOpenTerminal = (): void => {
        if (!isTargetPane('remote') || !onOpenTerminal) return;
        onOpenTerminal();
      };
      const handleToggleHiddenFiles = (): void => {
        if (!isTargetPane()) return;
        toggleShowHiddenFiles();
      };
      document.addEventListener('shellspan:sftp-refresh', handleRefresh);
      document.addEventListener('shellspan:sftp-new-folder', handleNewFolder);
      document.addEventListener('shellspan:sftp-focus-path', handleFocusPath);
      document.addEventListener('shellspan:sftp-parent-directory', handleParent);
      document.addEventListener('shellspan:sftp-open-terminal-here', handleOpenTerminal);
      document.addEventListener('shellspan:sftp-toggle-hidden-files', handleToggleHiddenFiles);
      return () => {
        document.removeEventListener('shellspan:sftp-refresh', handleRefresh);
        document.removeEventListener('shellspan:sftp-new-folder', handleNewFolder);
        document.removeEventListener('shellspan:sftp-focus-path', handleFocusPath);
        document.removeEventListener('shellspan:sftp-parent-directory', handleParent);
        document.removeEventListener('shellspan:sftp-open-terminal-here', handleOpenTerminal);
        document.removeEventListener('shellspan:sftp-toggle-hidden-files', handleToggleHiddenFiles);
      };
    }, [actions, active, connecting, handleParentDirectory, isLocal, onOpenTerminal, path, restorePending, side, toggleShowHiddenFiles, triggerRefresh]);

    const handleDoubleClick = useCallback(
      (entry: FileEntry): void => {
        // Symlinks may point at a directory; try navigating and let a failure
        // surface through the pane's existing error state.
        if (entry.kind === 'directory' || entry.kind === 'symlink') {
          navigateTo(entry.path);
          return;
        }
        if (entry.kind === 'file') {
          void actions.onPreview(entry);
        }
      },
      [actions, navigateTo],
    );

    const handleFileContextMenu = useCallback(
      (entry: FileEntry, e: React.MouseEvent): void => {
        e.preventDefault();
        e.stopPropagation();
        const currentSelection = selectedPathsRef.current;
        if (!currentSelection.has(entry.path)) {
          onSelectedPathsChange(pane.batchMode ? new Set([...currentSelection, entry.path]) : new Set([entry.path]));
        }
        setBlankContextMenu(null);
        setFileContextMenu({ x: e.clientX, y: e.clientY, entry });
      },
      [onSelectedPathsChange, pane.batchMode],
    );

    const handleBlankContextMenu = useCallback((e: React.MouseEvent): void => {
      e.preventDefault();
      e.stopPropagation();
      setFileContextMenu(null);
      setBlankContextMenu({ x: e.clientX, y: e.clientY });
    }, []);

    const paneTitle = isLocal ? t('sftp.local') : side === 'local' ? (connection.leftTitle ?? connection.title) : connection.title;
    const username = isLocal ? undefined : getSftpPaneConnection(connection, side).username;
    const accountLabel = username ? t('sftp.source.currentAccount', { username }) : undefined;
    const account = username && (
      <>
        <Separator
          render={<span />}
          orientation="vertical"
          aria-hidden="true"
          className="mx-0.5 h-3.5 data-vertical:self-center"
        />
        <span className="flex min-w-0 max-w-3/5 shrink-0 items-center gap-1 text-xs font-normal text-app-text-soft">
          <UserRoundIcon aria-hidden="true" data-icon="inline-start" className="size-3 shrink-0" />
          <bdi className="truncate">{username}</bdi>
        </span>
      </>
    );

    const normalizedFilterQuery = searchQuery.trim().toLowerCase();
    const filteredVisibleEntries = useMemo(() => {
      if (!normalizedFilterQuery) return visibleEntries;
      return visibleEntries.filter((entry) => entry.name.toLowerCase().includes(normalizedFilterQuery));
    }, [normalizedFilterQuery, visibleEntries]);
    const selectedEntries = useMemo(
      () => filteredVisibleEntries.filter((entry) => selectedPaths.has(entry.path)),
      [filteredVisibleEntries, selectedPaths],
    );
    const selectedEntryPaths = useMemo(() => selectedEntries.map((entry) => entry.path), [selectedEntries]);
    const pathOccupancyRevision = useTransferStore((state) => state.pathOccupancyRevision);
    const selectionBusy = useMemo(
      () => !isLocal && hasActivePathOperation(getSftpPaneConnectionKey(connection, side), selectedEntryPaths),
      // The revision changes only when active path ownership can change.
      [connection, isLocal, pathOccupancyRevision, selectedEntryPaths, side],
    );
    const singleSelection = selectedEntries.length === 1 ? selectedEntries[0] : undefined;
    const isCurrentPathBookmarked = path ? bookmarks.includes(path) : false;
    const revealLabelKey = platform === 'macos'
      ? 'ai.path.revealFinder'
      : platform === 'windows'
        ? 'ai.path.revealExplorer'
        : 'ai.path.revealFileManager';
    const handleRemoveBookmark = useCallback(
      (bookmarkPath: string): void => {
        if (isLocal) {
          useSftpStore.getState().removeLocalBookmark(bookmarkPath);
        } else {
          useSftpStore.getState().removeRemoteBookmark(connectionId, side, bookmarkPath);
        }
      },
      [connectionId, isLocal, side],
    );

    const handleSelectAll = useCallback((): void => {
      onSelectedPathsChange(new Set(filteredVisibleEntries.map((entry) => entry.path)));
    }, [filteredVisibleEntries, onSelectedPathsChange]);

    const handleExitBatchMode = useCallback((): void => {
      actions.onToggleBatchMode();
    }, [actions]);

    useEffect(() => {
      if (!pane.batchMode || fileContextMenu || blankContextMenu || batchDeleteTargets.length > 0) {
        return;
      }

      const handleKeyDown = (event: KeyboardEvent): void => {
        if (
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          !(event.target instanceof Element && event.target.closest('[role="dialog"], [role="alertdialog"]'))
        ) {
          handleExitBatchMode();
        }
      };
      document.addEventListener('keydown', handleKeyDown);
      return () => document.removeEventListener('keydown', handleKeyDown);
    }, [batchDeleteTargets.length, blankContextMenu, fileContextMenu, handleExitBatchMode, pane.batchMode]);

    const handleFileContextMenuAction = useCallback(
      (action: SftpFileContextMenuAction, targets?: FileEntry[]): void => {
        switch (action) {
          case 'open': {
            const target = selectedEntries[0];
            if (target && (target.kind === 'directory' || target.kind === 'symlink')) {
              navigateTo(target.path);
            }
            break;
          }
          case 'openWithDefaultEditor':
            void actions.onOpenWithDefaultEditor(singleSelection);
            break;
          case 'revealInFileManager':
            void actions.onRevealInFileManager?.(singleSelection?.path);
            break;
          case 'preview':
            void actions.onPreview(singleSelection);
            break;
          case 'download':
            if (selectedEntries.length > 1) {
              void actions.onBatchDownload(selectedEntries);
            } else {
              void actions.onDownload(singleSelection);
            }
            break;
          case 'batchMode':
            actions.onToggleBatchMode();
            break;
          case 'rename':
            actions.onRename(singleSelection);
            break;
          case 'copy':
            actions.onCopy(singleSelection);
            break;
          case 'delete':
            // The confirmation dialog snapshots its targets while open; prefer
            // that snapshot over the live selection, which may have changed.
            void actions.onDelete(targets?.length ? targets : selectedEntries);
            break;
          case 'copyName':
            void actions.onCopyName(singleSelection);
            break;
          case 'copyPath':
            void actions.onCopyPath(singleSelection);
            break;
          case 'copyContainingDirectory':
            void actions.onCopyContainingDirectory(singleSelection);
            break;
          case 'newFile':
            actions.onNewFile();
            break;
          case 'newFolder':
            actions.onNewFolder();
            break;
          case 'uploadFile':
            void actions.onUploadFiles();
            break;
          case 'uploadFolder':
            void actions.onUploadFolders();
            break;
          case 'editPermissions':
            actions.onEditPermissions(singleSelection);
            break;
          case 'properties':
            actions.onProperties(singleSelection);
            break;
          case 'bookmark':
            actions.onToggleBookmark(singleSelection?.path);
            break;
          case 'refresh':
            triggerRefresh();
            break;
        }
      },
      [actions, navigateTo, selectedEntries, singleSelection, triggerRefresh],
    );

    const handleBlankContextMenuAction = useCallback(
      (action: SftpBlankContextMenuAction): void => {
        switch (action) {
          case 'newFile':
            actions.onNewFile();
            break;
          case 'newFolder':
            actions.onNewFolder();
            break;
          case 'uploadFile':
            void actions.onUploadFiles();
            break;
          case 'uploadFolder':
            void actions.onUploadFolders();
            break;
          case 'paste':
            void actions.onPaste();
            break;
          case 'copyCurrentDirectoryPath':
            void actions.onCopyCurrentDirectoryPath();
            break;
          case 'batchMode':
            actions.onToggleBatchMode();
            break;
          case 'refresh':
            triggerRefresh();
            break;
          case 'bookmark':
            actions.onToggleBookmark(path);
            break;
          case 'revealInFileManager':
            void actions.onRevealInFileManager?.(path);
            break;
        }
      },
      [actions, path, triggerRefresh],
    );

    const handleBookmarkNavigate = useCallback(
      (target: string) => {
        navigateTo(target);
      },
      [navigateTo],
    );

    const canGoBack = history.index > 0;
    const canGoForward = history.index < history.stack.length - 1;
    const canGoParent = Boolean(path) && !(isLocal ? isPortableRootPath(path) : isPosixRootPath(path));
    const filteredMatchCount = filteredVisibleEntries.length;
    const handleClearFilter = useCallback((): void => {
      setSearchQuery('');
      searchInputRef.current?.focus();
    }, []);
    const activeDragLabel = useMemo(() => {
      if (!activeDrag || activeDrag.side === side) return t('sftp.dropHint');
      const sourceIsLocal = getSftpPaneSource(connection, activeDrag.side) === 'local';
      const count = activeDrag.entries.length;
      if (sourceIsLocal && !isLocal) return t('sftp.drop.uploadCount', { count });
      if (!sourceIsLocal && isLocal) return t('sftp.drop.downloadCount', { count });
      return t('sftp.drop.copyCount', { count });
    }, [activeDrag, connection, isLocal, side, t]);
    const systemDropLabel = isLocal ? t('sftp.drop.copyHere') : t('sftp.drop.uploadHere');

    return (
      <div
        ref={mergedRef}
        data-sftp-pane={side}
        data-active={active ? 'true' : undefined}
        onFocusCapture={onActivate}
        onPointerDownCapture={onActivate}
        onKeyDown={(event) => {
          if (event.defaultPrevented || event.repeat || event.nativeEvent.isComposing
            || (event.target as Element).closest('[role="dialog"], [role="alertdialog"]')) return;
          if (eventMatchesShortcut(event.nativeEvent, findShortcut)) {
            event.preventDefault();
            setShowSearch(true);
            searchInputRef.current?.focus();
          }
        }}
        aria-busy={connecting || undefined}
        className="flex h-full flex-col overflow-hidden bg-app-surface"
      >
        {/* Title bar */}
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-app-border/50 bg-app-surface px-1">
          {onTitleClick ? (
            <Button
              variant="ghost"
              size="xs"
              onClick={onTitleClick}
              disabled={connecting}
              aria-label={t('sftp.source.switch')}
              aria-description={accountLabel}
              className="h-7 min-w-0 max-w-[70%] justify-start px-1"
            >
              <span className="truncate text-sm font-semibold">{paneTitle}</span>
              {account}
              <ChevronsUpDownIcon data-icon="inline-end" />
            </Button>
          ) : (
            <div className="flex min-w-0 items-center gap-1">
              <span className="truncate text-sm font-semibold text-app-text">{paneTitle}</span>
              {account}
            </div>
          )}
          <div className="ml-auto flex min-w-0 items-center justify-end gap-1.5">
            {/* Clip without scrolling so focusing the input during expansion
                keeps the search icon against the left edge. */}
            <div
              data-slot="sftp-filter"
              className={cn(
                'relative h-7 min-w-7 overflow-clip rounded-lg transition-[width,background-color,box-shadow] duration-200 ease-out',
                showSearch
                  ? 'w-40 bg-app-surface-muted/85 hover:bg-app-surface-muted focus-within:bg-app-surface dark:bg-app-surface-muted/80 dark:hover:bg-app-surface-muted dark:focus-within:bg-app-surface-muted after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:inset-ring-1 after:inset-ring-app-border/75 dark:after:inset-ring-app-border focus-within:after:inset-ring-ring dark:focus-within:after:inset-ring-ring'
                  : 'w-7 bg-transparent',
              )}
            >
              <div className="flex h-full w-full items-center">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => {
                    if (showSearch) {
                      setShowSearch(false);
                      setSearchQuery('');
                    } else {
                      setShowSearch(true);
                    }
                  }}
                  className={cn(
                    'shrink-0',
                    showSearch
                      ? 'h-7 w-[26px] rounded-none pl-2 pr-1 text-app-text-soft hover:bg-transparent hover:text-app-text [&_svg]:size-3.5'
                      : 'size-7 rounded text-app-text-soft hover:text-app-text',
                  )}
                  aria-label={showSearch ? t('sftp.hideFilter') : t('sftp.showFilter')}
                  data-shortcut-action="findSftp"
                >
                  <SearchIcon />
                </Button>
                <div
                  className={cn(
                    'flex min-w-0 flex-1 items-center transition-opacity duration-150',
                    showSearch ? 'opacity-100 delay-75' : 'opacity-0',
                  )}
                >
                  <input
                    ref={searchInputRef}
                    type="text"
                    autoComplete="off"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t('sftp.filter')}
                    aria-label={t('sftp.filter')}
                    tabIndex={showSearch ? 0 : -1}
                    className={cn(
                      'h-full min-w-0 flex-1 bg-transparent text-xs leading-none text-app-text placeholder:text-app-text-soft/65 outline-none',
                      searchQuery ? 'pr-0.5' : 'pr-2',
                    )}
                  />
                  {showSearch && normalizedFilterQuery && (
                    <span
                      data-slot="sftp-filter-count"
                      className="shrink-0 pr-1 text-[11px] leading-none text-app-text-soft/80 tabular-nums"
                    >
                      {filteredMatchCount}/{visibleEntries.length}
                    </span>
                  )}
                  {showSearch && searchQuery && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={handleClearFilter}
                      className="mr-1 size-4 shrink-0 rounded-full text-app-text-soft/80 hover:bg-app-border/40 hover:text-app-text [&_svg]:size-3"
                      aria-label={t('sftp.clearFilter')}
                    >
                      <XIcon />
                    </Button>
                  )}
                </div>
              </div>
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger
                disabled={connecting || restorePending || !path || Boolean(error)}
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7 shrink-0 rounded text-app-text-soft hover:text-app-text"
                    aria-label={t('sftp.actions')}
                  />
                }
              >
                <PlusIcon aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-auto min-w-32">
                <DropdownMenuItem size="sm" className="[&_svg:not([class*='size-'])]:size-3.5" onClick={() => actions.onNewFile()}>
                  <FilePlusIcon aria-hidden="true" />
                  {t('sftp.contextMenu.newFile')}
                </DropdownMenuItem>
                <DropdownMenuItem size="sm" className="[&_svg:not([class*='size-'])]:size-3.5" onClick={() => actions.onNewFolder()}>
                  <FolderPlusIcon aria-hidden="true" />
                  {t('common.newFolder')}
                  {newFolderShortcutLabel && (
                    <DropdownMenuShortcut aria-hidden="true" className="pl-4">{newFolderShortcutLabel}</DropdownMenuShortcut>
                  )}
                </DropdownMenuItem>
                {!isLocal && (
                  <>
                    <DropdownMenuSeparator inset />
                    <DropdownMenuItem size="sm" className="[&_svg:not([class*='size-'])]:size-3.5" onClick={() => void actions.onUploadFiles()}>
                      <UploadIcon aria-hidden="true" />
                      {t('sftp.contextMenu.uploadFile')}
                    </DropdownMenuItem>
                    <DropdownMenuItem size="sm" className="[&_svg:not([class*='size-'])]:size-3.5" onClick={() => void actions.onUploadFolders()}>
                      <FolderUpIcon aria-hidden="true" />
                      {t('sftp.contextMenu.uploadFolder')}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-7 shrink-0 rounded text-app-text-soft hover:text-app-text"
                    aria-label={t('common.more')}
                  />
                }
              >
                <EllipsisIcon aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-auto min-w-32">
                <DropdownMenuItem size="sm" className="[&_svg:not([class*='size-'])]:size-3.5" onClick={toggleShowHiddenFiles}>
                  {showHiddenFiles ? <EyeOffIcon aria-hidden="true" /> : <EyeIcon aria-hidden="true" />}
                  {t(showHiddenFiles ? 'sftp.hideHiddenFiles' : 'sftp.showHiddenFiles')}
                  {toggleHiddenShortcutLabel && (
                    <DropdownMenuShortcut aria-hidden="true" className="pl-4">{toggleHiddenShortcutLabel}</DropdownMenuShortcut>
                  )}
                </DropdownMenuItem>
                {isLocal && path && actions.onRevealInFileManager && (
                  <DropdownMenuItem
                    size="sm"
                    className="[&_svg:not([class*='size-'])]:size-3.5"
                    onClick={() => void actions.onRevealInFileManager?.(path)}
                  >
                    <FolderOpenIcon aria-hidden="true" />
                    {t(revealLabelKey)}
                  </DropdownMenuItem>
                )}
                {onOpenTerminal && (
                  <DropdownMenuItem size="sm" className="[&_svg:not([class*='size-'])]:size-3.5" onClick={onOpenTerminal}>
                    <SquareTerminalIcon aria-hidden="true" />
                    {t('sftp.openTerminalHere')}
                    {openTerminalShortcutLabel && (
                      <DropdownMenuShortcut aria-hidden="true" className="pl-4">{openTerminalShortcutLabel}</DropdownMenuShortcut>
                    )}
                  </DropdownMenuItem>
                )}
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger
                    disabled={connecting || restorePending}
                    className="px-2.5 py-1.5 text-xs leading-4 [&_svg:not([class*='size-'])]:size-3.5"
                  >
                    <BookmarkIcon
                      aria-hidden="true"
                      className={cn(isCurrentPathBookmarked && 'fill-current text-app-primary')}
                    />
                    {t('sftp.bookmarks')}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent
                    side="left"
                    className="max-h-[min(320px,calc(100vh-1rem))] w-auto min-w-36 max-w-52 overflow-x-hidden overflow-y-auto"
                  >
                    {path && (
                      <>
                        <DropdownMenuItem
                          size="sm"
                          className="[&_svg:not([class*='size-'])]:size-3.5"
                          onClick={() => actions.onToggleBookmark(path)}
                        >
                          {isCurrentPathBookmarked
                            ? <BookmarkMinusIcon aria-hidden="true" />
                            : <BookmarkPlusIcon aria-hidden="true" />}
                          {isCurrentPathBookmarked
                            ? t('sftp.contextMenu.bookmark.remove')
                            : t('sftp.contextMenu.bookmark.add')}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator inset />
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
                      bookmarks.map((bookmarkPath) => (
                        <div key={bookmarkPath} className="group/bookmark relative flex items-center">
                          <DropdownMenuItem
                            size="sm"
                            onClick={() => handleBookmarkNavigate(bookmarkPath)}
                            onKeyDown={(event) => {
                              if (event.key === 'Delete' || event.key === 'Backspace') {
                                event.preventDefault();
                                event.stopPropagation();
                                handleRemoveBookmark(bookmarkPath);
                              }
                            }}
                            className="pr-7 [&_svg:not([class*='size-'])]:size-3.5"
                          >
                            <BookmarkIcon aria-hidden="true" />
                            <span className="min-w-0 flex-1 truncate font-mono">{bookmarkPath}</span>
                          </DropdownMenuItem>
                          <button
                            type="button"
                            tabIndex={-1}
                            aria-label={t('sftp.bookmark.remove', { path: bookmarkPath })}
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              handleRemoveBookmark(bookmarkPath);
                            }}
                            className="absolute right-1 flex size-5 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 group-hover/bookmark:opacity-100 group-focus-within/bookmark:opacity-100"
                          >
                            <XIcon aria-hidden="true" className="size-3" />
                          </button>
                        </div>
                      ))
                    )}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* Navigation row */}
        <div
          data-slot="sftp-path-bar"
          data-shortcut-action="sftpFocusPath"
          data-shortcut-hint-placement="center-end"
          className="flex h-9 shrink-0 items-center gap-2 border-b border-app-border/50 bg-app-bg px-1"
        >
          <div className="flex items-center gap-1">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="[&_svg]:size-3.5"
                    onClick={goBack}
                    disabled={!canGoBack}
                    aria-label={t('sftp.nav.back')}
                  />
                }
              >
                <ChevronLeftIcon className={cn(!canGoBack && 'opacity-30')} />
              </TooltipTrigger>
              <TooltipContent>{t('sftp.nav.back')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="[&_svg]:size-3.5"
                    onClick={goForward}
                    disabled={!canGoForward}
                    aria-label={t('sftp.nav.forward')}
                  />
                }
              >
                <ChevronRightIcon className={cn(!canGoForward && 'opacity-30')} />
              </TooltipTrigger>
              <TooltipContent>{t('sftp.nav.forward')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="[&_svg]:size-3.5"
                    onClick={triggerRefresh}
                    disabled={connecting || restorePending}
                    aria-label={t('common.refresh')}
                    data-shortcut-action="sftpRefresh"
                  />
                }
              >
                <RefreshCwIcon className={cn(isRefreshing && 'animate-spin')} />
              </TooltipTrigger>
              <TooltipContent>{t('common.refresh')}</TooltipContent>
            </Tooltip>
          </div>

          <PathBreadcrumb ref={breadcrumbRef} path={path} pathKind={isLocal ? 'local' : 'remote'} onNavigate={navigateTo} className="flex-1" />
        </div>

        {/* File list */}
        <div className="relative flex-1 min-h-0">
          {canAcceptActiveDrag && isOver && (
            <div data-slot="sftp-drop-overlay" className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center border-2 border-dashed border-app-primary/70 bg-app-surface/80 p-6">
              <div className="flex max-w-full flex-col items-center gap-1.5 px-5 py-4 text-center text-app-text">
                <MoveDownIcon aria-hidden="true" className="size-8 text-app-primary" />
                <span className="text-sm font-semibold">{activeDragLabel}</span>
                {path && (
                  <span className="max-w-full truncate font-mono text-xs text-app-text-soft">
                    {path}
                  </span>
                )}
              </div>
            </div>
          )}
          {systemDropActive && systemDropHovered && (
            <div data-slot="sftp-system-drop-overlay" className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center border-2 border-dashed border-app-primary/70 bg-app-surface/80 p-6">
              <div className="flex max-w-full flex-col items-center gap-1.5 px-5 py-4 text-center text-app-text">
                <MoveDownIcon aria-hidden="true" className="size-8 text-app-primary" />
                <span className="text-sm font-semibold">{systemDropLabel}</span>
                {path && (
                  <span className="max-w-full truncate font-mono text-xs text-app-text-soft">
                    {path}
                  </span>
                )}
              </div>
            </div>
          )}
          {(connecting || (loading && entries.length === 0)) && (
            // top-8 keeps the file-list header (h-8) visible while loading.
            <div className="absolute inset-x-0 bottom-0 top-8 z-10 flex flex-col items-center justify-center gap-2 bg-app-surface">
              <Spinner />
              <span className="text-xs text-app-text-soft">
                {t(connecting ? 'sftp.status.connecting' : 'common.loading')}
              </span>
            </div>
          )}
          {error && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-app-surface p-4 text-center text-xs">
              <span className="text-app-error">{error}</span>
              <div className="flex items-center gap-2">
                {!restorePending && !isHostKeyError && (canGoBack || canGoParent) && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={canGoBack ? goBack : handleParentDirectory}
                  >
                    {canGoBack ? t('sftp.nav.back') : t('sftp.parentDirectory')}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={restorePending && onReconnect ? onReconnect : isHostKeyError && onVerifyHostKey ? () => onVerifyHostKey(retryNavigation) : retryNavigation}
                >
                  {restorePending ? t('sftp.restore.reconnect') : isHostKeyError ? t('sftp.hostKey.verify') : t('common.retry')}
                </Button>
              </div>
            </div>
          )}
          {pane.batchMode && (
            <div className="absolute bottom-3 left-1/2 z-20 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-1 overflow-x-auto rounded-lg border border-app-border bg-app-surface px-2 py-1.5 shadow-[var(--shadow-dialog)]">
              <span className="whitespace-nowrap px-1 text-xs font-medium text-app-text">
                {t('sftp.selection.selectedCount', {
                  count: selectedEntries.length,
                })}
              </span>
              <span className="mx-1 h-4 w-px shrink-0 bg-app-border" />
              <Button variant="ghost" size="xs" onClick={handleSelectAll}>
                {t('sftp.selection.selectAll')}
              </Button>
              <Button variant="ghost" size="xs" onClick={handleExitBatchMode}>
                {t('common.cancel')}
              </Button>
              {isLocal ? (
                <>
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => actions.onCopy(selectedEntries)}
                    disabled={selectedEntries.length === 0}
                  >
                    {t('sftp.contextMenu.copy')}
                  </Button>
                  <Button
                    variant="destructive"
                    size="xs"
                    onClick={() => setBatchDeleteTargets([...selectedEntries])}
                    disabled={selectedEntries.length === 0}
                  >
                    {t('common.delete')}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    variant="default"
                    size="xs"
                    onClick={() => void actions.onBatchDownload(selectedEntries)}
                    disabled={selectedEntries.length === 0 || selectionBusy}
                  >
                    {t('common.download')}
                  </Button>
                  <Button
                    variant="destructive"
                    size="xs"
                    onClick={() => setBatchDeleteTargets([...selectedEntries])}
                    disabled={selectedEntries.length === 0 || selectionBusy}
                  >
                    {t('common.delete')}
                  </Button>
                </>
              )}
            </div>
          )}
          {!error && (
            <SftpFileList
              entries={filteredVisibleEntries}
              entriesPreFiltered
              resolvedOwners={isLocal ? undefined : connection.resolvedOwners?.[side]}
              side={side}
              localMode={isLocal}
              selectedPaths={selectedPaths}
              revealRequest={pane.revealRequest}
              filterQuery={searchQuery}
              batchMode={pane.batchMode}
              currentPath={path}
              onSelect={onSelectedPathsChange}
              onDoubleClick={handleDoubleClick}
              onContextMenu={handleFileContextMenu}
              onBlankContextMenu={handleBlankContextMenu}
              onParentDirectory={handleParentDirectory}
              onClearFilter={handleClearFilter}
              onRenameEntry={(entry) => {
                const isBusy = !isLocal && hasActivePathOperation(getSftpPaneConnectionKey(connection, side), [entry.path]);
                if (!isBusy) actions.onRename(entry);
              }}
              onDeleteEntries={(targets) => {
                if (targets.length === 0) return;
                const isBusy = !isLocal && hasActivePathOperation(
                  getSftpPaneConnectionKey(connection, side),
                  targets.map((entry) => entry.path),
                );
                if (!isBusy) {
                  setBatchDeleteTargets([...targets]);
                }
              }}
              onVisibleFilesChange={actions.onVisibleFilesChange}
            />
          )}
        </div>

        <SftpFileContextMenu
          open={!!fileContextMenu}
          x={fileContextMenu?.x ?? 0}
          y={fileContextMenu?.y ?? 0}
          side={side}
          local={isLocal}
          selectedEntries={selectedEntries}
          isBookmarked={singleSelection ? bookmarks.includes(singleSelection.path) : false}
          batchMode={pane.batchMode}
          selectionBusy={selectionBusy}
          onClose={() => setFileContextMenu(null)}
          onAction={handleFileContextMenuAction}
        />

        <SftpBlankContextMenu
          open={!!blankContextMenu}
          x={blankContextMenu?.x ?? 0}
          y={blankContextMenu?.y ?? 0}
          side={side}
          local={isLocal}
          currentPath={path}
          hasClipboard={isLocal ? actions.hasLocalClipboard : !!connection.remoteClipboard}
          isBookmarked={isCurrentPathBookmarked}
          batchMode={pane.batchMode}
          onClose={() => setBlankContextMenu(null)}
          onAction={handleBlankContextMenuAction}
        />

        <ConfirmDeleteDialog
          open={batchDeleteTargets.length > 0}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setBatchDeleteTargets([]);
          }}
          title={t(isLocal ? 'sftp.trashConfirm.title' : 'sftp.deleteConfirm.title')}
          description={
            batchDeleteTargets.length === 1
              ? t(isLocal ? 'sftp.trashConfirm.single' : 'sftp.deleteConfirm.single', { name: batchDeleteTargets[0].name })
              : t(isLocal ? 'sftp.trashConfirm.multiple' : 'sftp.deleteConfirm.multiple', { count: batchDeleteTargets.length })
          }
          onConfirm={() => {
            const targets = batchDeleteTargets;
            setBatchDeleteTargets([]);
            void actions.onDelete(targets);
          }}
        />
      </div>
    );
  },
);
SftpPane.displayName = 'SftpPane';
