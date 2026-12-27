import React, { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Dialog, DialogClose, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EmptyState, Spinner } from '@/components/ui/empty-state';
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { UnsavedChangesDialog } from '@/components/code-editor/unsaved-changes-dialog';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import type {
  SftpPreviewEditActions,
  SftpPreviewFileActions,
  SftpPreviewNavigation,
  SftpPreviewTarget,
} from '@/hooks/useSftpPaneActions';
import { getSftpCodeLanguageLabel } from '@/lib/sftp/sftp-code-highlight';
import { countTextLines } from '@/lib/sftp/sftp-preview-text';
import { formatSize } from '@/lib/sftp/sftp-utils';
import { createPreviewDataUrl, formatHexPreviewRows, getFileExtension, getSftpPreviewDescriptor, type SftpPreviewDescriptor } from '@/lib/sftp/sftp-preview';
import { decodePreviewBase64 } from '@/lib/sftp/sftp-rich-preview';
import { cn } from '@/lib/utils';
import type {
  FileEditReadOnlyReason,
  ReadEditableFileResponse,
  ReadRemoteFileResponse,
  TextLineEnding,
} from '@/types';
import {
  AlertTriangleIcon,
  BinaryIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FileIcon,
  Grid2x2Icon,
  InfoIcon,
  ListOrderedIcon,
  Maximize2Icon,
  Minimize2Icon,
  RotateCcwIcon,
  RotateCwIcon,
  ScanIcon,
  SearchIcon,
  WrapTextIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from 'lucide-react';

const CodeEditor = lazy(() =>
  import('@/components/code-editor/code-editor').then((module) => ({
    default: module.CodeEditor,
  })),
);
import { SftpDialogBody, SftpDialogContent } from './sftp-dialog-layout';
import { SftpPreviewOpenControls } from './sftp-preview-file-actions';
import { SftpPdfPreview } from './sftp-pdf-preview';
import {
  sftpPreviewContentClassName,
  SftpPreviewNotice,
  SftpPreviewPage,
  SftpPreviewScrollArea,
  SftpPreviewTable,
  SftpPreviewToolbar,
  sftpPreviewToolbarToggleActiveClassName,
} from './sftp-preview-layout';
import {
  ArchivePreview,
  MarkdownPreview,
  OfficeDocumentPreview,
  PlainTextPreview,
  StructuredDataPreview,
  type PreviewTabsViewMode,
  type TextPreviewPreferences,
} from './sftp-rich-preview';

export interface SftpPreviewDialogProps {
  target?: SftpPreviewTarget;
  content?: ReadRemoteFileResponse;
  error?: string;
  open: boolean;
  onClose: () => void;
  onRetry?: () => void;
  fileActions?: SftpPreviewFileActions;
  editActions?: SftpPreviewEditActions;
  navigation?: SftpPreviewNavigation;
}

interface SftpEditSession {
  readonly path: string;
  readonly draftContent: string;
  readonly baseContent: string;
  readonly baseSha256: string | null;
  readonly baseModifiedMs: number | null;
  readonly size: number;
  readonly lineEnding: TextLineEnding;
  readonly hasBom: boolean;
  readonly largeFileMode: boolean;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly savedOnce: boolean;
  readonly conflict: { readonly currentSha256: string | null; readonly currentModifiedMs: number | null } | null;
  readonly revision: number;
}

type SftpReadOnlyReasonKey =
  | 'editor.readOnly.tooLarge'
  | 'editor.readOnly.nonUtf8'
  | 'editor.readOnly.permissionDenied';

function sftpReadOnlyReasonKey(reason: FileEditReadOnlyReason | null): SftpReadOnlyReasonKey {
  if (reason === 'too_large') return 'editor.readOnly.tooLarge';
  if (reason === 'non_utf8') return 'editor.readOnly.nonUtf8';
  if (reason === 'permission_denied') return 'editor.readOnly.permissionDenied';
  return 'editor.readOnly.tooLarge';
}

interface PreviewRendererProps {
  content: ReadRemoteFileResponse;
  descriptor: SftpPreviewDescriptor;
  active: boolean;
  textPreferences: TextPreviewPreferences;
  noticeActions?: React.ReactNode;
  canEnterEdit?: boolean;
  isPartial?: boolean;
  loadingEdit?: boolean;
  editSession?: SftpEditSession | null;
  onEnterEdit?: () => void;
  onExitEdit?: () => void;
  onEditDraftChange?: (nextValue: string) => void;
  onSaveEdit?: (force?: boolean) => void;
  onReloadEditFromDisk?: () => void;
}

const TRANSPARENT_IMAGE_EXTENSIONS = new Set(['png', 'svg', 'webp', 'gif', 'ico', 'avif', 'apng']);
const HEX_PREVIEW_BYTE_LIMIT = 4096;
const SWITCH_SPINNER_DELAY_MS = 120;
const BUSY_INDICATOR_DELAY_MS = 150;

function useDelayedBusy(busy: boolean): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!busy) {
      setVisible(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setVisible(true), BUSY_INDICATOR_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [busy]);
  return busy && visible;
}

const StableBusyLabel: React.FC<{ label: string; busy: boolean }> = ({ label, busy }) => (
  <span className="inline-grid place-items-center">
    <span className={cn('col-start-1 row-start-1', busy && 'invisible')}>{label}</span>
    {busy && <Spinner aria-hidden="true" className="col-start-1 row-start-1 size-3" />}
  </span>
);

function isEditableOrInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
    return true;
  }
  return Boolean(target.closest('[role="tab"], [role="menuitem"], [role="listbox"]'));
}

const MediaUnavailable: React.FC<{ actions?: React.ReactNode }> = ({ actions }) => {
  const { t } = useI18n();
  return (
    <SftpPreviewNotice
      title={t('sftp.preview.mediaUnavailableTitle')}
      description={t('sftp.preview.mediaUnavailableDescription')}
      actions={actions}
    />
  );
};

