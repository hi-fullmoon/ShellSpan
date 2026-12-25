import { Fragment, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type WheelEvent } from 'react';
import type { EditorState } from '@codemirror/state';
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FileDiffIcon,
  FileIcon,
  FolderTreeIcon,
  InfoIcon,
  RotateCwIcon,
  SearchIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import type { TurnFileChangesSummary } from '@/components/ai/workspace/ai-turn-changes-summary';
import type { CodeEditorHandle } from '@/components/code-editor/code-editor';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PanelEmptyState, Spinner } from '@/components/ui/empty-state';
import { RESIZABLE_HANDLE_CLASS_NAME } from '@/components/ui/resizable';
import { splitPaneDividerClassName } from '@/components/ui/split-pane';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import { writeClipboardText } from '@/lib/clipboard';
import {
  invokeOpenPath,
  invokeReadLocalFileForEdit,
  invokeRevealPath,
  invokeStatLocalFile,
  invokeWriteLocalFile,
  isTauriRuntime,
} from '@/lib/ipc/tauri';
import { getSftpCodeLanguageLabel } from '@/lib/sftp/sftp-code-highlight';
import { createPreviewDataUrl, getSftpPreviewDescriptor } from '@/lib/sftp/sftp-preview';
import { countTextLines, formatPrettyJson } from '@/lib/sftp/sftp-preview-text';
import { parseDelimitedTable } from '@/lib/sftp/sftp-rich-preview';
import { formatSize } from '@/lib/sftp/sftp-utils';
import { cn } from '@/lib/utils';
import {
  buildLocalDocumentKey,
  useCodeEditorDocumentStore,
} from '@/stores/codeEditorDocumentStore';
import {
  AGENT_WORKSPACE_FILE_EXPLORER_DEFAULT_WIDTH,
  AGENT_WORKSPACE_FILE_EXPLORER_MAX_WIDTH,
  AGENT_WORKSPACE_FILE_EXPLORER_MIN_WIDTH,
  agentWorkspaceFileTabId,
  useAgentWorkspaceStore,
} from '@/stores/agentWorkspaceStore';
import type { FileEditReadOnlyReason, ReadEditableFileResponse } from '@/types';
import {
  SftpPreviewNotice,
  SftpPreviewScrollArea,
  sftpPreviewToolbarToggleActiveClassName,
} from '@/components/sftp/sftp-preview-layout';
import {
  ArchivePreview,
  MarkdownPreview,
  OfficeDocumentPreview,
  StructuredDataPreview,
  type PreviewTabsViewMode,
  type TextPreviewPreferences,
} from '@/components/sftp/sftp-rich-preview';
import {
  buildAgentWorkspaceBreadcrumbParts,
  AgentWorkspaceFileIcon,
  joinWorkspacePath,
  normalizeAgentWorkspaceSlashes,
} from './agent-workspace-file-icon';
import { AgentWorkspaceFileExplorer } from './agent-workspace-file-explorer';

const SftpPdfPreview = lazy(() =>
  import('@/components/sftp/sftp-pdf-preview').then((module) => ({
    default: module.SftpPdfPreview,
  })),
);

const CodeEditor = lazy(() =>
  import('@/components/code-editor/code-editor').then((module) => ({
    default: module.CodeEditor,
  })),
);

const MIN_PREVIEW_CONTENT_WIDTH = 220;
const NARROW_EXPLORER_OVERLAY_THRESHOLD_PX = 420;
const TOOLBAR_ICON_BUTTON_CLASS = 'text-muted-foreground hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground [&_svg]:size-3.5';
const PREVIEW_MENU_ITEM_CLASS = 'px-2 py-1.5 text-xs leading-4 whitespace-nowrap';
const PREVIEW_MENU_CHECKBOX_ITEM_CLASS = "w-full py-1.5 pr-8 pl-2 text-xs leading-4 whitespace-nowrap [&_svg:not([class*='size-'])]:size-3.5";

function applyFileExplorerWidthStyle(container: HTMLElement, width: number): void {
  container.style.setProperty(
    '--agent-workspace-file-explorer-width',
    `min(${width}px, max(${AGENT_WORKSPACE_FILE_EXPLORER_MIN_WIDTH}px, calc(100% - ${MIN_PREVIEW_CONTENT_WIDTH}px)))`,
  );
  container.style.setProperty(
    '--agent-workspace-file-explorer-overlay-width',
    `min(${width}px, max(${AGENT_WORKSPACE_FILE_EXPLORER_MIN_WIDTH}px, calc(100% - 48px)))`,
  );
}

