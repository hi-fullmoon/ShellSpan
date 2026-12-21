import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  AlertCircleIcon,
  BracesIcon,
  ChevronRightIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  FileIcon,
  FileTextIcon,
  FolderOpenIcon,
  FolderTreeIcon,
  ListOrderedIcon,
  RotateCwIcon,
  SearchIcon,
  WrapTextIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import type { TurnFileChangesSummary } from '@/components/ai/workspace/ai-turn-changes-summary';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PanelEmptyState, Spinner } from '@/components/ui/empty-state';
import { RESIZABLE_HANDLE_CLASS_NAME } from '@/components/ui/resizable';
import { splitPaneDividerClassName } from '@/components/ui/split-pane';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import { writeClipboardText } from '@/lib/clipboard';
import {
  invokeOpenPath,
  invokePreviewLocalFile,
  invokeRevealPath,
  isTauriRuntime,
} from '@/lib/ipc/tauri';
import { createPreviewDataUrl, getSftpPreviewDescriptor } from '@/lib/sftp/sftp-preview';
import { formatSize } from '@/lib/sftp/sftp-utils';
import { cn } from '@/lib/utils';
import {
  FOCUS_FILE_EXPLORER_DEFAULT_WIDTH,
  FOCUS_FILE_EXPLORER_MAX_WIDTH,
  FOCUS_FILE_EXPLORER_MIN_WIDTH,
  useFocusStore,
} from '@/stores/focusStore';
import type { ReadRemoteFileResponse } from '@/types';
import {
  SftpPreviewNotice,
  SftpPreviewScrollArea,
  sftpPreviewToolbarToggleActiveClassName,
} from '@/components/sftp/sftp-preview-layout';
import {
  ArchivePreview,
  MarkdownPreview,
  OfficeDocumentPreview,
  PlainTextPreview,
  StructuredDataPreview,
  type PlainTextPreviewToolbarContext,
  type TextPreviewPreferences,
} from '@/components/sftp/sftp-rich-preview';
import {
  buildFocusBreadcrumbParts,
  FocusFileIcon,
  joinWorkspacePath,
  normalizeFocusSlashes,
} from './focus-file-icon';
import { FocusFileExplorer } from './focus-file-explorer';

const SftpPdfPreview = lazy(() =>
  import('@/components/sftp/sftp-pdf-preview').then((module) => ({
    default: module.SftpPdfPreview,
  })),
);

const MIN_PREVIEW_CONTENT_WIDTH = 220;
const TOOLBAR_ICON_BUTTON_CLASS = 'text-muted-foreground hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground [&_svg]:size-3.5';
const PREVIEW_MENU_ITEM_CLASS = "px-2 py-1.5 text-xs leading-4 whitespace-nowrap [&_svg:not([class*='size-'])]:size-3.5";
const PREVIEW_MENU_CHECKBOX_ITEM_CLASS = "w-full py-1.5 pr-8 pl-2 text-xs leading-4 whitespace-nowrap [&_svg:not([class*='size-'])]:size-3.5";