const ImagePreview: React.FC<{
  dataUrl: string;
  name: string;
  extension: string;
  active: boolean;
  noticeActions?: React.ReactNode;
}> = ({ dataUrl, name, extension, active, noticeActions }) => {
  const { t } = useI18n();
  const [zoom, setZoom] = useState(1);
  const [fitMode, setFitMode] = useState<'fit' | 'actual'>('fit');
  const [rotation, setRotation] = useState<0 | 90 | 180 | 270>(0);
  const [checkerboard, setCheckerboard] = useState(false);
  const [failed, setFailed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number }>();
  const [renderedSize, setRenderedSize] = useState<{ width: number; height: number }>();
  const viewportRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const dragStateRef = useRef<{ startX: number; startY: number; scrollLeft: number; scrollTop: number } | null>(null);
  const supportsTransparency = TRANSPARENT_IMAGE_EXTENSIONS.has(extension);

  const fitImageToViewport = useCallback((image: HTMLImageElement) => {
    const sourceWidth = image.naturalWidth || image.clientWidth;
    const sourceHeight = image.naturalHeight || image.clientHeight;
    if (sourceWidth <= 0 || sourceHeight <= 0) return;

    if (image.naturalWidth > 0 && image.naturalHeight > 0) {
      setNaturalSize((current) =>
        current && current.width === image.naturalWidth && current.height === image.naturalHeight
          ? current
          : { width: image.naturalWidth, height: image.naturalHeight },
      );
    }

    // Reserve 16 px on each side, 8 px above, and 16 px below the fitted image.
    const viewportWidth = viewportRef.current?.clientWidth ?? 0;
    const viewportHeight = viewportRef.current?.clientHeight ?? 0;
    const availableWidth = viewportWidth > 32 ? viewportWidth - 32 : sourceWidth;
    const availableHeight = viewportHeight > 24 ? viewportHeight - 24 : sourceHeight;
    const scale = Math.min(1, availableWidth / sourceWidth, availableHeight / sourceHeight);
    setRenderedSize({
      width: Math.floor(sourceWidth * scale),
      height: Math.floor(sourceHeight * scale),
    });
  }, []);

  useEffect(() => {
    setZoom(1);
    setFitMode('fit');
    setRotation(0);
    setCheckerboard(false);
    setFailed(false);
    setNaturalSize(undefined);
    setRenderedSize(undefined);
  }, [dataUrl]);

  useEffect(() => {
    if (failed) return undefined;
    const viewport = viewportRef.current;
    const image = imageRef.current;
    if (!viewport || !image || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => fitImageToViewport(image));
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [dataUrl, failed, fitImageToViewport]);

  useEffect(() => {
    if (failed) return undefined;
    const viewport = viewportRef.current;
    if (!viewport) return undefined;
    const handleWheel = (event: WheelEvent): void => {
      if ((!event.ctrlKey && !event.metaKey) || event.deltaY === 0) return;
      event.preventDefault();
      setZoom((value) => {
        const next = event.deltaY < 0 ? value + 0.25 : value - 0.25;
        return Math.min(4, Math.max(0.25, Number(next.toFixed(2))));
      });
    };
    viewport.addEventListener('wheel', handleWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', handleWheel);
  }, [dataUrl, failed]);

  useEffect(() => {
    if (!active) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableOrInteractiveTarget(event.target)) return;
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        setZoom((value) => Math.min(4, Number((value + 0.25).toFixed(2))));
      } else if (event.key === '-') {
        event.preventDefault();
        setZoom((value) => Math.max(0.25, Number((value - 0.25).toFixed(2))));
      } else if (event.key === '0') {
        event.preventDefault();
        setFitMode('fit');
        setZoom(1);
        setRotation(0);
      } else if (event.key === '1') {
        event.preventDefault();
        setFitMode((mode) => (mode === 'actual' ? 'fit' : 'actual'));
        setZoom(1);
      } else if (event.key.toLowerCase() === 'r') {
        event.preventDefault();
        setRotation((deg) => ((deg + 90) % 360) as 0 | 90 | 180 | 270);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [active]);

  if (failed) return <MediaUnavailable actions={noticeActions} />;

  const baseSize = fitMode === 'actual' && naturalSize ? naturalSize : renderedSize;
  const displayWidth = baseSize ? Math.max(1, Math.round(baseSize.width * zoom)) : undefined;
  const displayHeight = baseSize ? Math.max(1, Math.round(baseSize.height * zoom)) : undefined;
  const effectivePercent = naturalSize && displayWidth
    ? Math.round((displayWidth / naturalSize.width) * 100)
    : Math.round(zoom * 100);
  const isRotatedQuarter = rotation === 90 || rotation === 270;
  const frameWidth = isRotatedQuarter ? displayHeight : displayWidth;
  const frameHeight = isRotatedQuarter ? displayWidth : displayHeight;
  const isDefaultView = fitMode === 'fit' && zoom === 1 && rotation === 0;
  const canPan = zoom > 1 || fitMode === 'actual';

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current;
    if (!viewport || event.button !== 0) return;
    if (viewport.scrollWidth <= viewport.clientWidth && viewport.scrollHeight <= viewport.clientHeight) return;
    dragStateRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      scrollLeft: viewport.scrollLeft,
      scrollTop: viewport.scrollTop,
    };
    setDragging(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    const viewport = viewportRef.current;
    if (!drag || !viewport) return;
    viewport.scrollLeft = drag.scrollLeft - (event.clientX - drag.startX);
    viewport.scrollTop = drag.scrollTop - (event.clientY - drag.startY);
  };

  const handlePointerEnd = () => {
    if (!dragStateRef.current) return;
    dragStateRef.current = null;
    setDragging(false);
  };

  return (
    <>
      <SftpPreviewToolbar size="sm">
        <div className="flex min-w-0 items-center gap-1.5 tabular-nums">
          {naturalSize && (
            <>
              <span data-slot="sftp-preview-image-dimensions" className="hidden truncate @min-sm/preview:inline">
                {`${naturalSize.width} × ${naturalSize.height}`}
              </span>
              <span aria-hidden="true" className="hidden text-muted-foreground/50 @min-sm/preview:inline">·</span>
            </>
          )}
          <span data-slot="sftp-preview-image-zoom">{effectivePercent}%</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {supportsTransparency && (
            <Tooltip>
              <TooltipTrigger render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className={cn('[&_svg]:size-3.5', checkerboard && sftpPreviewToolbarToggleActiveClassName)}
                  aria-pressed={checkerboard}
                  onClick={() => setCheckerboard((value) => !value)}
                />
              }>
                <Grid2x2Icon />
                <span className="sr-only">{t('sftp.preview.image.toggleCheckerboard')}</span>
              </TooltipTrigger>
              <TooltipContent>{t('sftp.preview.image.toggleCheckerboard')}</TooltipContent>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger render={
              <Button
                variant="ghost"
                size="icon-xs"
                className="[&_svg]:size-3.5"
                onClick={() => setRotation((deg) => ((deg + 90) % 360) as 0 | 90 | 180 | 270)}
              />
            }>
              <RotateCwIcon />
              <span className="sr-only">{t('sftp.preview.image.rotate')}</span>
            </TooltipTrigger>
            <TooltipContent>{`${t('sftp.preview.image.rotate')} (R)`}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={
              <Button
                variant="ghost"
                size="icon-xs"
                className={cn('[&_svg]:size-3.5', fitMode === 'actual' && sftpPreviewToolbarToggleActiveClassName)}
                aria-pressed={fitMode === 'actual'}
                disabled={!naturalSize}
                onClick={() => {
                  setFitMode((mode) => (mode === 'actual' ? 'fit' : 'actual'));
                  setZoom(1);
                }}
              />
            }>
              <ScanIcon />
              <span className="sr-only">{t('sftp.preview.image.actualSize')}</span>
            </TooltipTrigger>
            <TooltipContent>{`${t('sftp.preview.image.actualSize')} (1)`}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={
              <Button
                variant="ghost"
                size="icon-xs"
                className="[&_svg]:size-3.5"
                onClick={() => setZoom((value) => Math.max(0.25, Number((value - 0.25).toFixed(2))))}
                disabled={zoom <= 0.25}
              />
            }>
              <ZoomOutIcon />
              <span className="sr-only">{t('sftp.preview.zoomOut')}</span>
            </TooltipTrigger>
            <TooltipContent>{`${t('sftp.preview.zoomOut')} (-)`}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={
              <Button
                variant="ghost"
                size="icon-xs"
                className="[&_svg]:size-3.5"
                onClick={() => setZoom((value) => Math.min(4, Number((value + 0.25).toFixed(2))))}
                disabled={zoom >= 4}
              />
            }>
              <ZoomInIcon />
              <span className="sr-only">{t('sftp.preview.zoomIn')}</span>
            </TooltipTrigger>
            <TooltipContent>{`${t('sftp.preview.zoomIn')} (+)`}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={
              <Button
                variant="ghost"
                size="icon-xs"
                className="[&_svg]:size-3.5"
                onClick={() => {
                  setFitMode('fit');
                  setZoom(1);
                  setRotation(0);
                }}
                disabled={isDefaultView}
              />
            }>
              <RotateCcwIcon />
              <span className="sr-only">{t('sftp.preview.resetZoom')}</span>
            </TooltipTrigger>
            <TooltipContent>{`${t('sftp.preview.resetZoom')} (0)`}</TooltipContent>
          </Tooltip>
        </div>
      </SftpPreviewToolbar>
      <SftpPreviewScrollArea viewportRef={viewportRef} horizontal>
        <div
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          className={cn(
            'grid min-h-full w-max min-w-full place-items-center px-4 pt-2 pb-4',
            canPan && (dragging ? 'cursor-grabbing select-none' : 'cursor-grab'),
          )}
        >
          {dataUrl ? (
            <div
              data-slot="sftp-preview-image-frame"
              className={cn(
                'relative flex items-center justify-center rounded-md',
                checkerboard && 'sftp-preview-checkerboard ring-1 ring-app-border/60',
              )}
              style={
                frameWidth && frameHeight
                  ? { width: frameWidth, height: frameHeight }
                  : undefined
              }
            >
              <img
                ref={imageRef}
                src={dataUrl}
                alt={name}
                draggable={false}
                onError={() => setFailed(true)}
                onLoad={(event) => fitImageToViewport(event.currentTarget)}
                onDoubleClick={() => {
                  if (fitMode === 'fit' && zoom === 1) {
                    setZoom(2);
                  } else {
                    setFitMode('fit');
                    setZoom(1);
                  }
                }}
                className={cn(
                  'block rounded-md object-contain shadow-sm',
                  !canPan && 'cursor-zoom-in',
                  displayWidth && displayHeight ? 'max-h-none max-w-none' : 'max-h-[60vh] max-w-full',
                )}
                style={
                  displayWidth && displayHeight
                    ? {
                        width: displayWidth,
                        height: displayHeight,
                        transform: rotation ? `rotate(${rotation}deg)` : undefined,
                      }
                    : rotation
                      ? { transform: `rotate(${rotation}deg)` }
                      : undefined
                }
              />
            </div>
          ) : null}
        </div>
      </SftpPreviewScrollArea>
    </>
  );
};

const MediaPreview: React.FC<{
  dataUrl: string;
  kind: 'audio' | 'video';
  name: string;
  noticeActions?: React.ReactNode;
}> = ({ dataUrl, kind, name, noticeActions }) => {
  const [failed, setFailed] = useState(false);
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  useEffect(() => setFailed(false), [dataUrl]);
  useEffect(() => {
    const element = mediaRef.current;
    if (!element || !dataUrl || failed) return undefined;
    element.setAttribute('src', dataUrl);
    return () => {
      try {
        element.pause();
      } catch {
        // Ignore jsdom / detached media pause errors.
      }
      element.removeAttribute('src');
      try {
        element.load();
      } catch {
        // Ignore jsdom not-implemented load() errors.
      }
    };
  }, [dataUrl, failed, kind]);
  if (failed) return <MediaUnavailable actions={noticeActions} />;
  if (!dataUrl) return null;

  return (
    <div className={cn(sftpPreviewContentClassName, 'flex items-center justify-center px-4 pt-2 pb-4')}>
      {kind === 'audio' ? (
        <audio
          ref={(node) => { mediaRef.current = node; }}
          aria-label={name}
          className="w-full max-w-lg"
          controls
          onError={() => setFailed(true)}
        />
      ) : (
        <video
          ref={(node) => { mediaRef.current = node; }}
          aria-label={name}
          className="max-h-full max-w-full rounded-lg bg-black shadow-sm"
          controls
          onError={() => setFailed(true)}
        />
      )}
    </div>
  );
};

const BinaryPreview: React.FC<{ content: string | Uint8Array; isArchive: boolean; totalSize?: number }> = ({
  content,
  isArchive,
  totalSize,
}) => {
  const { t } = useI18n();
  const titleId = useId();
  const descriptionId = useId();
  const rows = useMemo(() => formatHexPreviewRows(content, HEX_PREVIEW_BYTE_LIMIT), [content]);
  const description = totalSize !== undefined && totalSize > HEX_PREVIEW_BYTE_LIMIT
    ? t('sftp.preview.hexDescriptionPartial', { total: formatSize(totalSize) })
    : t('sftp.preview.hexDescription');

  return (
    <SftpPreviewScrollArea className="bg-app-surface" horizontal size="default">
      <div className="mx-auto max-w-3xl @min-4xl/preview:px-6">
        <div className="sticky left-0 flex items-start gap-1 px-4 py-2 leading-5">
          <BinaryIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="flex min-w-0 flex-col @min-xl/preview:flex-row @min-xl/preview:items-baseline @min-xl/preview:gap-2">
            <h2 id={titleId} className="text-sm font-medium">
              {isArchive ? t('sftp.preview.archiveTitle') : t('sftp.preview.binaryTitle')}
            </h2>
            <p id={descriptionId} className="text-xs text-muted-foreground">{description}</p>
          </div>
        </div>
        <SftpPreviewTable className="min-w-max" aria-labelledby={titleId} aria-describedby={descriptionId}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col" className="w-24">{t('sftp.preview.hex.offset')}</TableHead>
              <TableHead scope="col">{t('sftp.preview.hex.bytes')}</TableHead>
              <TableHead scope="col" className="w-44">{t('sftp.preview.hex.ascii')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody className="font-mono">
            {rows.map(({ offset, hex, ascii }) => (
              <TableRow key={offset} className="even:bg-muted/25">
                <TableCell className="text-muted-foreground">{offset}</TableCell>
                <TableCell className="whitespace-pre">{hex}</TableCell>
                <TableCell className="whitespace-pre text-muted-foreground">{ascii}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </SftpPreviewTable>
      </div>
    </SftpPreviewScrollArea>
  );
};

const FontPreview: React.FC<{ dataUrl: string; noticeActions?: React.ReactNode }> = ({ dataUrl, noticeActions }) => {
  const { t } = useI18n();
  const [family, setFamily] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFamily(undefined);
    setFailed(false);
    if (typeof FontFace === 'undefined' || !document.fonts) {
      setFailed(true);
      return undefined;
    }
    let active = true;
    const familyName = `ShellSpanPreview-${Date.now().toString(36)}`;
    const fontFace = new FontFace(familyName, `url("${dataUrl}")`);
    void fontFace
      .load()
      .then((loaded) => {
        if (!active) return;
        document.fonts.add(loaded);
        setFamily(familyName);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      document.fonts.delete(fontFace);
    };
  }, [dataUrl]);

  if (failed) return <MediaUnavailable actions={noticeActions} />;
  return (
    <SftpPreviewScrollArea>
      <SftpPreviewPage className="gap-5 wrap-anywhere" style={{ fontFamily: family }}>
        <p className="text-xs text-muted-foreground">{family ? t('sftp.preview.fontLoaded') : t('sftp.preview.fontLoading')}</p>
        <p className="text-6xl leading-tight">Aa 字</p>
        <p className="text-2xl leading-relaxed">The quick brown fox jumps over the lazy dog.</p>
        <p className="text-2xl leading-relaxed">天地玄黄，宇宙洪荒。你好，世界。</p>
        <p className="text-xl tracking-wide">ABCDEFGHIJKLMNOPQRSTUVWXYZ</p>
        <p className="text-xl tracking-wide">abcdefghijklmnopqrstuvwxyz</p>
        <p className="text-xl tracking-wide">0123456789 !@#$%^&amp;*()</p>
      </SftpPreviewPage>
    </SftpPreviewScrollArea>
  );
};

const LARGE_IMAGE_BASE64_THRESHOLD = 350_000;

interface PreviewMediaUrlState {
  url: string;
  failed: boolean;
}

function usePreviewMediaUrl(
  content: ReadRemoteFileResponse,
  descriptor: SftpPreviewDescriptor,
): PreviewMediaUrlState {
  const hasBinaryBytes = content.contentBytes instanceof Uint8Array;
  const shouldUseBlobUrl =
    typeof URL !== 'undefined'
    && typeof URL.createObjectURL === 'function'
    && (
      (hasBinaryBytes && (
        descriptor.kind === 'image'
        || descriptor.kind === 'audio'
        || descriptor.kind === 'video'
        || descriptor.kind === 'font'
      ))
      || (
        content.contentEncoding === 'base64'
        && (
          descriptor.kind === 'audio'
          || descriptor.kind === 'video'
          || (descriptor.kind === 'image' && content.content.length > LARGE_IMAGE_BASE64_THRESHOLD)
        )
      )
    );

  const [blobState, setBlobState] = useState<{
    content: string;
    contentBytes?: Uint8Array;
    mimeType: string;
    url: string;
    failed: boolean;
  } | null>(null);

  useEffect(() => {
    if (!shouldUseBlobUrl) {
      setBlobState(null);
      return undefined;
    }
    let url = '';
    try {
      const bytes = content.contentBytes ?? decodePreviewBase64(content.content);
      const blobPart = bytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : bytes.slice();
      url = URL.createObjectURL(new Blob([blobPart], { type: descriptor.mimeType }));
      setBlobState({
        content: content.content,
        contentBytes: content.contentBytes,
        mimeType: descriptor.mimeType,
        url,
        failed: false,
      });
    } catch {
      setBlobState({
        content: content.content,
        contentBytes: content.contentBytes,
        mimeType: descriptor.mimeType,
        url: '',
        failed: true,
      });
      return undefined;
    }
    return () => {
      if (url && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url);
      }
    };
  }, [content.content, content.contentBytes, descriptor.mimeType, shouldUseBlobUrl]);

  if (shouldUseBlobUrl) {
    const matchesCurrent =
      blobState !== null
      && blobState.content === content.content
      && blobState.contentBytes === content.contentBytes
      && blobState.mimeType === descriptor.mimeType;
    return matchesCurrent
      ? { url: blobState.url, failed: blobState.failed }
      : { url: '', failed: false };
  }
  if (content.contentEncoding === 'base64') {
    return { url: createPreviewDataUrl(content.content, descriptor.mimeType), failed: false };
  }
  if (descriptor.kind === 'image' && descriptor.extension === 'svg') {
    return { url: `data:${descriptor.mimeType};charset=utf-8,${encodeURIComponent(content.content)}`, failed: false };
  }
  return { url: '', failed: false };
}

const PreviewRenderer: React.FC<PreviewRendererProps> = ({
  content,
  descriptor,
  active,
  textPreferences,
  noticeActions,
  canEnterEdit = false,
  isPartial = false,
  loadingEdit = false,
  editSession,
  onEnterEdit,
  onExitEdit,
  onEditDraftChange,
  onSaveEdit,
  onReloadEditFromDisk,
}) => {
  const { t } = useI18n();
  const platform = usePlatform();
  const [findOpen, setFindOpen] = useState(false);
  const [markdownViewMode, setMarkdownViewMode] = useState<PreviewTabsViewMode>('preview');
  const markdownViewModeRef = useRef<PreviewTabsViewMode>(markdownViewMode);
  markdownViewModeRef.current = markdownViewMode;
  const preEditMarkdownModeRef = useRef<PreviewTabsViewMode>('preview');
  const { url: dataUrl, failed: mediaFailed } = usePreviewMediaUrl(content, descriptor);
  const findShortcut = platform === 'macos' ? '⌘F' : 'Ctrl+F';
  const saveShortcut = platform === 'macos' ? '⌘S' : 'Ctrl+S';
  const activeEdit = editSession && editSession.path === content.path ? editSession : null;
  const isEditing = activeEdit !== null;
  const prevEditingRef = useRef(isEditing);
  const showEditSpinner = useDelayedBusy(loadingEdit);
  const showSaveSpinner = useDelayedBusy(Boolean(activeEdit?.saving));

  useEffect(() => {
    setFindOpen(false);
    setMarkdownViewMode('preview');
    preEditMarkdownModeRef.current = 'preview';
    prevEditingRef.current = false;
  }, [content.path]);

  useEffect(() => {
    setFindOpen(false);
    if (isEditing && !prevEditingRef.current) {
      preEditMarkdownModeRef.current = markdownViewModeRef.current;
      setMarkdownViewMode('source');
    } else if (!isEditing && prevEditingRef.current) {
      setMarkdownViewMode(preEditMarkdownModeRef.current);
    }
    prevEditingRef.current = isEditing;
  }, [isEditing]);

  const canSave = Boolean(activeEdit && activeEdit.dirty && !activeEdit.conflict);
  const toolbarEditControls = activeEdit ? (
    <>
      <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-app-border/70" />
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-slot="sftp-preview-cancel-edit"
        className="text-muted-foreground hover:text-foreground"
        disabled={activeEdit.saving}
        onClick={onExitEdit}
      >
        {!activeEdit.dirty && activeEdit.savedOnce ? t('editor.done') : t('common.cancel')}
      </Button>
      <Tooltip>
        <TooltipTrigger
          render={(
            <Button
              type="button"
              variant={canSave ? 'default' : 'soft'}
              size="xs"
              data-slot="sftp-preview-save"
              disabled={activeEdit.saving || !canSave}
              onClick={() => onSaveEdit?.(false)}
            />
          )}
        >
          <StableBusyLabel label={t('editor.save')} busy={showSaveSpinner} />
        </TooltipTrigger>
        <TooltipContent>{`${t('editor.save')} (${saveShortcut})`}</TooltipContent>
      </Tooltip>
    </>
  ) : canEnterEdit && onEnterEdit ? (
    <>
      <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-app-border/70" />
      {isPartial ? (
        <Tooltip>
          <TooltipTrigger
            render={(
              <Button
                type="button"
                variant="soft"
                size="xs"
                data-slot="sftp-preview-edit"
                disabled={loadingEdit}
                onClick={onEnterEdit}
              />
            )}
          >
            <StableBusyLabel label={t('editor.edit')} busy={showEditSpinner} />
          </TooltipTrigger>
          <TooltipContent>{t('editor.loadFullToEdit')}</TooltipContent>
        </Tooltip>
      ) : (
        <Button
          type="button"
          variant="soft"
          size="xs"
          data-slot="sftp-preview-edit"
          disabled={loadingEdit}
          onClick={onEnterEdit}
        >
          <StableBusyLabel label={t('editor.edit')} busy={showEditSpinner} />
        </Button>
      )}
    </>
  ) : null;

  const editBanners = activeEdit && (
    <>
      {activeEdit.conflict && (
        <div className="shrink-0 border-b border-app-border/40 bg-card px-3 py-2">
          <Alert variant="warning" surface="soft" size="sm" data-slot="code-editor-conflict-alert">
            <AlertTriangleIcon aria-hidden="true" />
            <AlertTitle>{t('editor.conflict.title')}</AlertTitle>
            <AlertDescription className="flex flex-col gap-2">
              <span>{t('editor.conflict.description')}</span>
              <div className="flex flex-wrap items-center gap-2">
                {onReloadEditFromDisk && (
                  <Button
                    type="button"
                    variant="soft"
                    size="sm"
                    disabled={activeEdit.saving}
                    onClick={onReloadEditFromDisk}
                  >
                    {t('editor.conflict.reload')}
                  </Button>
                )}
                {onSaveEdit && (
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={activeEdit.saving}
                    onClick={() => onSaveEdit(true)}
                  >
                    {t('editor.conflict.overwrite')}
                  </Button>
                )}
              </div>
            </AlertDescription>
          </Alert>
        </div>
      )}
      {!activeEdit.conflict && activeEdit.largeFileMode && (
        <div
          data-slot="code-editor-large-file-banner"
          className="flex shrink-0 items-center gap-1 border-b border-app-border/40 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
        >
          <InfoIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0">{t('editor.largeFileNotice')}</span>
        </div>
      )}
    </>
  );

  if (descriptor.kind === 'unavailable') {
    return (
      <SftpPreviewNotice
        title={t('sftp.preview.tooLargeTitle')}
        description={t('sftp.preview.tooLargeDescription')}
        actions={noticeActions}
      />
    );
  }
  if (descriptor.kind === 'text') {
    if (activeEdit) {
      const languageLabel = getSftpCodeLanguageLabel(content.name);
      const lineCount = countTextLines(activeEdit.draftContent);
      return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card">
          <SftpPreviewToolbar size="sm">
            <div className="flex min-w-0 items-center gap-1.5">
              {languageLabel && (
                <>
                  <span data-slot="sftp-preview-language" className="hidden shrink-0 font-medium text-foreground/80 @min-sm/preview:inline">
                    {languageLabel}
                  </span>
                  <span aria-hidden="true" className="hidden text-muted-foreground/50 @min-sm/preview:inline">·</span>
                </>
              )}
              <span className="min-w-0 truncate tabular-nums">
                {t('sftp.preview.lineCount', { count: lineCount })}
              </span>
              <span aria-hidden="true" className="hidden text-muted-foreground/50 @min-sm/preview:inline">·</span>
              <span data-slot="sftp-preview-editing-status" className="hidden shrink-0 font-medium text-primary @min-sm/preview:inline">
                {t('editor.editing')}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className={cn('[&_svg]:size-3.5', findOpen && sftpPreviewToolbarToggleActiveClassName)}
                      aria-pressed={findOpen}
                      aria-label={t('sftp.preview.findInFile')}
                      onClick={() => setFindOpen((value) => !value)}
                    />
                  )}
                >
                  <SearchIcon aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>{`${t('sftp.preview.findInFile')} (${findShortcut})`}</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className={cn('[&_svg]:size-3.5', textPreferences.showLineNumbers && sftpPreviewToolbarToggleActiveClassName)}
                      aria-pressed={textPreferences.showLineNumbers}
                      aria-label={t('sftp.preview.toggleLineNumbers')}
                      onClick={() => textPreferences.onShowLineNumbersChange(!textPreferences.showLineNumbers)}
                    />
                  )}
                >
                  <ListOrderedIcon aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>{t('sftp.preview.toggleLineNumbers')}</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className={cn('[&_svg]:size-3.5', textPreferences.wrap && sftpPreviewToolbarToggleActiveClassName)}
                      aria-pressed={textPreferences.wrap}
                      aria-label={t('sftp.preview.toggleWrap')}
                      onClick={() => textPreferences.onWrapChange(!textPreferences.wrap)}
                    />
                  )}
                >
                  <WrapTextIcon aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>{t('sftp.preview.toggleWrap')}</TooltipContent>
              </Tooltip>
              <CopyButton
                text={activeEdit.draftContent}
                label={t('sftp.preview.copyContent')}
                iconOnly
                size="icon-xs"
                className="[&_svg]:size-3.5"
              />
              {toolbarEditControls}
            </div>
          </SftpPreviewToolbar>
          {editBanners}
          <Suspense
            fallback={(
              <div className="flex min-h-0 flex-1 items-center justify-center p-6">
                <Spinner className="size-5 text-muted-foreground" />
              </div>
            )}
          >
            <CodeEditor
              documentKey={`sftp-preview:${content.path}`}
              value={activeEdit.draftContent}
              revision={activeEdit.revision}
              fileName={content.name}
              readOnly={false}
              largeFileMode={activeEdit.largeFileMode}
              wrap={textPreferences.wrap}
              showLineNumbers={textPreferences.showLineNumbers}
              active={active}
              findOpen={findOpen}
              onFindOpenChange={setFindOpen}
              onChange={(nextValue) => onEditDraftChange?.(nextValue)}
              onSave={() => onSaveEdit?.(false)}
            />
          </Suspense>
        </div>
      );
    }
    return (
      <PlainTextPreview
        content={content.content}
        fileName={content.name}
        active={active}
        preferences={textPreferences}
        extraActions={toolbarEditControls}
      />
    );
  }
  if (descriptor.kind === 'markdown') {
    if (activeEdit) {
      return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {editBanners}
          <MarkdownPreview
            content={activeEdit.draftContent}
            fileName={content.name}
            active={active}
            preferences={textPreferences}
            viewMode={markdownViewMode}
            onViewModeChange={setMarkdownViewMode}
            findOpen={findOpen}
            onFindOpenChange={setFindOpen}
            summary={(
              <span data-slot="sftp-preview-editing-status" className="hidden font-medium text-primary @min-sm/preview:inline">
                {t('editor.editing')}
              </span>
            )}
            sourceStatus={(
              <>
                <span aria-hidden="true" className="text-muted-foreground/50">·</span>
                <span data-slot="sftp-preview-editing-status" className="shrink-0 font-medium text-primary">
                  {t('editor.editing')}
                </span>
              </>
            )}
            trailingActions={toolbarEditControls}
            renderSource={(sourceCtx) => (
              <Suspense
                fallback={(
                  <div className="flex min-h-0 flex-1 items-center justify-center p-6">
                    <Spinner className="size-5 text-muted-foreground" />
                  </div>
                )}
              >
                <CodeEditor
                  documentKey={`sftp-preview:${content.path}`}
                  value={sourceCtx.content}
                  revision={activeEdit.revision}
                  fileName={content.name}
                  readOnly={false}
                  largeFileMode={activeEdit.largeFileMode}
                  wrap={sourceCtx.wrap}
                  showLineNumbers={sourceCtx.showLineNumbers}
                  active={sourceCtx.active}
                  findOpen={sourceCtx.findOpen}
                  onFindOpenChange={sourceCtx.onFindOpenChange}
                  onChange={(nextValue) => onEditDraftChange?.(nextValue)}
                  onSave={() => onSaveEdit?.(false)}
                />
              </Suspense>
            )}
          />
        </div>
      );
    }
    return (
      <MarkdownPreview
        content={content.content}
        fileName={content.name}
        active={active}
        preferences={textPreferences}
        viewMode={markdownViewMode}
        onViewModeChange={setMarkdownViewMode}
        findOpen={findOpen}
        onFindOpenChange={setFindOpen}
        trailingActions={toolbarEditControls}
      />
    );
  }
  if (descriptor.kind === 'data') {
    return (
      <StructuredDataPreview
        content={content.content}
        extension={descriptor.extension}
        fileName={content.name}
        active={active}
        preferences={textPreferences}
      />
    );
  }
  if (descriptor.kind === 'image') {
    return mediaFailed ? (
      <MediaUnavailable actions={noticeActions} />
    ) : (
      <ImagePreview
        dataUrl={dataUrl}
        name={content.name}
        extension={descriptor.extension}
        active={active}
        noticeActions={noticeActions}
      />
    );
  }
  if (descriptor.kind === 'audio' || descriptor.kind === 'video') {
    return mediaFailed ? (
      <MediaUnavailable actions={noticeActions} />
    ) : (
      <MediaPreview dataUrl={dataUrl} kind={descriptor.kind} name={content.name} noticeActions={noticeActions} />
    );
  }
  const binaryPayload = content.contentBytes ?? content.content;
  if (descriptor.kind === 'pdf') {
    return <SftpPdfPreview content={content.content} contentBytes={content.contentBytes} name={content.name} active={active} noticeActions={noticeActions} />;
  }
  if (descriptor.kind === 'font') return <FontPreview dataUrl={dataUrl} noticeActions={noticeActions} />;
  if (descriptor.kind === 'document' || descriptor.kind === 'spreadsheet' || descriptor.kind === 'presentation') {
    return <OfficeDocumentPreview content={binaryPayload} extension={descriptor.extension} noticeActions={noticeActions} />;
  }
  if (descriptor.kind === 'archive') {
    return (
      <ArchivePreview
        content={binaryPayload}
        extension={descriptor.extension}
        fallback={<BinaryPreview content={binaryPayload} isArchive totalSize={content.size} />}
      />
    );
  }
  return <BinaryPreview content={binaryPayload} isArchive={false} totalSize={content.size} />;
};