function AgentWorkspaceFileExplorerDivider(): ReactNode {
  const { t } = useI18n();
  const fileExplorerWidth = useAgentWorkspaceStore((state) => state.fileExplorerWidth);
  const setFileExplorerWidth = useAgentWorkspaceStore((state) => state.setFileExplorerWidth);
  const drag = useRef<{
    pointer: number;
    container: HTMLElement;
    handle: HTMLElement;
    right: number;
    containerWidth: number;
    frame: number | null;
    pendingWidth: number | null;
    lastAppliedWidth: number | null;
  } | null>(null);
  const [separatorState, setSeparatorState] = useState<'hover' | 'active'>();

  const clampForContainer = useCallback((width: number, containerWidth: number): number => {
    const maxAllowed = containerWidth > 0
      ? Math.min(AGENT_WORKSPACE_FILE_EXPLORER_MAX_WIDTH, Math.max(AGENT_WORKSPACE_FILE_EXPLORER_MIN_WIDTH, containerWidth - MIN_PREVIEW_CONTENT_WIDTH))
      : AGENT_WORKSPACE_FILE_EXPLORER_MAX_WIDTH;
    return Math.round(Math.max(AGENT_WORKSPACE_FILE_EXPLORER_MIN_WIDTH, Math.min(maxAllowed, width)));
  }, []);

  const flushDrag = useCallback((state: NonNullable<typeof drag.current>): void => {
    if (state.frame !== null) {
      window.cancelAnimationFrame(state.frame);
      state.frame = null;
    }
    if (state.pendingWidth === null) return;
    const nextWidth = state.pendingWidth;
    state.pendingWidth = null;
    if (state.lastAppliedWidth === nextWidth) return;
    state.lastAppliedWidth = nextWidth;
    applyFileExplorerWidthStyle(state.container, nextWidth);
    state.handle.setAttribute('aria-valuenow', String(nextWidth));
  }, []);

  const endDrag = useCallback((hovered = false): void => {
    const state = drag.current;
    drag.current = null;
    if (state) {
      flushDrag(state);
      state.container.removeAttribute('data-file-explorer-resizing');
      if (state.lastAppliedWidth !== null) {
        setFileExplorerWidth(state.lastAppliedWidth);
      }
    }
    setSeparatorState(hovered ? 'hover' : undefined);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, [flushDrag, setFileExplorerWidth]);

  useEffect(() => () => {
    const state = drag.current;
    drag.current = null;
    if (state) {
      if (state.frame !== null) window.cancelAnimationFrame(state.frame);
      state.container.removeAttribute('data-file-explorer-resizing');
    }
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, []);

  return (
    <div
      data-slot="agent-workspace-file-explorer-divider"
      role="separator"
      tabIndex={0}
      aria-label={t('agentWorkspace.fileExplorer.resize')}
      aria-orientation="vertical"
      aria-valuemin={AGENT_WORKSPACE_FILE_EXPLORER_MIN_WIDTH}
      aria-valuemax={AGENT_WORKSPACE_FILE_EXPLORER_MAX_WIDTH}
      aria-valuenow={fileExplorerWidth}
      data-separator={separatorState}
      className={cn(
        RESIZABLE_HANDLE_CLASS_NAME,
        splitPaneDividerClassName('horizontal', 'default'),
        'h-full cursor-col-resize touch-none before:absolute before:inset-y-0 before:left-1/2 before:w-1.5 before:-translate-x-1/2',
      )}
      onPointerEnter={() => { if (!drag.current) setSeparatorState('hover'); }}
      onPointerLeave={() => { if (!drag.current) setSeparatorState(undefined); }}
      onDoubleClick={() => setFileExplorerWidth(AGENT_WORKSPACE_FILE_EXPLORER_DEFAULT_WIDTH)}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        const container = event.currentTarget.closest<HTMLElement>('[data-slot="agent-workspace-file-preview-panel"]');
        if (!container) return;
        const rect = container.getBoundingClientRect();
        if (!rect.width) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        container.setAttribute('data-file-explorer-resizing', 'true');
        drag.current = {
          pointer: event.pointerId,
          container,
          handle: event.currentTarget,
          right: rect.right,
          containerWidth: rect.width,
          frame: null,
          pendingWidth: null,
          lastAppliedWidth: null,
        };
        setSeparatorState('active');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
      }}
      onPointerMove={(event) => {
        const state = drag.current;
        if (state?.pointer !== event.pointerId) return;
        const clamped = clampForContainer(state.right - event.clientX, state.containerWidth);
        if (clamped === state.pendingWidth || (state.pendingWidth === null && clamped === state.lastAppliedWidth)) {
          return;
        }
        state.pendingWidth = clamped;
        if (state.frame === null) {
          state.frame = window.requestAnimationFrame(() => {
            if (drag.current !== state) return;
            state.frame = null;
            flushDrag(state);
          });
        }
      }}
      onPointerUp={(event) => {
        if (drag.current?.pointer === event.pointerId) {
          endDrag(event.currentTarget.matches(':hover'));
        }
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
      onLostPointerCapture={() => { if (drag.current) endDrag(false); }}
      onPointerCancel={() => { if (drag.current) endDrag(false); }}
      onKeyDown={(event) => {
        const next = event.key === 'ArrowLeft'
          ? fileExplorerWidth + 16
          : event.key === 'ArrowRight'
            ? fileExplorerWidth - 16
            : event.key === 'Home'
              ? AGENT_WORKSPACE_FILE_EXPLORER_MAX_WIDTH
              : event.key === 'End'
                ? AGENT_WORKSPACE_FILE_EXPLORER_MIN_WIDTH
                : null;
        if (next !== null) {
          event.preventDefault();
          const containerWidth = event.currentTarget
            .closest<HTMLElement>('[data-slot="agent-workspace-file-preview-panel"]')
            ?.getBoundingClientRect().width ?? 0;
          setFileExplorerWidth(clampForContainer(next, containerWidth));
        }
      }}
    />
  );
}

type ReadOnlyReasonMessageKey =
  | 'editor.readOnly.tooLarge'
  | 'editor.readOnly.nonUtf8'
  | 'editor.readOnly.permissionDenied';

function readOnlyReasonMessageKey(reason: FileEditReadOnlyReason | null): ReadOnlyReasonMessageKey | null {
  if (reason === 'too_large') return 'editor.readOnly.tooLarge';
  if (reason === 'non_utf8') return 'editor.readOnly.nonUtf8';
  if (reason === 'permission_denied') return 'editor.readOnly.permissionDenied';
  return null;
}

export interface AgentWorkspaceFilePreviewPanelProps {
  readonly path: string;
  readonly title: string;
  readonly workspaceRoot?: string | null;
  readonly changesSummary?: TurnFileChangesSummary | null;
}

export function AgentWorkspaceFilePreviewPanel({
  path,
  title,
  workspaceRoot = null,
  changesSummary = null,
}: AgentWorkspaceFilePreviewPanelProps): ReactNode {
  const { t } = useI18n();
  const platform = usePlatform();
  const openChangesPane = useAgentWorkspaceStore((state) => state.openChangesPane);
  const openFileTab = useAgentWorkspaceStore((state) => state.openFileTab);
  const pinFileTab = useAgentWorkspaceStore((state) => state.pinFileTab);
  const fileExplorerOpen = useAgentWorkspaceStore((state) => state.fileExplorerOpen);
  const setFileExplorerOpen = useAgentWorkspaceStore((state) => state.setFileExplorerOpen);
  const toggleFileExplorer = useAgentWorkspaceStore((state) => state.toggleFileExplorer);

  const targetDocumentKey = useMemo(() => buildLocalDocumentKey(path), [path]);

  const [loaded, setLoaded] = useState<{
    readonly path: string;
    readonly content: ReadEditableFileResponse;
  } | null>(null);
  const activeDocumentPath = loaded?.path ?? path;
  const documentKey = useMemo(() => buildLocalDocumentKey(activeDocumentPath), [activeDocumentPath]);
  const docRecord = useCodeEditorDocumentStore((state) => state.documents[documentKey]);
  const isSwitchingFile = Boolean(loaded && loaded.path !== path);
  const [error, setError] = useState<string | null>(null);
  const [showLoading, setShowLoading] = useState(true);
  const [manualReloading, setManualReloading] = useState(false);
  const [reloadRequest, setReloadRequest] = useState<{ readonly nonce: number; readonly force: boolean; readonly manual: boolean }>({
    nonce: 0,
    force: false,
    manual: false,
  });
  const [wrap, setWrap] = useState(false);
  const [showLineNumbers, setShowLineNumbers] = useState(true);
  const [findOpen, setFindOpen] = useState(false);
  const [previewViewMode, setPreviewViewMode] = useState<PreviewTabsViewMode>('preview');
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [isNarrowForExplorer, setIsNarrowForExplorer] = useState(false);
  const [breadcrumbFade, setBreadcrumbFade] = useState<{ readonly left: boolean; readonly right: boolean }>({
    left: false,
    right: false,
  });

  const panelRef = useRef<HTMLElement>(null);
  const editorRef = useRef<CodeEditorHandle>(null);
  const breadcrumbScrollRef = useRef<HTMLDivElement>(null);
  const breadcrumbContentRef = useRef<HTMLDivElement>(null);
  const breadcrumbPinnedEndRef = useRef(true);
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const lastReloadNonceRef = useRef(reloadRequest.nonce);
  const canOpenExternally = isTauriRuntime();
  const findShortcut = platform === 'macos' ? '⌘F' : 'Ctrl+F';
  const saveShortcut = platform === 'macos' ? '⌘S' : 'Ctrl+S';
  const content = loaded?.content ?? null;

  useEffect(() => {
    setMoreMenuOpen(false);
    setFindOpen(false);
    setPreviewViewMode('preview');
  }, [path]);

  useLayoutEffect(() => {
    const syncExplorerWidth = (width: number): void => {
      if (panelRef.current) applyFileExplorerWidthStyle(panelRef.current, width);
    };
    syncExplorerWidth(useAgentWorkspaceStore.getState().fileExplorerWidth);
    return useAgentWorkspaceStore.subscribe((state, prev) => {
      if (state.fileExplorerWidth !== prev.fileExplorerWidth) {
        syncExplorerWidth(state.fileExplorerWidth);
      }
    });
  }, []);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel || typeof ResizeObserver === 'undefined') return undefined;
    const syncNarrow = (): void => {
      const width = panel.getBoundingClientRect().width;
      const nextNarrow = width > 0 && width < NARROW_EXPLORER_OVERLAY_THRESHOLD_PX;
      setIsNarrowForExplorer((prev) => (prev === nextNarrow ? prev : nextNarrow));
    };
    syncNarrow();
    const observer = new ResizeObserver(syncNarrow);
    observer.observe(panel);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const isExplicitReload = reloadRequest.nonce !== lastReloadNonceRef.current;
    const isManualReload = isExplicitReload && reloadRequest.manual;
    lastReloadNonceRef.current = reloadRequest.nonce;
    const hasLoadedContent = loadedRef.current !== null;
    const shouldDelayIndicator = hasLoadedContent && !isExplicitReload;

    setError(null);
    if (isManualReload) {
      setManualReloading(true);
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (shouldDelayIndicator) {
      setShowLoading(false);
      timer = setTimeout(() => {
        if (!cancelled) setShowLoading(true);
      }, 150);
    } else {
      setShowLoading(true);
    }

    void invokeReadLocalFileForEdit(path)
      .then((response) => {
        if (cancelled) return;
        if (timer) clearTimeout(timer);
        if (response.contentEncoding === 'utf8') {
          useCodeEditorDocumentStore
            .getState()
            .openOrSyncDocument(targetDocumentKey, response, { forceReplace: reloadRequest.force });
        }
        setLoaded({ path, content: response });
        setShowLoading(false);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        if (timer) clearTimeout(timer);
        setLoaded(null);
        setError(reason instanceof Error ? reason.message : String(reason));
        setShowLoading(false);
      })
      .finally(() => {
        if (!cancelled && isManualReload) {
          setManualReloading(false);
        }
      });

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [path, reloadRequest.force, reloadRequest.manual, reloadRequest.nonce, targetDocumentKey]);

  const handleReload = useCallback(() => {
    setReloadRequest((current) => ({ nonce: current.nonce + 1, force: false, manual: true }));
  }, []);

  const handleForceReload = useCallback(() => {
    setReloadRequest((current) => ({ nonce: current.nonce + 1, force: true, manual: true }));
  }, []);

  const handleSave = useCallback(async (force = false) => {
    if (isSwitchingFile) return;
    const store = useCodeEditorDocumentStore.getState();
    const doc = store.documents[documentKey];
    if (!doc || !doc.editable || doc.saving) return;
    if (!doc.dirty && !force && !doc.externalConflict) return;

    const targetPath = activeDocumentPath;
    const contentToSave = doc.draftContent;
    store.setSaving(documentKey, true);
    try {
      const response = await invokeWriteLocalFile({
        path: targetPath,
        content: contentToSave,
        expectedSha256: force ? null : doc.baseSha256,
        force,
        lineEnding: doc.lineEnding,
        hasBom: doc.hasBom,
      });
      if (response.status === 'conflict') {
        useCodeEditorDocumentStore.getState().setExternalConflict(documentKey, {
          currentSha256: response.sha256,
          currentModifiedMs: response.modifiedMs,
        });
        return;
      }
      useCodeEditorDocumentStore.getState().markSaved(documentKey, contentToSave, response);
      setLoaded((current) => {
        if (!current || current.path !== targetPath) return current;
        return {
          ...current,
          content: {
            ...current.content,
            content: contentToSave,
            size: response.size,
            sha256: response.sha256,
            modifiedMs: response.modifiedMs,
          },
        };
      });
      toast.success(t('editor.saved'));
    } catch (reason: unknown) {
      useCodeEditorDocumentStore.getState().setSaving(documentKey, false);
      const message = reason instanceof Error ? reason.message : String(reason);
      toast.error(t('editor.saveFailed', { error: message }));
    }
  }, [activeDocumentPath, documentKey, isSwitchingFile, t]);

  const handleEditorChange = useCallback((nextValue: string, editorState: EditorState) => {
    if (isSwitchingFile) return;
    const store = useCodeEditorDocumentStore.getState();
    store.updateDraft(documentKey, nextValue, editorState);
    const updated = useCodeEditorDocumentStore.getState().documents[documentKey];
    if (updated?.dirty) {
      const tabId = agentWorkspaceFileTabId(activeDocumentPath);
      const tab = useAgentWorkspaceStore.getState().companionTabs.find((item) => item.id === tabId);
      if (tab?.kind === 'file' && tab.preview) {
        pinFileTab(tabId);
      }
    }
  }, [activeDocumentPath, documentKey, isSwitchingFile, pinFileTab]);

  const handleOpenExternal = useCallback(() => {
    if (!canOpenExternally) return;
    void invokeOpenPath(path).catch((reason: unknown) => {
      toast.error(reason instanceof Error ? reason.message : String(reason));
    });
  }, [canOpenExternally, path]);

  const handleReveal = useCallback(() => {
    if (!canOpenExternally) return;
    void invokeRevealPath(path).catch((reason: unknown) => {
      toast.error(reason instanceof Error ? reason.message : String(reason));
    });
  }, [canOpenExternally, path]);

  const handleCopyPath = useCallback(() => {
    void writeClipboardText(path)
      .then(() => toast.success(t('agentWorkspace.filePreview.copyPathDone')))
      .catch(() => undefined);
  }, [path, t]);

  const handleCopyContent = useCallback((text: string) => {
    void writeClipboardText(text)
      .then(() => toast.success(t('agentWorkspace.filePreview.copyContentDone')))
      .catch(() => undefined);
  }, [t]);

  const matchedChangedFilePath = useMemo(() => {
    if (!changesSummary) return null;
    const targetNorm = normalizeAgentWorkspaceSlashes(path);
    for (const file of changesSummary.files) {
      if (normalizeAgentWorkspaceSlashes(file.path) === targetNorm) return file.path;
      const joined = joinWorkspacePath(workspaceRoot, file.path);
      if (joined && normalizeAgentWorkspaceSlashes(joined) === targetNorm) return file.path;
    }
    return null;
  }, [changesSummary, path, workspaceRoot]);

  // Detect external modifications (AI tool writes or window refocus).
  const checkExternalChange = useCallback(async () => {
    if (isSwitchingFile) return;
    const doc = useCodeEditorDocumentStore.getState().documents[documentKey];
    if (!doc || !doc.baseSha256 || doc.saving) return;
    const targetPath = activeDocumentPath;
    try {
      const stat = await invokeStatLocalFile(targetPath, true);
      if (!stat.exists || !stat.sha256) return;
      if (loadedRef.current?.path !== targetPath) return;
      const latestDoc = useCodeEditorDocumentStore.getState().documents[documentKey];
      if (!latestDoc || !latestDoc.baseSha256 || latestDoc.saving) return;
      if (stat.sha256 === latestDoc.baseSha256) return;
      if (!latestDoc.dirty) {
        setReloadRequest((current) => ({ nonce: current.nonce + 1, force: true, manual: false }));
      } else {
        useCodeEditorDocumentStore.getState().setExternalConflict(documentKey, {
          currentSha256: stat.sha256,
          currentModifiedMs: stat.modifiedMs,
        });
      }
    } catch {
      // Ignore transient stat failures in non-Tauri or mocked environments.
    }
  }, [activeDocumentPath, documentKey, isSwitchingFile]);

  useEffect(() => {
    if (!canOpenExternally) return undefined;
    const onFocus = (): void => {
      void checkExternalChange();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [canOpenExternally, checkExternalChange]);

  // Support Mod+S from anywhere inside the preview panel (e.g. Markdown Preview tab).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isSwitchingFile) return;
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== 's') return;
      const target = event.target as HTMLElement | null;
      if (!target?.closest('[data-slot="agent-workspace-file-preview-panel"]')) return;
      const doc = useCodeEditorDocumentStore.getState().documents[documentKey];
      if (!doc?.editable) return;
      event.preventDefault();
      void handleSave(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [documentKey, handleSave, isSwitchingFile]);

  const prevChangesSummaryRef = useRef(changesSummary);
  useEffect(() => {
    if (prevChangesSummaryRef.current === changesSummary) return;
    prevChangesSummaryRef.current = changesSummary;
    if (matchedChangedFilePath) {
      void checkExternalChange();
    }
  }, [changesSummary, checkExternalChange, matchedChangedFilePath]);

  const handleViewChanges = useCallback(() => {
    if (!matchedChangedFilePath) return;
    openChangesPane({ filePath: matchedChangedFilePath });
  }, [matchedChangedFilePath, openChangesPane]);

  const breadcrumb = useMemo(
    () => buildAgentWorkspaceBreadcrumbParts(path, workspaceRoot),
    [path, workspaceRoot],
  );

  const updateBreadcrumbFade = useCallback((syncPinned = false): void => {
    const el = breadcrumbScrollRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const nextLeft = el.scrollLeft > 1;
    const nextRight = maxScroll - el.scrollLeft > 1;
    if (syncPinned) {
      breadcrumbPinnedEndRef.current = !nextRight;
    }
    setBreadcrumbFade((prev) => (
      prev.left === nextLeft && prev.right === nextRight
        ? prev
        : { left: nextLeft, right: nextRight }
    ));
  }, []);

  const handleBreadcrumbScroll = useCallback((): void => {
    updateBreadcrumbFade(true);
  }, [updateBreadcrumbFade]);

  const handleBreadcrumbWheel = useCallback((event: WheelEvent<HTMLDivElement>): void => {
    const el = breadcrumbScrollRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      el.scrollLeft += event.deltaY;
      updateBreadcrumbFade(true);
    }
  }, [updateBreadcrumbFade]);

  useLayoutEffect(() => {
    const el = breadcrumbScrollRef.current;
    if (!el) return;
    breadcrumbPinnedEndRef.current = true;
    el.scrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
    updateBreadcrumbFade(false);
  }, [path, workspaceRoot, updateBreadcrumbFade]);

  useEffect(() => {
    const syncLayout = (): void => {
      const el = breadcrumbScrollRef.current;
      if (!el) return;
      if (breadcrumbPinnedEndRef.current) {
        el.scrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
      }
      updateBreadcrumbFade(false);
    };
    syncLayout();
    const scroller = breadcrumbScrollRef.current;
    const contentNode = breadcrumbContentRef.current;
    if (!scroller || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(syncLayout);
    observer.observe(scroller);
    if (contentNode) observer.observe(contentNode);
    return () => observer.disconnect();
  }, [breadcrumb, docRecord?.editable, title, updateBreadcrumbFade]);

  const explorerRoot = useMemo(() => {
    const trimmedRoot = workspaceRoot?.trim();
    if (trimmedRoot) return trimmedRoot;
    const normalized = normalizeAgentWorkspaceSlashes(path);
    const lastSlash = normalized.lastIndexOf('/');
    if (lastSlash > 0) return path.slice(0, lastSlash);
    return null;
  }, [path, workspaceRoot]);

  const showExplorer = Boolean(explorerRoot && fileExplorerOpen);
  const isExplorerOverlay = showExplorer && isNarrowForExplorer;

  useEffect(() => {
    if (!isExplorerOverlay) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setFileExplorerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isExplorerOverlay, setFileExplorerOpen]);

  const handleSelectExplorerFile = useCallback((
    filePath: string,
    fileName: string,
    options?: { readonly preview?: boolean },
  ) => {
    openFileTab(filePath, fileName, options);
    if (isExplorerOverlay) {
      setFileExplorerOpen(false);
    }
  }, [isExplorerOverlay, openFileTab, setFileExplorerOpen]);

  const textPreferences = useMemo<TextPreviewPreferences>(
    () => ({
      wrap,
      onWrapChange: setWrap,
      showLineNumbers,
      onShowLineNumbersChange: setShowLineNumbers,
    }),
    [showLineNumbers, wrap],
  );

  const descriptor = useMemo(
    () => (content ? getSftpPreviewDescriptor(content.name, content.contentEncoding) : null),
    [content],
  );

  const mediaDataUrl = useMemo(() => {
    if (!content || !descriptor) return null;
    if (descriptor.kind !== 'image' && descriptor.kind !== 'audio' && descriptor.kind !== 'video') {
      return null;
    }
    return createPreviewDataUrl(content.content, descriptor.mimeType);
  }, [content, descriptor]);

  const noticeActions = canOpenExternally ? (
    <Button type="button" variant="soft" size="sm" onClick={handleOpenExternal}>
      {t('agentWorkspace.filePreview.openExternal')}
    </Button>
  ) : undefined;

  const showBlockingLoader = showLoading && !loaded;
  const showSwitchingIndicator = isSwitchingFile && showLoading;
  const isStructuredDataTable = useMemo(() => {
    if (showBlockingLoader || error || !content || descriptor?.kind !== 'data') return false;
    if (descriptor.extension === 'csv') return Boolean(parseDelimitedTable(content.content, ','));
    if (descriptor.extension === 'tsv') return Boolean(parseDelimitedTable(content.content, '\t'));
    return false;
  }, [content, descriptor?.extension, descriptor?.kind, error, showBlockingLoader]);
  const isInlineText = !showBlockingLoader
    && !error
    && Boolean(content)
    && (descriptor?.kind === 'text' || (descriptor?.kind === 'data' && !isStructuredDataTable));
  const isMarkdown = !showBlockingLoader && !error && Boolean(content) && descriptor?.kind === 'markdown';
  const hasDualPreviewTabs = isMarkdown || isStructuredDataTable;
  const isSourceCodeView = isInlineText || (hasDualPreviewTabs && previewViewMode === 'source');
  const activeTextContent = docRecord?.draftContent ?? content?.content ?? '';
  const isDirty = Boolean(docRecord?.dirty);
  const isSaving = Boolean(docRecord?.saving);
  const isEditableFile = Boolean(docRecord?.editable && (isInlineText || isMarkdown));
  const languageLabel = useMemo(
    () => (content ? getSftpCodeLanguageLabel(content.name) : undefined),
    [content],
  );
  const lineCount = useMemo(
    () => (isInlineText || isMarkdown || isStructuredDataTable ? countTextLines(activeTextContent) : 0),
    [activeTextContent, isInlineText, isMarkdown, isStructuredDataTable],
  );
  const canFormatJson = useMemo(() => {
    if (!isInlineText || !content || !docRecord?.editable) return false;
    return content.name.toLowerCase().endsWith('.json')
      && formatPrettyJson(activeTextContent) !== null;
  }, [activeTextContent, content, docRecord?.editable, isInlineText]);

  const handleFormatJson = useCallback(() => {
    const formatted = formatPrettyJson(activeTextContent);
    if (!formatted) return;
    editorRef.current?.replaceAllContent(formatted);
  }, [activeTextContent]);

  const readOnlyBannerKey = !docRecord?.editable && (isInlineText || isMarkdown)
    ? readOnlyReasonMessageKey(docRecord?.readOnlyReason ?? content?.readOnlyReason ?? null)
    : null;

  const renderUnifiedHeader = useCallback((): ReactNode => {
    const metadataParts: string[] = [];
    if (languageLabel) metadataParts.push(languageLabel);
    if (isInlineText || isMarkdown) metadataParts.push(t('sftp.preview.lineCount', { count: lineCount }));
    if (content) metadataParts.push(formatSize(docRecord?.size ?? content.size));

    return (
      <div
        data-slot="agent-workspace-file-preview-toolbar"
        className="col-span-full flex h-9 min-h-9 shrink-0 items-center justify-between gap-2 border-b border-app-border/40 bg-card px-3 py-1"
      >
        <Tooltip>
          <TooltipTrigger
            render={(
              <div
                data-slot="agent-workspace-file-preview-path-wrap"
                data-fade-left={breadcrumbFade.left ? 'true' : undefined}
                data-fade-right={breadcrumbFade.right ? 'true' : undefined}
                className="relative min-w-0 flex-1 overflow-hidden"
              />
            )}
          >
            <div
              ref={breadcrumbScrollRef}
              data-slot="agent-workspace-file-preview-path"
              aria-label={path}
              onScroll={handleBreadcrumbScroll}
              onWheel={handleBreadcrumbWheel}
              className="flex min-w-0 items-center overflow-x-auto overflow-y-hidden overscroll-x-contain py-0.5 text-xs [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              <div ref={breadcrumbContentRef} className="inline-flex shrink-0 items-center gap-1">
                {breadcrumb.directories.map((segment, index) => (
                  <Fragment key={`${segment}-${index}`}>
                    <span className="shrink-0 whitespace-nowrap text-muted-foreground">
                      {segment}
                    </span>
                    <ChevronRightIcon
                      aria-hidden="true"
                      className="size-3 shrink-0 text-muted-foreground/55"
                    />
                  </Fragment>
                ))}
                <span className="inline-flex shrink-0 items-center gap-1 font-medium whitespace-nowrap text-foreground">
                  <AgentWorkspaceFileIcon path={path} />
                  <span>{breadcrumb.fileName || title}</span>
                  {!docRecord?.editable && (isInlineText || isMarkdown) && content && (
                    <Badge variant="secondary" size="sm" className="ml-1 shrink-0">
                      {t('editor.readOnlyBadge')}
                    </Badge>
                  )}
                </span>
              </div>
            </div>
          </TooltipTrigger>
          <TooltipContent>{path}</TooltipContent>
        </Tooltip>

        <div data-slot="agent-workspace-file-preview-actions" className="flex shrink-0 items-center gap-1">
          {showSwitchingIndicator && (
            <Spinner
              data-slot="agent-workspace-file-preview-switching"
              className="size-3.5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          )}

          {hasDualPreviewTabs && (
            <Tabs
              value={previewViewMode}
              onValueChange={(value) => {
                const nextMode: PreviewTabsViewMode = value === 'source' ? 'source' : 'preview';
                setPreviewViewMode(nextMode);
                setFindOpen(false);
              }}
              className="shrink-0 gap-0"
            >
              <TabsList
                data-slot="agent-workspace-file-preview-mode-tabs"
                className="h-6 shrink-0 gap-0.5 rounded-md bg-muted/80 p-0.5 group-data-horizontal/tabs:h-6 dark:bg-muted/50"
              >
                <TabsTrigger
                  value="preview"
                  className="h-5 rounded-[calc(var(--radius-md)-1px)] border-0 px-2 py-0 text-xs leading-none text-muted-foreground hover:text-foreground data-active:bg-card data-active:text-foreground group-data-[variant=default]/tabs-list:data-active:shadow-[0_1px_2px_rgba(0,0,0,0.08)] dark:data-active:border-transparent dark:data-active:bg-app-button dark:group-data-[variant=default]/tabs-list:data-active:shadow-[0_1px_2px_rgba(0,0,0,0.35)]"
                >
                  {t('sftp.preview.view.preview')}
                </TabsTrigger>
                <TabsTrigger
                  value="source"
                  className="h-5 rounded-[calc(var(--radius-md)-1px)] border-0 px-2 py-0 text-xs leading-none text-muted-foreground hover:text-foreground data-active:bg-card data-active:text-foreground group-data-[variant=default]/tabs-list:data-active:shadow-[0_1px_2px_rgba(0,0,0,0.08)] dark:data-active:border-transparent dark:data-active:bg-app-button dark:group-data-[variant=default]/tabs-list:data-active:shadow-[0_1px_2px_rgba(0,0,0,0.35)]"
                >
                  {t('sftp.preview.view.source')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          )}

          {isEditableFile && (isDirty || isSaving) && (
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="soft"
                    size="xs"
                    data-slot="agent-workspace-file-preview-toolbar-save"
                    disabled={isSaving || isSwitchingFile}
                    onClick={() => void handleSave(false)}
                  />
                )}
              >
                {isSaving && <Spinner className="size-3" aria-hidden="true" />}
                {isSaving ? t('editor.saving') : t('editor.save')}
              </TooltipTrigger>
              <TooltipContent>{`${t('editor.save')} (${saveShortcut})`}</TooltipContent>
            </Tooltip>
          )}

          {matchedChangedFilePath && (
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className={TOOLBAR_ICON_BUTTON_CLASS}
                    data-slot="agent-workspace-file-preview-view-changes"
                    aria-label={t('agentWorkspace.filePreview.viewChanges')}
                    onClick={handleViewChanges}
                  />
                )}
              >
                <FileDiffIcon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>{t('agentWorkspace.filePreview.viewChanges')}</TooltipContent>
            </Tooltip>
          )}

          {isSourceCodeView && (
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className={cn(TOOLBAR_ICON_BUTTON_CLASS, findOpen && sftpPreviewToolbarToggleActiveClassName)}
                    aria-label={t('sftp.preview.findInFile')}
                    aria-pressed={findOpen}
                    onClick={() => setFindOpen((value) => !value)}
                  />
                )}
              >
                <SearchIcon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>{`${t('sftp.preview.findInFile')} (${findShortcut})`}</TooltipContent>
            </Tooltip>
          )}

          <Tooltip>
            <TooltipTrigger
              render={(
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className={TOOLBAR_ICON_BUTTON_CLASS}
                  aria-label={t('agentWorkspace.filePreview.reload')}
                  disabled={manualReloading}
                  onClick={handleReload}
                />
              )}
            >
              <RotateCwIcon aria-hidden="true" className={manualReloading ? 'animate-spin' : undefined} />
            </TooltipTrigger>
            <TooltipContent>{t('agentWorkspace.filePreview.reload')}</TooltipContent>
          </Tooltip>

          <DropdownMenu open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
            <Tooltip disabled={moreMenuOpen}>
              <TooltipTrigger
                render={(
                  <DropdownMenuTrigger
                    render={(
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className={TOOLBAR_ICON_BUTTON_CLASS}
                        data-slot="agent-workspace-file-preview-more"
                        aria-label={t('agentWorkspace.filePreview.moreActions')}
                      />
                    )}
                  />
                )}
              >
                <EllipsisIcon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>{t('agentWorkspace.filePreview.moreActions')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent
              align="end"
              sideOffset={6}
              className="w-max min-w-44 max-w-64"
            >
              {isEditableFile && (
                <>
                  <DropdownMenuGroup>
                    <DropdownMenuItem
                      size="sm"
                      data-slot="agent-workspace-file-preview-save"
                      className={PREVIEW_MENU_ITEM_CLASS}
                      disabled={isSaving || isSwitchingFile || (!isDirty && !docRecord?.externalConflict)}
                      onClick={() => void handleSave(false)}
                    >
                      {isSaving ? t('editor.saving') : t('editor.save')}
                      <DropdownMenuShortcut aria-hidden="true" className="pl-4">
                        {saveShortcut}
                      </DropdownMenuShortcut>
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator inset className="my-1" />
                </>
              )}

              {isSourceCodeView && (
                <>
                  <DropdownMenuGroup>
                    <DropdownMenuCheckboxItem
                      className={PREVIEW_MENU_CHECKBOX_ITEM_CLASS}
                      checked={wrap}
                      closeOnClick={false}
                      onCheckedChange={() => setWrap((value) => !value)}
                    >
                      {t('agentWorkspace.filePreview.wrapLines')}
                    </DropdownMenuCheckboxItem>
                    <DropdownMenuCheckboxItem
                      className={PREVIEW_MENU_CHECKBOX_ITEM_CLASS}
                      checked={showLineNumbers}
                      closeOnClick={false}
                      onCheckedChange={() => setShowLineNumbers((value) => !value)}
                    >
                      {t('agentWorkspace.filePreview.lineNumbers')}
                    </DropdownMenuCheckboxItem>
                    {canFormatJson && (
                      <DropdownMenuItem
                        size="sm"
                        className={PREVIEW_MENU_ITEM_CLASS}
                        onClick={handleFormatJson}
                      >
                        {t('agentWorkspace.filePreview.formatJson')}
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator inset className="my-1" />
                </>
              )}

              <DropdownMenuGroup>
                {(isInlineText || isMarkdown || isStructuredDataTable) && (
                  <DropdownMenuItem
                    size="sm"
                    className={PREVIEW_MENU_ITEM_CLASS}
                    onClick={() => handleCopyContent(activeTextContent)}
                  >
                    {t('agentWorkspace.filePreview.copyContent')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem size="sm" className={PREVIEW_MENU_ITEM_CLASS} onClick={handleCopyPath}>
                  {t('agentWorkspace.filePreview.copyPath')}
                </DropdownMenuItem>
              </DropdownMenuGroup>

              {canOpenExternally && (
                <>
                  <DropdownMenuSeparator inset className="my-1" />
                  <DropdownMenuGroup>
                    <DropdownMenuItem size="sm" className={PREVIEW_MENU_ITEM_CLASS} onClick={handleReveal}>
                      {t('agentWorkspace.filePreview.reveal')}
                    </DropdownMenuItem>
                    <DropdownMenuItem size="sm" className={PREVIEW_MENU_ITEM_CLASS} onClick={handleOpenExternal}>
                      {t('agentWorkspace.filePreview.openExternal')}
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </>
              )}

              {metadataParts.length > 0 && (
                <>
                  <DropdownMenuSeparator inset className="my-1" />
                  <div
                    data-slot="agent-workspace-file-preview-metadata"
                    className="px-2 py-1 text-[11px] leading-4 whitespace-nowrap tabular-nums text-muted-foreground/80"
                  >
                    {metadataParts.join(' · ')}
                  </div>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          {explorerRoot && (
            <>
              <span
                aria-hidden="true"
                data-slot="agent-workspace-file-preview-actions-divider"
                className="mx-0.5 h-3.5 w-px shrink-0 bg-app-border/70"
              />
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className={cn(TOOLBAR_ICON_BUTTON_CLASS, fileExplorerOpen && sftpPreviewToolbarToggleActiveClassName)}
                      data-slot="agent-workspace-file-preview-explorer-toggle"
                      aria-label={t(fileExplorerOpen ? 'agentWorkspace.fileExplorer.hide' : 'agentWorkspace.fileExplorer.show')}
                      aria-pressed={fileExplorerOpen}
                      onClick={toggleFileExplorer}
                    />
                  )}
                >
                  <FolderTreeIcon aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>
                  {t(fileExplorerOpen ? 'agentWorkspace.fileExplorer.hide' : 'agentWorkspace.fileExplorer.show')}
                </TooltipContent>
              </Tooltip>
            </>
          )}
        </div>
      </div>
    );
  }, [
    activeTextContent,
    breadcrumb.directories,
    breadcrumb.fileName,
    breadcrumbFade.left,
    breadcrumbFade.right,
    canFormatJson,
    canOpenExternally,
    content,
    docRecord?.editable,
    docRecord?.externalConflict,
    docRecord?.size,
    explorerRoot,
    fileExplorerOpen,
    findOpen,
    findShortcut,
    handleBreadcrumbScroll,
    handleBreadcrumbWheel,
    handleCopyContent,
    handleCopyPath,
    handleFormatJson,
    handleOpenExternal,
    handleReload,
    handleReveal,
    handleSave,
    handleViewChanges,
    hasDualPreviewTabs,
    isDirty,
    isEditableFile,
    isInlineText,
    isMarkdown,
    isSaving,
    isSourceCodeView,
    isStructuredDataTable,
    isSwitchingFile,
    languageLabel,
    lineCount,
    manualReloading,
    matchedChangedFilePath,
    moreMenuOpen,
    path,
    previewViewMode,
    saveShortcut,
    showLineNumbers,
    showSwitchingIndicator,
    t,
    title,
    toggleFileExplorer,
    wrap,
  ]);

  const editorStatusBanners = (
    <>
      {docRecord?.externalConflict && (
        <div className="shrink-0 border-b border-app-border/40 bg-card px-3 py-2">
          <Alert variant="warning" surface="soft" size="sm" data-slot="code-editor-conflict-alert">
            <AlertTriangleIcon aria-hidden="true" />
            <AlertTitle>{t('editor.conflict.title')}</AlertTitle>
            <AlertDescription className="flex flex-col gap-2">
              <span>{t('editor.conflict.description')}</span>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="soft" size="sm" onClick={handleForceReload}>
                  {t('editor.conflict.reload')}
                </Button>
                {matchedChangedFilePath && (
                  <Button type="button" variant="soft" size="sm" onClick={handleViewChanges}>
                    {t('editor.conflict.viewChanges')}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={isSaving}
                  onClick={() => void handleSave(true)}
                >
                  {t('editor.conflict.overwrite')}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        </div>
      )}

      {!docRecord?.externalConflict && docRecord?.editable && docRecord.largeFileMode && (isInlineText || isMarkdown) && (
        <Alert
          variant="default"
          size="sm"
          role="status"
          data-slot="code-editor-large-file-banner"
          className="shrink-0 rounded-none border-x-0 border-t-0 border-b border-app-border/40 bg-muted/40 px-3 py-1.5 text-muted-foreground"
        >
          <InfoIcon aria-hidden="true" />
          <AlertDescription className="min-w-0 text-muted-foreground">
            {t('editor.largeFileNotice')}
          </AlertDescription>
        </Alert>
      )}

      {!docRecord?.externalConflict && readOnlyBannerKey && (
        <Alert
          variant="default"
          size="sm"
          role="status"
          data-slot="code-editor-readonly-banner"
          className="shrink-0 rounded-none border-x-0 border-t-0 border-b border-app-border/40 bg-muted/40 px-3 py-1.5 text-muted-foreground"
        >
          <InfoIcon aria-hidden="true" />
          <AlertDescription className="min-w-0 text-muted-foreground">
            {t(readOnlyBannerKey)}
          </AlertDescription>
        </Alert>
      )}
    </>
  );

  const previewBody = showBlockingLoader ? (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <Spinner className="size-5 text-muted-foreground" />
    </div>
  ) : error ? (
    <PanelEmptyState
      icon={<AlertCircleIcon className="size-5" aria-hidden="true" />}
      title={t('agentWorkspace.filePreview.errorTitle')}
      description={error}
      action={(
        <Button type="button" variant="soft" size="sm" onClick={handleReload}>
          {t('agentWorkspace.filePreview.retry')}
        </Button>
      )}
    />
  ) : !content || !descriptor ? (
    <PanelEmptyState
      icon={<FileIcon className="size-5" aria-hidden="true" />}
      title={t('agentWorkspace.filePreview.emptyTitle')}
    />
  ) : descriptor.kind === 'unavailable' ? (
    <SftpPreviewNotice
      title={t('sftp.preview.tooLargeTitle')}
      description={t('sftp.preview.tooLargeDescription')}
      actions={noticeActions}
    />
  ) : isInlineText ? (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {editorStatusBanners}
      <Suspense
        fallback={(
          <div className="flex min-h-0 flex-1 items-center justify-center p-6">
            <Spinner className="size-5 text-muted-foreground" />
          </div>
        )}
      >
        <CodeEditor
          ref={editorRef}
          documentKey={documentKey}
          value={activeTextContent}
          revision={docRecord?.revision ?? 0}
          fileName={content.name}
          readOnly={isSwitchingFile || !docRecord?.editable}
          largeFileMode={Boolean(docRecord?.largeFileMode)}
          wrap={wrap}
          showLineNumbers={showLineNumbers}
          active={!isSwitchingFile}
          findOpen={findOpen}
          onFindOpenChange={setFindOpen}
          onChange={handleEditorChange}
          onSave={() => void handleSave(false)}
        />
      </Suspense>
    </div>
  ) : descriptor.kind === 'markdown' ? (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {editorStatusBanners}
      <MarkdownPreview
        content={activeTextContent}
        fileName={content.name}
        active
        preferences={textPreferences}
        viewMode={previewViewMode}
        onViewModeChange={setPreviewViewMode}
        hideToolbar
        findOpen={findOpen}
        onFindOpenChange={setFindOpen}
        renderSource={(sourceCtx) => (
          <Suspense
            fallback={(
              <div className="flex min-h-0 flex-1 items-center justify-center p-6">
                <Spinner className="size-5 text-muted-foreground" />
              </div>
            )}
          >
            <CodeEditor
              ref={editorRef}
              documentKey={documentKey}
              value={sourceCtx.content}
              revision={docRecord?.revision ?? 0}
              fileName={content.name}
              readOnly={isSwitchingFile || !docRecord?.editable}
              largeFileMode={Boolean(docRecord?.largeFileMode)}
              wrap={sourceCtx.wrap}
              showLineNumbers={sourceCtx.showLineNumbers}
              active={!isSwitchingFile && sourceCtx.active}
              findOpen={sourceCtx.findOpen}
              onFindOpenChange={sourceCtx.onFindOpenChange}
              onChange={handleEditorChange}
              onSave={() => void handleSave(false)}
            />
          </Suspense>
        )}
      />
    </div>
  ) : descriptor.kind === 'data' ? (
    <StructuredDataPreview
      content={content.content}
      extension={descriptor.extension}
      fileName={content.name}
      active
      preferences={textPreferences}
      viewMode={previewViewMode}
      onViewModeChange={setPreviewViewMode}
      hideToolbar={isStructuredDataTable}
      findOpen={findOpen}
      onFindOpenChange={setFindOpen}
    />
  ) : descriptor.kind === 'image' && mediaDataUrl ? (
    <SftpPreviewScrollArea className="min-h-0 flex-1">
      <div className="flex min-h-full items-center justify-center p-4">
        <img
          src={mediaDataUrl}
          alt={content.name}
          className="max-h-full max-w-full rounded-md object-contain"
        />
      </div>
    </SftpPreviewScrollArea>
  ) : descriptor.kind === 'audio' && mediaDataUrl ? (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <audio controls src={mediaDataUrl} className="w-full max-w-md" />
    </div>
  ) : descriptor.kind === 'video' && mediaDataUrl ? (
    <div className="flex min-h-0 flex-1 items-center justify-center bg-black/5 p-4">
      <video controls src={mediaDataUrl} className="max-h-full max-w-full rounded-md" />
    </div>
  ) : descriptor.kind === 'pdf' ? (
    <Suspense
      fallback={(
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <Spinner className="size-5 text-muted-foreground" />
        </div>
      )}
    >
      <SftpPdfPreview
        content={content.content}
        name={content.name}
        active
        noticeActions={noticeActions}
      />
    </Suspense>
  ) : descriptor.kind === 'document' || descriptor.kind === 'spreadsheet' || descriptor.kind === 'presentation' ? (
    <OfficeDocumentPreview
      content={content.content}
      extension={descriptor.extension}
      noticeActions={noticeActions}
    />
  ) : descriptor.kind === 'archive' ? (
    <ArchivePreview
      content={content.content}
      extension={descriptor.extension}
      fallback={(
        <SftpPreviewNotice
          title={t('agentWorkspace.filePreview.binaryTitle')}
          description={t('agentWorkspace.filePreview.binaryDescription')}
          actions={noticeActions}
        />
      )}
    />
  ) : (
    <SftpPreviewNotice
      title={t('agentWorkspace.filePreview.binaryTitle')}
      description={t('agentWorkspace.filePreview.binaryDescription')}
      actions={noticeActions}
    />
  );

  return (
    <section
      ref={panelRef}
      data-slot="agent-workspace-file-preview-panel"
      data-explorer-overlay={isExplorerOverlay || undefined}
      aria-label={t('agentWorkspace.filePreview.ariaLabel', { name: title })}
      className={cn(
        '@container/preview relative grid min-h-0 min-w-0 flex-1 grid-rows-[auto_minmax(0,1fr)] overflow-hidden bg-card',
        showExplorer && !isExplorerOverlay
          ? 'grid-cols-[minmax(0,1fr)_1px_var(--agent-workspace-file-explorer-width)]'
          : 'grid-cols-[minmax(0,1fr)]',
      )}
    >
      {renderUnifiedHeader()}
      <div
        key={loaded?.path ?? 'empty'}
        data-switching={isSwitchingFile || undefined}
        className={cn(
          'flex min-h-0 min-w-0 flex-col overflow-hidden transition-opacity duration-150',
          isSwitchingFile && 'pointer-events-none opacity-60',
        )}
      >
        {previewBody}
      </div>

      {showExplorer && explorerRoot && !isExplorerOverlay ? (
        <AgentWorkspaceFileExplorerDivider />
      ) : null}

      {showExplorer && explorerRoot && isExplorerOverlay ? (
        <div
          data-slot="agent-workspace-file-explorer-overlay-backdrop"
          aria-hidden="true"
          className="absolute inset-x-0 top-9 bottom-0 z-20 bg-background/35"
          onClick={toggleFileExplorer}
        />
      ) : null}

      {showExplorer && explorerRoot ? (
        <div
          data-slot={isExplorerOverlay ? 'agent-workspace-file-explorer-overlay' : 'agent-workspace-file-explorer-dock'}
          className={cn(
            'flex min-h-0 min-w-0 flex-col bg-card',
            isExplorerOverlay
              ? 'absolute top-9 right-0 bottom-0 z-20 shrink-0 border-l border-app-border/70 shadow-lg'
              : 'h-full',
          )}
          style={isExplorerOverlay ? { width: 'var(--agent-workspace-file-explorer-overlay-width)' } : undefined}
        >
          <AgentWorkspaceFileExplorer
            key={explorerRoot}
            rootPath={explorerRoot}
            activeFilePath={path}
            onSelectFile={handleSelectExplorerFile}
          />
        </div>
      ) : null}
    </section>
  );
}