function FocusFileExplorerDivider(): ReactNode {
  const { t } = useI18n();
  const fileExplorerWidth = useFocusStore((state) => state.fileExplorerWidth);
  const setFileExplorerWidth = useFocusStore((state) => state.setFileExplorerWidth);
  const drag = useRef<{ pointer: number; container: HTMLElement } | null>(null);
  const [separatorState, setSeparatorState] = useState<'hover' | 'active'>();

  const endDrag = useCallback((hovered = false): void => {
    drag.current = null;
    setSeparatorState(hovered ? 'hover' : undefined);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, []);

  useEffect(() => () => {
    drag.current = null;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, []);

  const clampForContainer = (width: number, containerWidth: number): number => {
    const maxAllowed = containerWidth > 0
      ? Math.min(FOCUS_FILE_EXPLORER_MAX_WIDTH, Math.max(FOCUS_FILE_EXPLORER_MIN_WIDTH, containerWidth - MIN_PREVIEW_CONTENT_WIDTH))
      : FOCUS_FILE_EXPLORER_MAX_WIDTH;
    return Math.max(FOCUS_FILE_EXPLORER_MIN_WIDTH, Math.min(maxAllowed, width));
  };

  return (
    <div
      data-slot="focus-file-explorer-divider"
      role="separator"
      tabIndex={0}
      aria-label={t('focus.fileExplorer.resize')}
      aria-orientation="vertical"
      aria-valuemin={FOCUS_FILE_EXPLORER_MIN_WIDTH}
      aria-valuemax={FOCUS_FILE_EXPLORER_MAX_WIDTH}
      aria-valuenow={fileExplorerWidth}
      data-separator={separatorState}
      className={cn(
        RESIZABLE_HANDLE_CLASS_NAME,
        splitPaneDividerClassName('horizontal', 'default'),
        'h-full cursor-col-resize touch-none before:absolute before:inset-y-0 before:left-1/2 before:w-1.5 before:-translate-x-1/2',
      )}
      onPointerEnter={() => { if (!drag.current) setSeparatorState('hover'); }}
      onPointerLeave={() => { if (!drag.current) setSeparatorState(undefined); }}
      onDoubleClick={() => setFileExplorerWidth(FOCUS_FILE_EXPLORER_DEFAULT_WIDTH)}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        const container = event.currentTarget.closest<HTMLElement>('[data-slot="focus-file-preview-panel"]');
        if (!container) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, container };
        setSeparatorState('active');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
      }}
      onPointerMove={(event) => {
        if (drag.current?.pointer !== event.pointerId) return;
        const rect = drag.current.container.getBoundingClientRect();
        if (!rect.width) return;
        setFileExplorerWidth(clampForContainer(rect.right - event.clientX, rect.width));
      }}
      onPointerUp={(event) => {
        endDrag(event.currentTarget.matches(':hover'));
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
      onLostPointerCapture={() => { if (drag.current) endDrag(false); }}
      onPointerCancel={() => endDrag(false)}
      onKeyDown={(event) => {
        const next = event.key === 'ArrowLeft'
          ? fileExplorerWidth + 16
          : event.key === 'ArrowRight'
            ? fileExplorerWidth - 16
            : event.key === 'Home'
              ? FOCUS_FILE_EXPLORER_MAX_WIDTH
              : event.key === 'End'
                ? FOCUS_FILE_EXPLORER_MIN_WIDTH
                : null;
        if (next !== null) {
          event.preventDefault();
          const containerWidth = event.currentTarget
            .closest<HTMLElement>('[data-slot="focus-file-preview-panel"]')
            ?.getBoundingClientRect().width ?? 0;
          setFileExplorerWidth(clampForContainer(next, containerWidth));
        }
      }}
    />
  );
}

export interface FocusFilePreviewPanelProps {
  readonly path: string;
  readonly title: string;
  readonly workspaceRoot?: string | null;
  readonly changesSummary?: TurnFileChangesSummary | null;
}

export function FocusFilePreviewPanel({
  path,
  title,
  workspaceRoot = null,
  changesSummary = null,
}: FocusFilePreviewPanelProps): ReactNode {
  const { t } = useI18n();
  const platform = usePlatform();
  const openChangesPane = useFocusStore((state) => state.openChangesPane);
  const openFileTab = useFocusStore((state) => state.openFileTab);
  const fileExplorerOpen = useFocusStore((state) => state.fileExplorerOpen);
  const fileExplorerWidth = useFocusStore((state) => state.fileExplorerWidth);
  const toggleFileExplorer = useFocusStore((state) => state.toggleFileExplorer);
  const [loaded, setLoaded] = useState<{ readonly path: string; readonly content: ReadRemoteFileResponse } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showLoading, setShowLoading] = useState(true);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [wrap, setWrap] = useState(false);
  const [showLineNumbers, setShowLineNumbers] = useState(true);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const lastReloadNonceRef = useRef(reloadNonce);
  const canOpenExternally = isTauriRuntime();
  const findShortcut = platform === 'macos' ? '⌘F' : 'Ctrl+F';
  const content = loaded?.content ?? null;

  useEffect(() => {
    setMoreMenuOpen(false);
  }, [path]);

  useEffect(() => {
    let cancelled = false;
    const isExplicitReload = reloadNonce !== lastReloadNonceRef.current;
    lastReloadNonceRef.current = reloadNonce;
    const hasLoadedContent = loadedRef.current !== null;
    const shouldDelayIndicator = hasLoadedContent && !isExplicitReload;

    setError(null);
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (shouldDelayIndicator) {
      setShowLoading(false);
      timer = setTimeout(() => {
        if (!cancelled) setShowLoading(true);
      }, 150);
    } else {
      setShowLoading(true);
    }

    void invokePreviewLocalFile(path)
      .then((response) => {
        if (cancelled) return;
        if (timer) clearTimeout(timer);
        setLoaded({ path, content: response });
        setShowLoading(false);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        if (timer) clearTimeout(timer);
        setLoaded(null);
        setError(reason instanceof Error ? reason.message : String(reason));
        setShowLoading(false);
      });

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [path, reloadNonce]);

  const handleReload = useCallback(() => {
    setReloadNonce((nonce) => nonce + 1);
  }, []);

  const handleOpenExternal = useCallback(() => {
    if (!canOpenExternally) return;
    void invokeOpenPath(path);
  }, [canOpenExternally, path]);

  const handleReveal = useCallback(() => {
    if (!canOpenExternally) return;
    void invokeRevealPath(path);
  }, [canOpenExternally, path]);

  const handleCopyPath = useCallback(() => {
    void writeClipboardText(path)
      .then(() => toast.success(t('focus.filePreview.copyPathDone')))
      .catch(() => undefined);
  }, [path, t]);

  const handleCopyContent = useCallback((text: string) => {
    void writeClipboardText(text)
      .then(() => toast.success(t('focus.filePreview.copyContentDone')))
      .catch(() => undefined);
  }, [t]);

  const matchedChangedFilePath = useMemo(() => {
    if (!changesSummary) return null;
    const targetNorm = normalizeFocusSlashes(path);
    for (const file of changesSummary.files) {
      if (normalizeFocusSlashes(file.path) === targetNorm) return file.path;
      const joined = joinWorkspacePath(workspaceRoot, file.path);
      if (joined && normalizeFocusSlashes(joined) === targetNorm) return file.path;
    }
    return null;
  }, [changesSummary, path, workspaceRoot]);

  const handleViewChanges = useCallback(() => {
    if (!matchedChangedFilePath) return;
    openChangesPane({ filePath: matchedChangedFilePath });
  }, [matchedChangedFilePath, openChangesPane]);

  const breadcrumb = useMemo(
    () => buildFocusBreadcrumbParts(path, workspaceRoot),
    [path, workspaceRoot],
  );

  const explorerRoot = useMemo(() => {
    const trimmedRoot = workspaceRoot?.trim();
    if (trimmedRoot) return trimmedRoot;
    const normalized = normalizeFocusSlashes(path);
    const lastSlash = normalized.lastIndexOf('/');
    if (lastSlash > 0) return path.slice(0, lastSlash);
    return null;
  }, [path, workspaceRoot]);

  const showExplorer = Boolean(explorerRoot && fileExplorerOpen);

  const handleSelectExplorerFile = useCallback((
    filePath: string,
    fileName: string,
    options?: { readonly preview?: boolean },
  ) => {
    openFileTab(filePath, fileName, options);
  }, [openFileTab]);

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
    <Button type="button" variant="outline" size="sm" onClick={handleOpenExternal}>
      {t('focus.filePreview.openExternal')}
    </Button>
  ) : undefined;

  const renderUnifiedHeader = useCallback((textCtx?: PlainTextPreviewToolbarContext): ReactNode => {
    const metadataParts: string[] = [];
    if (textCtx?.languageLabel) metadataParts.push(textCtx.languageLabel);
    if (textCtx) metadataParts.push(t('sftp.preview.lineCount', { count: textCtx.lineCount }));
    if (content) metadataParts.push(formatSize(content.size));
    return (
      <div
        data-slot="focus-file-preview-toolbar"
        className="col-span-full flex min-h-9 shrink-0 items-center justify-between gap-2 border-b border-app-border/40 bg-card px-3 py-1"
      >
        <Tooltip>
          <TooltipTrigger
            render={(
              <div
                data-slot="focus-file-preview-path"
                aria-label={path}
                className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-xs"
              />
            )}
          >
            {breadcrumb.directories.map((segment, index) => (
              <Fragment key={`${segment}-${index}`}>
                <span className="min-w-0 max-w-[120px] shrink truncate text-muted-foreground">
                  {segment}
                </span>
                <ChevronRightIcon
                  aria-hidden="true"
                  className="size-3 shrink-0 text-muted-foreground/55"
                />
              </Fragment>
            ))}
            <span className="flex max-w-full min-w-0 shrink-0 items-center gap-1 font-medium text-foreground">
              <FocusFileIcon path={path} />
              <span className="min-w-0 truncate">{breadcrumb.fileName || title}</span>
            </span>
          </TooltipTrigger>
          <TooltipContent>{path}</TooltipContent>
        </Tooltip>

        <div data-slot="focus-file-preview-actions" className="flex shrink-0 items-center gap-0.5">
          {matchedChangedFilePath && (
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className={TOOLBAR_ICON_BUTTON_CLASS}
                    data-slot="focus-file-preview-view-changes"
                    aria-label={t('focus.filePreview.viewChanges')}
                    onClick={handleViewChanges}
                  />
                )}
              >
                <FileDiffIcon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>{t('focus.filePreview.viewChanges')}</TooltipContent>
            </Tooltip>
          )}

          {textCtx && (
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className={cn(TOOLBAR_ICON_BUTTON_CLASS, textCtx.showFind && sftpPreviewToolbarToggleActiveClassName)}
                    aria-label={t('sftp.preview.findInFile')}
                    aria-pressed={textCtx.showFind}
                    onClick={textCtx.onToggleFind}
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
                  aria-label={t('focus.filePreview.reload')}
                  disabled={showLoading}
                  onClick={handleReload}
                />
              )}
            >
              <RotateCwIcon aria-hidden="true" className={showLoading ? 'animate-spin' : undefined} />
            </TooltipTrigger>
            <TooltipContent>{t('focus.filePreview.reload')}</TooltipContent>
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
                        data-slot="focus-file-preview-more"
                        aria-label={t('focus.filePreview.moreActions')}
                      />
                    )}
                  />
                )}
              >
                <EllipsisIcon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>{t('focus.filePreview.moreActions')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent
              align="end"
              sideOffset={6}
              className="w-max min-w-44 max-w-64"
            >
              {textCtx && (
                <>
                  <DropdownMenuGroup>
                    <DropdownMenuCheckboxItem
                      className={PREVIEW_MENU_CHECKBOX_ITEM_CLASS}
                      checked={textCtx.wrap}
                      closeOnClick={false}
                      onCheckedChange={() => textCtx.onToggleWrap()}
                    >
                      <WrapTextIcon aria-hidden="true" className="text-muted-foreground" />
                      {t('focus.filePreview.wrapLines')}
                    </DropdownMenuCheckboxItem>
                    <DropdownMenuCheckboxItem
                      className={PREVIEW_MENU_CHECKBOX_ITEM_CLASS}
                      checked={textCtx.showLineNumbers}
                      closeOnClick={false}
                      onCheckedChange={() => textCtx.onToggleLineNumbers()}
                    >
                      <ListOrderedIcon aria-hidden="true" className="text-muted-foreground" />
                      {t('focus.filePreview.lineNumbers')}
                    </DropdownMenuCheckboxItem>
                    {textCtx.canFormatJson && (
                      <DropdownMenuCheckboxItem
                        className={PREVIEW_MENU_CHECKBOX_ITEM_CLASS}
                        checked={textCtx.formatJson}
                        closeOnClick={false}
                        onCheckedChange={() => textCtx.onToggleFormatJson()}
                      >
                        <BracesIcon aria-hidden="true" className="text-muted-foreground" />
                        {t('focus.filePreview.formatJson')}
                      </DropdownMenuCheckboxItem>
                    )}
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator inset className="my-1" />
                </>
              )}

              <DropdownMenuGroup>
                {textCtx && (
                  <DropdownMenuItem
                    size="sm"
                    className={PREVIEW_MENU_ITEM_CLASS}
                    onClick={() => handleCopyContent(textCtx.content)}
                  >
                    <FileTextIcon aria-hidden="true" className="text-muted-foreground" />
                    {t('focus.filePreview.copyContent')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem size="sm" className={PREVIEW_MENU_ITEM_CLASS} onClick={handleCopyPath}>
                  <CopyIcon aria-hidden="true" className="text-muted-foreground" />
                  {t('focus.filePreview.copyPath')}
                </DropdownMenuItem>
              </DropdownMenuGroup>

              {canOpenExternally && (
                <>
                  <DropdownMenuSeparator inset className="my-1" />
                  <DropdownMenuGroup>
                    <DropdownMenuItem size="sm" className={PREVIEW_MENU_ITEM_CLASS} onClick={handleReveal}>
                      <FolderOpenIcon aria-hidden="true" className="text-muted-foreground" />
                      {t('focus.filePreview.reveal')}
                    </DropdownMenuItem>
                    <DropdownMenuItem size="sm" className={PREVIEW_MENU_ITEM_CLASS} onClick={handleOpenExternal}>
                      <ExternalLinkIcon aria-hidden="true" className="text-muted-foreground" />
                      {t('focus.filePreview.openExternal')}
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </>
              )}

              {metadataParts.length > 0 && (
                <>
                  <DropdownMenuSeparator inset className="my-1" />
                  <div
                    data-slot="focus-file-preview-metadata"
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
                data-slot="focus-file-preview-actions-divider"
                className="mx-1 h-3.5 w-px shrink-0 bg-app-border/70"
              />
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className={cn(TOOLBAR_ICON_BUTTON_CLASS, fileExplorerOpen && sftpPreviewToolbarToggleActiveClassName)}
                      data-slot="focus-file-preview-explorer-toggle"
                      aria-label={t(fileExplorerOpen ? 'focus.fileExplorer.hide' : 'focus.fileExplorer.show')}
                      aria-pressed={fileExplorerOpen}
                      onClick={toggleFileExplorer}
                    />
                  )}
                >
                  <FolderTreeIcon aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>
                  {t(fileExplorerOpen ? 'focus.fileExplorer.hide' : 'focus.fileExplorer.show')}
                </TooltipContent>
              </Tooltip>
            </>
          )}
        </div>
      </div>
    );
  }, [
    breadcrumb.directories,
    breadcrumb.fileName,
    canOpenExternally,
    content,
    explorerRoot,
    fileExplorerOpen,
    findShortcut,
    handleCopyContent,
    handleCopyPath,
    handleOpenExternal,
    handleReload,
    handleReveal,
    handleViewChanges,
    matchedChangedFilePath,
    moreMenuOpen,
    path,
    showLoading,
    t,
    title,
    toggleFileExplorer,
  ]);

  const showBlockingLoader = showLoading && (!loaded || loaded.path !== path);
  const isInlineText = !showBlockingLoader && !error && Boolean(content) && descriptor?.kind === 'text';

  const previewBody = showBlockingLoader ? (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <Spinner className="size-5 text-muted-foreground" />
    </div>
  ) : error ? (
    <PanelEmptyState
      icon={<AlertCircleIcon className="size-5" aria-hidden="true" />}
      title={t('focus.filePreview.errorTitle')}
      description={error}
      action={(
        <Button type="button" variant="outline" size="sm" onClick={handleReload}>
          {t('focus.filePreview.retry')}
        </Button>
      )}
    />
  ) : !content || !descriptor ? (
    <PanelEmptyState
      icon={<FileIcon className="size-5" aria-hidden="true" />}
      title={t('focus.filePreview.emptyTitle')}
    />
  ) : descriptor.kind === 'unavailable' ? (
    <SftpPreviewNotice
      title={t('sftp.preview.tooLargeTitle')}
      description={t('sftp.preview.tooLargeDescription')}
      actions={noticeActions}
    />
  ) : descriptor.kind === 'markdown' ? (
    <MarkdownPreview
      content={content.content}
      fileName={content.name}
      active
      preferences={textPreferences}
    />
  ) : descriptor.kind === 'data' ? (
    <StructuredDataPreview
      content={content.content}
      extension={descriptor.extension}
      fileName={content.name}
      active
      preferences={textPreferences}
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
          title={t('focus.filePreview.binaryTitle')}
          description={t('focus.filePreview.binaryDescription')}
          actions={noticeActions}
        />
      )}
    />
  ) : (
    <SftpPreviewNotice
      title={t('focus.filePreview.binaryTitle')}
      description={t('focus.filePreview.binaryDescription')}
      actions={noticeActions}
    />
  );

  return (
    <section
      data-slot="focus-file-preview-panel"
      aria-label={t('focus.filePreview.ariaLabel', { name: title })}
      style={showExplorer ? ({
        '--focus-file-explorer-width': `min(${fileExplorerWidth}px, max(${FOCUS_FILE_EXPLORER_MIN_WIDTH}px, calc(100% - ${MIN_PREVIEW_CONTENT_WIDTH}px)))`,
      } as CSSProperties) : undefined}
      className={cn(
        '@container/preview grid min-h-0 min-w-0 flex-1 grid-rows-[auto_minmax(0,1fr)] overflow-hidden bg-card',
        showExplorer
          ? 'grid-cols-[minmax(0,1fr)_1px_var(--focus-file-explorer-width)]'
          : 'grid-cols-[minmax(0,1fr)]',
      )}
    >
      {isInlineText && content && loaded ? (
        <PlainTextPreview
          key={loaded.path}
          content={content.content}
          fileName={content.name}
          active
          preferences={textPreferences}
          renderToolbar={renderUnifiedHeader}
        />
      ) : (
        <>
          {renderUnifiedHeader()}
          <div key={loaded?.path ?? 'empty'} className="flex min-h-0 min-w-0 flex-col overflow-hidden">
            {previewBody}
          </div>
        </>
      )}

      {showExplorer && explorerRoot && (
        <>
          <FocusFileExplorerDivider />
          <FocusFileExplorer
            key={explorerRoot}
            rootPath={explorerRoot}
            activeFilePath={path}
            onSelectFile={handleSelectExplorerFile}
          />
        </>
      )}
    </section>
  );
}