export const SftpPreviewDialog: React.FC<SftpPreviewDialogProps> = ({
  target,
  content,
  error,
  open,
  onClose,
  onRetry,
  fileActions,
  editActions,
  navigation,
}) => {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [wrap, setWrap] = useState(false);
  const [showLineNumbers, setShowLineNumbers] = useState(true);
  const [maximized, setMaximized] = useState(false);
  const [showSwitchSpinner, setShowSwitchSpinner] = useState(false);
  const [editSession, setEditSession] = useState<SftpEditSession | null>(null);
  const [loadingEdit, setLoadingEdit] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);
  const editSessionRef = useRef<SftpEditSession | null>(editSession);
  editSessionRef.current = editSession;
  const openRef = useRef(open);
  openRef.current = open;
  const editLoadRequestIdRef = useRef(0);

  useEffect(() => {
    if (!open) {
      editLoadRequestIdRef.current += 1;
      setWrap(false);
      setShowLineNumbers(true);
      setMaximized(false);
      setEditSession(null);
      setLoadingEdit(false);
      setPendingAction(null);
    }
  }, [open]);

  const livePath = target?.path ?? content?.path;
  const livePathRef = useRef(livePath);
  livePathRef.current = livePath;
  useEffect(() => {
    editLoadRequestIdRef.current += 1;
    setEditSession((current) => (current && current.path === livePath ? current : null));
    setLoadingEdit(false);
  }, [livePath]);

  const guardDirtyAction = useCallback((action: () => void) => {
    if (editSessionRef.current?.saving) {
      return;
    }
    if (editSessionRef.current?.dirty) {
      setPendingAction(() => action);
      return;
    }
    action();
  }, []);

  const handleEnterEditMode = useCallback(async (targetPath: string) => {
    if (!editActions || loadingEdit) return;
    const requestId = ++editLoadRequestIdRef.current;
    const isCurrentEditLoad = (): boolean =>
      openRef.current
      && editLoadRequestIdRef.current === requestId
      && livePathRef.current === targetPath;
    setLoadingEdit(true);
    try {
      const loaded: ReadEditableFileResponse = await editActions.readForEdit(targetPath);
      if (!isCurrentEditLoad()) return;
      if (!loaded.editable) {
        toast.info(t(sftpReadOnlyReasonKey(loaded.readOnlyReason)));
        return;
      }
      setEditSession((previous) => ({
        path: loaded.path,
        draftContent: loaded.content,
        baseContent: loaded.content,
        baseSha256: loaded.sha256,
        baseModifiedMs: loaded.modifiedMs,
        size: loaded.size,
        lineEnding: loaded.lineEnding,
        hasBom: loaded.hasBom,
        largeFileMode: loaded.largeFileMode,
        dirty: false,
        saving: false,
        savedOnce: false,
        conflict: null,
        revision: (previous?.revision ?? 0) + 1,
      }));
    } catch (reason: unknown) {
      if (!isCurrentEditLoad()) return;
      const message = reason instanceof Error ? reason.message : String(reason);
      toast.error(message);
    } finally {
      if (editLoadRequestIdRef.current === requestId) {
        setLoadingEdit(false);
      }
    }
  }, [editActions, loadingEdit, t]);

  const handleSaveEdit = useCallback(async (force = false): Promise<boolean> => {
    const current = editSessionRef.current;
    if (!editActions || !current || current.saving) return false;
    if (!force && current.conflict) return false;
    if (!current.dirty && !force) return true;

    const isSameSession = (prev: SftpEditSession | null): prev is SftpEditSession =>
      prev !== null && prev.path === current.path && prev.revision === current.revision;
    const contentToSave = current.draftContent;
    setEditSession((prev) => (isSameSession(prev) ? { ...prev, saving: true } : prev));
    try {
      const response = await editActions.saveFile({
        path: current.path,
        content: contentToSave,
        expectedSha256: force ? null : current.baseSha256,
        expectedSize: force ? null : current.size,
        force,
        lineEnding: current.lineEnding,
        hasBom: current.hasBom,
      });
      if (response.status === 'conflict') {
        setEditSession((prev) => (isSameSession(prev) ? {
          ...prev,
          saving: false,
          conflict: {
            currentSha256: response.sha256,
            currentModifiedMs: response.modifiedMs,
          },
        } : prev));
        return false;
      }
      setEditSession((prev) => (isSameSession(prev) ? {
        ...prev,
        baseContent: contentToSave,
        baseSha256: response.sha256,
        baseModifiedMs: response.modifiedMs,
        size: response.size,
        dirty: prev.draftContent !== contentToSave,
        saving: false,
        savedOnce: true,
        conflict: null,
      } : prev));
      editActions.onSaved?.(current.path, contentToSave, response);
      toast.success(t('editor.saved'));
      return true;
    } catch (reason: unknown) {
      setEditSession((prev) => (isSameSession(prev) ? { ...prev, saving: false } : prev));
      const message = reason instanceof Error ? reason.message : String(reason);
      toast.error(t('editor.saveFailed', { error: message }));
      return false;
    }
  }, [editActions, t]);

  const handleEditDraftChange = useCallback((nextValue: string) => {
    setEditSession((prev) => (prev ? {
      ...prev,
      draftContent: nextValue,
      dirty: nextValue !== prev.baseContent,
    } : prev));
  }, []);

  const handleExitEditMode = useCallback(() => {
    guardDirtyAction(() => setEditSession(null));
  }, [guardDirtyAction]);

  useEffect(() => {
    if (!open || !navigation) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableOrInteractiveTarget(event.target)) return;
      if (document.querySelector('[role="alertdialog"]')) return;
      if (event.key === 'ArrowLeft' && navigation.hasPrevious) {
        event.preventDefault();
        guardDirtyAction(navigation.onPrevious);
      } else if (event.key === 'ArrowRight' && navigation.hasNext) {
        event.preventDefault();
        guardDirtyAction(navigation.onNext);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [guardDirtyAction, navigation, open]);

  // Support Mod+S from anywhere inside the preview dialog while editing (including Markdown preview tab).
  useEffect(() => {
    if (!open || !editSession) return undefined;
    const handleSaveShortcut = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      void handleSaveEdit(false);
    };
    document.addEventListener('keydown', handleSaveShortcut);
    return () => document.removeEventListener('keydown', handleSaveShortcut);
  }, [editSession, handleSaveEdit, open]);

  const liveTarget = useMemo(
    () => target ?? (content ? { path: content.path, name: content.name, size: content.size } : undefined),
    [content, target],
  );
  const [retainedTarget, setRetainedTarget] = useState<SftpPreviewTarget | undefined>(liveTarget);
  if (liveTarget !== undefined && liveTarget !== retainedTarget) {
    setRetainedTarget(liveTarget);
  }
  const displayTarget = retainedTarget;
  const lookupDefaultIcon = fileActions?.getDefaultApplicationIcon;
  const previewPath = liveTarget?.path;
  const previewName = liveTarget?.name;
  const [defaultApplicationIcon, setDefaultApplicationIcon] = useState<{
    path: string;
    name: string;
    lookup: SftpPreviewFileActions['getDefaultApplicationIcon'];
    icon: string;
  }>();
  useEffect(() => {
    setDefaultApplicationIcon(undefined);
    if (!open || !previewPath || !previewName || !lookupDefaultIcon) return;
    let current = true;
    void lookupDefaultIcon({ path: previewPath, name: previewName }).then((icon) => {
      if (current && icon) setDefaultApplicationIcon({ path: previewPath, name: previewName, lookup: lookupDefaultIcon, icon });
    }, () => undefined);
    return () => { current = false; };
  }, [lookupDefaultIcon, open, previewName, previewPath]);

  const wasOpenRef = useRef(false);
  const sessionLoadedRef = useRef(false);
  if (!open) {
    wasOpenRef.current = false;
    sessionLoadedRef.current = false;
  } else if (!wasOpenRef.current) {
    wasOpenRef.current = true;
    sessionLoadedRef.current = content !== undefined;
  } else if (content !== undefined) {
    sessionLoadedRef.current = true;
  }

  const [retainedContent, setRetainedContent] = useState<ReadRemoteFileResponse | undefined>(content);
  if (content !== undefined && content !== retainedContent) {
    setRetainedContent(content);
  }
  const displayContent = retainedContent;

  const clearRetainedPreview = useCallback(() => {
    setRetainedContent(undefined);
    setRetainedTarget(undefined);
  }, []);

  useEffect(() => {
    if (open || liveTarget !== undefined || content !== undefined) return undefined;
    if (retainedTarget === undefined && retainedContent === undefined) return undefined;
    const timer = window.setTimeout(clearRetainedPreview, 300);
    return () => window.clearTimeout(timer);
  }, [clearRetainedPreview, content, liveTarget, open, retainedContent, retainedTarget]);
  const loading = target !== undefined && content === undefined && error === undefined;
  const hasPreviousContent = open
    && sessionLoadedRef.current
    && displayContent !== undefined
    && displayContent.path !== target?.path;

  useEffect(() => {
    if (!loading || !hasPreviousContent) {
      setShowSwitchSpinner(false);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setShowSwitchSpinner(true);
    }, SWITCH_SPINNER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [hasPreviousContent, loading, target?.path]);

  const shouldRenderSpinner = loading && (!hasPreviousContent || showSwitchSpinner);
  const resolvedContent = shouldRenderSpinner || error !== undefined ? undefined : displayContent;
  const descriptor = useMemo(
    () => (resolvedContent ? getSftpPreviewDescriptor(resolvedContent.name, resolvedContent.contentEncoding) : undefined),
    [resolvedContent],
  );
  const textPreferences = useMemo<TextPreviewPreferences>(
    () => ({
      wrap,
      onWrapChange: setWrap,
      showLineNumbers,
      onShowLineNumbersChange: setShowLineNumbers,
    }),
    [showLineNumbers, wrap],
  );

  const guardedFileActions = useMemo<SftpPreviewFileActions | undefined>(() => {
    if (!fileActions) return undefined;
    if (!fileActions.isRemote || !fileActions.reveal) return fileActions;
    const originalReveal = fileActions.reveal;
    return {
      ...fileActions,
      reveal: async (revealTarget) => {
        guardDirtyAction(() => {
          void originalReveal(revealTarget);
        });
      },
    };
  }, [fileActions, guardDirtyAction]);

  if (!displayTarget || (!loading && error === undefined && (!resolvedContent || !descriptor))) return null;
  const matchingContent = resolvedContent?.path === displayTarget.path ? resolvedContent : undefined;
  const headerDescriptor = matchingContent ? descriptor : undefined;
  const FileTypeIcon = headerDescriptor?.icon ?? FileIcon;
  const extension = headerDescriptor?.extension ?? getFileExtension(displayTarget.name);
  const extensionLabel = extension
    ? extension.toUpperCase()
    : headerDescriptor ? t(`sftp.preview.kind.${headerDescriptor.kind}`) : undefined;
  const displaySize = matchingContent?.size ?? displayTarget.size;
  const activeEditSession = editSession && matchingContent && editSession.path === matchingContent.path
    ? editSession
    : null;
  const headerSize = activeEditSession?.size ?? displaySize;
  const formattedSize = headerSize !== undefined ? formatSize(Number(headerSize)) : undefined;
  const isPartial = Boolean(matchingContent?.truncated && matchingContent.contentEncoding !== 'none');
  const icon = defaultApplicationIcon?.path === displayTarget.path && defaultApplicationIcon.name === displayTarget.name
    && defaultApplicationIcon.lookup === lookupDefaultIcon ? defaultApplicationIcon.icon : undefined;
  const fileActionControls = guardedFileActions && (
    <SftpPreviewOpenControls key={displayTarget.path} target={displayTarget} actions={guardedFileActions} defaultIcon={icon} />
  );

  const noticeActions = fileActions ? (
    <>
      <Button type="button" variant="default" size="sm" onClick={() => void fileActions.open(displayTarget)}>
        {t('sftp.preview.openExternally')}
      </Button>
      <Button type="button" variant="soft" size="sm" onClick={() => void fileActions.saveAs(displayTarget)}>
        {t('sftp.preview.saveAs')}
      </Button>
    </>
  ) : undefined;

  const loadingTitle = fileActions?.isRemote === false
    ? t('sftp.preview.loadingLocal')
    : t('sftp.preview.loading');

  const canEnterEdit = Boolean(
    editActions
    && !activeEditSession
    && matchingContent
    && headerDescriptor
    && (headerDescriptor.kind === 'text' || headerDescriptor.kind === 'markdown')
    && matchingContent.contentEncoding === 'utf8'
    && (displaySize === undefined || Number(displaySize) <= editActions.maxEditBytes),
  );

  return (
    <>
    <Dialog
      open={open}
      disablePointerDismissal={Boolean(activeEditSession?.dirty || activeEditSession?.saving)}
      onOpenChange={(next) => {
        if (!next) guardDirtyAction(onClose);
      }}
      onOpenChangeComplete={(next) => {
        if (!next && liveTarget === undefined && content === undefined) {
          clearRetainedPreview();
        }
      }}
    >
      <SftpDialogContent
        ref={dialogRef}
        initialFocus={dialogRef}
        showCloseButton={false}
        data-maximized={maximized ? 'true' : 'false'}
        className={cn(
          'rounded-lg transition-[max-width,height,width] duration-150',
          maximized
            ? 'h-[calc(100vh-1.5rem)] max-h-[calc(100vh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-none'
            : 'h-[90vh] max-h-[calc(100vh-2rem)] max-w-6xl',
        )}
      >
        <DialogHeader className="shrink-0 gap-1.5 px-3 pt-3 pb-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <DialogTitle className="flex min-w-0 flex-1 items-center gap-1 text-sm leading-5 font-semibold">
              <FileTypeIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <Tooltip>
                <TooltipTrigger render={<span className="truncate" />}>{displayTarget.name}</TooltipTrigger>
                <TooltipContent className="max-w-sm break-all">{displayTarget.name}</TooltipContent>
              </Tooltip>
              {activeEditSession?.dirty && (
                <span
                  data-slot="sftp-preview-dirty"
                  aria-label={t('editor.unsavedIndicator')}
                  className="ml-1 size-1.5 shrink-0 rounded-full bg-primary"
                />
              )}
            </DialogTitle>
            {navigation && (
              <div data-slot="sftp-preview-navigation" className="flex shrink-0 items-center gap-0.5">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        disabled={!navigation.hasPrevious}
                        onClick={() => guardDirtyAction(navigation.onPrevious)}
                        aria-label={t('sftp.preview.previousFile')}
                      />
                    }
                  >
                    <ChevronLeftIcon aria-hidden="true" />
                  </TooltipTrigger>
                  <TooltipContent>{`${t('sftp.preview.previousFile')} (←)`}</TooltipContent>
                </Tooltip>
                <span className="px-1 text-xs text-muted-foreground tabular-nums">
                  {navigation.index + 1}/{navigation.total}
                </span>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        disabled={!navigation.hasNext}
                        onClick={() => guardDirtyAction(navigation.onNext)}
                        aria-label={t('sftp.preview.nextFile')}
                      />
                    }
                  >
                    <ChevronRightIcon aria-hidden="true" />
                  </TooltipTrigger>
                  <TooltipContent>{`${t('sftp.preview.nextFile')} (→)`}</TooltipContent>
                </Tooltip>
              </div>
            )}
            {fileActionControls}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="shrink-0"
                    aria-pressed={maximized}
                    onClick={() => setMaximized((value) => !value)}
                    aria-label={t(maximized ? 'sftp.preview.restoreSize' : 'sftp.preview.maximize')}
                  />
                }
              >
                {maximized ? <Minimize2Icon aria-hidden="true" /> : <Maximize2Icon aria-hidden="true" />}
              </TooltipTrigger>
              <TooltipContent>{t(maximized ? 'sftp.preview.restoreSize' : 'sftp.preview.maximize')}</TooltipContent>
            </Tooltip>
            <DialogClose render={<Button variant="ghost" size="icon-sm" className="shrink-0" />}>
              <XIcon />
              <span className="sr-only">{t('common.close')}</span>
            </DialogClose>
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1">
              <DialogDescription className="min-w-0 truncate text-xs leading-5">
                <Tooltip>
                  <TooltipTrigger render={<span className="block truncate" />}>
                    {displayTarget.path}
                  </TooltipTrigger>
                  <TooltipContent className="max-w-md break-all">{displayTarget.path}</TooltipContent>
                </Tooltip>
              </DialogDescription>
              <CopyButton
                text={displayTarget.path}
                label={t('sftp.contextMenu.copyPath')}
                iconOnly
                size="icon-xs"
                className="shrink-0"
              />
            </div>
            {(extensionLabel || formattedSize !== undefined || isPartial) && (
              <div data-slot="sftp-preview-metadata" className="flex min-w-0 max-w-[65%] shrink-0 items-center gap-2">
                {extensionLabel && (
                  <Badge variant="secondary" className="min-w-0 shrink">
                    <span className="min-w-0 truncate">{extensionLabel}</span>
                  </Badge>
                )}
                {formattedSize !== undefined && (
                  <span data-slot="sftp-preview-file-size" className="shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                    {formattedSize}
                  </span>
                )}
                {isPartial && !activeEditSession && (
                  <Tooltip>
                    <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
                      <Badge variant="secondary" data-preview-partial="true" className={BADGE_TONES.amber}>
                        {t('sftp.preview.partial')}
                      </Badge>
                    </TooltipTrigger>
                    <TooltipContent>{t('sftp.preview.partialTooltip')}</TooltipContent>
                  </Tooltip>
                )}
              </div>
            )}
          </div>
        </DialogHeader>
        <SftpDialogBody
          data-slot="sftp-preview-surface"
          className="@container/preview flex-1 gap-0 overflow-hidden border-t border-app-border/65 bg-app-bg p-0"
        >
          {error !== undefined ? (
            <SftpPreviewNotice
              variant="error"
              title={t('sftp.preview.loadFailedTitle')}
              description={error}
              actions={onRetry ? (
                <Button type="button" variant="default" size="sm" onClick={onRetry}>
                  {t('common.retry')}
                </Button>
              ) : undefined}
            />
          ) : shouldRenderSpinner ? (
            <SftpPreviewScrollArea>
              <div className="flex min-h-full items-center justify-center" role="status">
                <EmptyState
                  title={loadingTitle}
                  description={t('sftp.preview.loadingDescription')}
                  icon={<Spinner className="text-primary" size={24} aria-hidden="true" />}
                />
              </div>
            </SftpPreviewScrollArea>
          ) : resolvedContent && descriptor && (
            <div
              className={cn(
                'flex min-h-0 flex-1 flex-col overflow-hidden transition-opacity duration-100',
                loading && 'pointer-events-none opacity-60',
              )}
            >
              <PreviewRenderer
                key={resolvedContent.path}
                content={resolvedContent}
                descriptor={descriptor}
                active={open && !loading}
                textPreferences={textPreferences}
                noticeActions={noticeActions}
                canEnterEdit={canEnterEdit}
                isPartial={isPartial}
                loadingEdit={loadingEdit}
                editSession={activeEditSession}
                onEnterEdit={() => void handleEnterEditMode(resolvedContent.path)}
                onExitEdit={handleExitEditMode}
                onEditDraftChange={handleEditDraftChange}
                onSaveEdit={(force) => void handleSaveEdit(force)}
                onReloadEditFromDisk={() => void handleEnterEditMode(resolvedContent.path)}
              />
            </div>
          )}
        </SftpDialogBody>
      </SftpDialogContent>
    </Dialog>
    <UnsavedChangesDialog
      open={pendingAction !== null}
      fileNames={displayTarget ? [displayTarget.name] : []}
      saving={Boolean(activeEditSession?.saving)}
      onSaveAndClose={async () => {
        const saved = await handleSaveEdit(false);
        if (saved && pendingAction) {
          const action = pendingAction;
          setPendingAction(null);
          action();
        } else if (!saved) {
          setPendingAction(null);
        }
      }}
      onDiscard={() => {
        const action = pendingAction;
        setPendingAction(null);
        setEditSession(null);
        action?.();
      }}
      onCancel={() => setPendingAction(null)}
    />
    </>
  );
};
