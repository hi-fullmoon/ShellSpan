import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getDocument, PDFWorker, type PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { MoveHorizontalIcon, RotateCcwIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/empty-state';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { hasPdfMagicHeader } from '@/lib/sftp/sftp-preview';
import { decodePreviewBase64 } from '@/lib/sftp/sftp-rich-preview';
import { cn } from '@/lib/utils';
import {
  SftpPreviewNotice,
  SftpPreviewScrollArea,
  SftpPreviewToolbar,
  sftpPreviewToolbarToggleActiveClassName,
} from './sftp-preview-layout';

const PDF_PAGE_BATCH_SIZE = 50;
const EAGER_RENDERED_PDF_PAGES = 3;
const BASE_PDF_SCALE = 1.25;

function isInteractiveKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
    return true;
  }
  return Boolean(target.closest('[role="tab"], [role="menuitem"], [role="listbox"]'));
}

interface PdfPageCanvasProps {
  document: PDFDocumentProxy;
  pageNumber: number;
  zoom: number;
  registerPageElement: (pageNumber: number, element: HTMLDivElement | null) => void;
}

const PdfPageCanvas: React.FC<PdfPageCanvasProps> = ({ document, pageNumber, zoom, registerPageElement }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const renderChainRef = useRef<Promise<void>>(Promise.resolve());
  const [shouldRender, setShouldRender] = useState(
    () => pageNumber <= EAGER_RENDERED_PDF_PAGES || typeof IntersectionObserver === 'undefined',
  );
  const [baseSize, setBaseSize] = useState<{ width: number; height: number } | null>(null);

  const attachCanvas = useCallback((node: HTMLCanvasElement | null) => {
    canvasRef.current = node;
    if (!node) return undefined;
    return () => {
      canvasRef.current = null;
      void renderChainRef.current.finally(() => {
        node.width = 0;
        node.height = 0;
      });
    };
  }, []);

  useEffect(() => {
    registerPageElement(pageNumber, containerRef.current);
    return () => registerPageElement(pageNumber, null);
  }, [pageNumber, registerPageElement]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof IntersectionObserver === 'undefined') {
      setShouldRender(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        if (latest) {
          setShouldRender(latest.isIntersecting);
        }
      },
      { rootMargin: '800px 0px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!shouldRender) return undefined;
    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | undefined;

    const run = renderChainRef.current.then(async () => {
      if (cancelled) return;
      const page = await document.getPage(pageNumber);
      if (cancelled) {
        page.cleanup();
        return;
      }
      const canvas = canvasRef.current;
      if (!canvas) {
        page.cleanup();
        return;
      }
      const context = canvas.getContext('2d');
      if (!context) {
        page.cleanup();
        return;
      }
      const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
      const baseViewport = page.getViewport({ scale: BASE_PDF_SCALE });
      const cssViewport = page.getViewport({ scale: BASE_PDF_SCALE * zoom });
      const renderViewport = page.getViewport({ scale: BASE_PDF_SCALE * zoom * dpr });
      const baseWidth = Math.max(1, baseViewport.width);
      const baseHeight = Math.max(1, baseViewport.height);
      const cssWidth = Math.max(1, Math.floor(cssViewport.width));
      const cssHeight = Math.max(1, Math.floor(cssViewport.height));
      canvas.width = Math.max(1, Math.floor(renderViewport.width));
      canvas.height = Math.max(1, Math.floor(renderViewport.height));
      canvas.style.width = `${cssWidth}px`;
      canvas.style.height = `${cssHeight}px`;
      setBaseSize((current) =>
        current && current.width === baseWidth && current.height === baseHeight
          ? current
          : { width: baseWidth, height: baseHeight },
      );

      renderTask = page.render({
        canvas,
        canvasContext: context,
        viewport: renderViewport,
      });
      try {
        await renderTask.promise;
      } catch {
        // Ignore cancellation errors from pdf.js when zoom or page changes.
      } finally {
        page.cleanup();
      }
    }).catch(() => undefined);

    renderChainRef.current = run;

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [document, pageNumber, shouldRender, zoom]);

  const placeholderWidth = baseSize ? Math.max(1, Math.floor(baseSize.width * zoom)) : Math.round(520 * zoom);
  const placeholderHeight = baseSize ? Math.max(1, Math.floor(baseSize.height * zoom)) : Math.round(720 * zoom);

  return (
    <div
      ref={containerRef}
      data-pdf-page-container={pageNumber}
      style={{ minWidth: placeholderWidth, minHeight: placeholderHeight }}
      className="flex flex-col items-center justify-center gap-1"
    >
      {shouldRender ? (
        <canvas
          ref={attachCanvas}
          data-slot="sftp-pdf-page"
          data-page-number={pageNumber}
          className="block rounded-md bg-white shadow-sm ring-1 ring-app-border/60"
        />
      ) : (
        <div
          data-slot="sftp-pdf-page-placeholder"
          data-page-number={pageNumber}
          style={{ width: placeholderWidth, height: placeholderHeight }}
          className="rounded-md bg-muted/40 ring-1 ring-app-border/40"
        />
      )}
    </div>
  );
};

export const SftpPdfPreview: React.FC<{
  content: string;
  contentBytes?: Uint8Array;
  name: string;
  active?: boolean;
  noticeActions?: React.ReactNode;
}> = ({ content, contentBytes, name, active = true, noticeActions }) => {
  const { t } = useI18n();
  const [zoom, setZoom] = useState(1);
  const [fitWidth, setFitWidth] = useState(false);
  const [basePageWidth, setBasePageWidth] = useState<number>();
  const [pageLimit, setPageLimit] = useState(PDF_PAGE_BATCH_SIZE);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [pendingJumpPage, setPendingJumpPage] = useState<number | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const pageInputRef = useRef<HTMLInputElement>(null);
  const currentPageRef = useRef(1);
  const pageElementsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const documentRevisionRef = useRef(0);
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; revision: number; document: PDFDocumentProxy; pageCount: number }
    | { status: 'error' }
  >({ status: 'loading' });

  const registerPageElement = useCallback((pageNumber: number, element: HTMLDivElement | null) => {
    if (element) {
      pageElementsRef.current.set(pageNumber, element);
    } else {
      pageElementsRef.current.delete(pageNumber);
    }
  }, []);

  const decoded = useMemo(() => {
    try {
      const bytes = contentBytes ?? decodePreviewBase64(content);
      if (!hasPdfMagicHeader(bytes)) return { ok: false as const };
      return { ok: true as const, bytes };
    } catch {
      return { ok: false as const };
    }
  }, [content, contentBytes]);

  useEffect(() => {
    setZoom(1);
    setFitWidth(false);
    setBasePageWidth(undefined);
    setPageLimit(PDF_PAGE_BATCH_SIZE);
    setCurrentPage(1);
    currentPageRef.current = 1;
    setPageInput('1');
    setPendingJumpPage(null);
    pageElementsRef.current.clear();
    if (!decoded.ok) {
      setState({ status: 'error' });
      return undefined;
    }
    if (typeof Worker === 'undefined') {
      // Non-worker environments (e.g. jsdom unit tests) validate the PDF
      // signature without spinning up a real PDF worker or unsafe iframe.
      setState({ status: 'loading' });
      return undefined;
    }

    let mounted = true;
    setState({ status: 'loading' });

    let port: Worker | undefined;
    let worker: PDFWorker | undefined;
    let loadingTask: ReturnType<typeof getDocument> | undefined;
    let workerDisposed = false;
    const disposeWorker = () => {
      if (workerDisposed) return;
      workerDisposed = true;
      if (port) port.onerror = null;
      void loadingTask?.destroy().catch(() => undefined);
      worker?.destroy();
      port?.terminate();
      loadingTask = undefined;
      worker = undefined;
      port = undefined;
    };
    try {
      port = new Worker(workerUrl, { type: 'module' });
      worker = PDFWorker.create({ port });
      const resources = new URL(`${import.meta.env.BASE_URL}pdfjs/`, window.location.href);
      // Copy bytes because pdfjs transfers the underlying buffer to its worker.
      const data = decoded.bytes.slice();
      loadingTask = getDocument({
        data,
        worker,
        useSystemFonts: true,
        useWasm: false,
        stopAtErrors: true,
        cMapUrl: new URL('cmaps/', resources).href,
        standardFontDataUrl: new URL('standard_fonts/', resources).href,
      });

      port.onerror = () => {
        disposeWorker();
        if (mounted) setState({ status: 'error' });
      };

      void loadingTask.promise
        .then(async (pdfDocument) => {
          if (!mounted) return;
          let firstPageWidth: number | undefined;
          try {
            const firstPage = await pdfDocument.getPage(1);
            firstPageWidth = firstPage.getViewport({ scale: BASE_PDF_SCALE }).width;
            firstPage.cleanup();
          } catch {
            // Optional measurement for fit-width mode.
          }
          if (!mounted) return;
          documentRevisionRef.current += 1;
          setBasePageWidth(firstPageWidth);
          setState({
            status: 'ready',
            revision: documentRevisionRef.current,
            document: pdfDocument,
            pageCount: pdfDocument.numPages,
          });
        })
        .catch(() => {
          disposeWorker();
          if (mounted) setState({ status: 'error' });
        });
    } catch {
      disposeWorker();
      setState({ status: 'error' });
      return undefined;
    }

    return () => {
      mounted = false;
      disposeWorker();
    };
  }, [decoded]);

  const computeFitWidthZoom = useCallback(() => {
    const viewportWidth = viewportRef.current?.clientWidth ?? 0;
    if (!basePageWidth || basePageWidth <= 0 || viewportWidth <= 48) return 1;
    const raw = (viewportWidth - 40) / basePageWidth;
    return Math.min(2.5, Math.max(0.5, Number(raw.toFixed(2))));
  }, [basePageWidth]);

  useEffect(() => {
    if (!fitWidth || state.status !== 'ready') return undefined;
    const update = () => setZoom(computeFitWidthZoom());
    update();
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [computeFitWidthZoom, fitWidth, state.status]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || state.status !== 'ready') return undefined;
    let rafId: number | undefined;
    const updateCurrentPageFromScroll = () => {
      rafId = undefined;
      const viewportRect = viewport.getBoundingClientRect();
      const targetLine = viewportRect.top + viewportRect.height * 0.3;
      let closestPage = 1;
      let bestDistance = Number.POSITIVE_INFINITY;
      pageElementsRef.current.forEach((element, pageNumber) => {
        const rect = element.getBoundingClientRect();
        const center = (rect.top + rect.bottom) / 2;
        const distance = Math.abs(center - targetLine);
        if (distance < bestDistance) {
          bestDistance = distance;
          closestPage = pageNumber;
        }
      });
      if (closestPage !== currentPageRef.current) {
        currentPageRef.current = closestPage;
        setCurrentPage(closestPage);
        if (document.activeElement !== pageInputRef.current) {
          setPageInput(String(closestPage));
        }
      }
    };
    const handleScroll = () => {
      if (rafId !== undefined) return;
      rafId = requestAnimationFrame(updateCurrentPageFromScroll);
    };
    viewport.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      viewport.removeEventListener('scroll', handleScroll);
      if (rafId !== undefined) {
        cancelAnimationFrame(rafId);
      }
    };
  }, [state.status]);

  const renderedCount = state.status === 'ready' ? Math.min(state.pageCount, pageLimit) : 0;

  useEffect(() => {
    if (pendingJumpPage === null || state.status !== 'ready' || pendingJumpPage > renderedCount) {
      return;
    }
    const targetElement = pageElementsRef.current.get(pendingJumpPage);
    if (targetElement) {
      targetElement.scrollIntoView?.({ block: 'start' });
      setPendingJumpPage(null);
    }
  }, [pendingJumpPage, renderedCount, state.status]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || state.status !== 'ready') return undefined;
    const handleWheel = (event: WheelEvent): void => {
      if ((!event.ctrlKey && !event.metaKey) || event.deltaY === 0) return;
      event.preventDefault();
      setFitWidth(false);
      setZoom((value) => {
        const next = event.deltaY < 0 ? value + 0.25 : value - 0.25;
        return Math.min(2.5, Math.max(0.5, Number(next.toFixed(2))));
      });
    };
    viewport.addEventListener('wheel', handleWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', handleWheel);
  }, [state.status]);

  useEffect(() => {
    if (!active || state.status !== 'ready') return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isInteractiveKeyboardTarget(event.target)) return;
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        setFitWidth(false);
        setZoom((value) => Math.min(2.5, Number((value + 0.25).toFixed(2))));
      } else if (event.key === '-') {
        event.preventDefault();
        setFitWidth(false);
        setZoom((value) => Math.max(0.5, Number((value - 0.25).toFixed(2))));
      } else if (event.key === '0') {
        event.preventDefault();
        setFitWidth(false);
        setZoom(1);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [active, state.status]);

  if (!decoded.ok || state.status === 'error') {
    return (
      <SftpPreviewNotice
        title={t('sftp.preview.mediaUnavailableTitle')}
        description={t('sftp.preview.mediaUnavailableDescription')}
        actions={noticeActions}
      />
    );
  }

  const jumpToPage = (rawValue: string) => {
    if (state.status !== 'ready') return;
    const parsed = Number.parseInt(rawValue, 10);
    if (!Number.isFinite(parsed)) {
      setPageInput(String(currentPage));
      return;
    }
    const clamped = Math.min(state.pageCount, Math.max(1, parsed));
    if (clamped > pageLimit) {
      setPageLimit(Math.ceil(clamped / PDF_PAGE_BATCH_SIZE) * PDF_PAGE_BATCH_SIZE);
    }
    currentPageRef.current = clamped;
    setCurrentPage(clamped);
    setPageInput(String(clamped));
    setPendingJumpPage(clamped);
  };

  return (
    <div
      data-slot="sftp-pdf-preview"
      aria-label={name}
      className="flex min-h-0 w-full flex-1 flex-col"
    >
      <SftpPreviewToolbar size="sm">
        <div className="flex min-w-0 items-center gap-2 tabular-nums">
          {state.status === 'ready' ? (
            <>
              {state.pageCount > 1 ? (
                <form
                  className="flex items-center gap-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    jumpToPage(pageInput);
                  }}
                >
                  <input
                    ref={pageInputRef}
                    type="text"
                    inputMode="numeric"
                    value={pageInput}
                    onChange={(event) => setPageInput(event.target.value.replace(/[^\d]/g, ''))}
                    onBlur={() => jumpToPage(pageInput)}
                    aria-label={t('sftp.preview.pdf.jumpToPage')}
                    className="h-6 w-11 rounded border border-app-border bg-app-surface px-1.5 text-center text-xs text-foreground tabular-nums outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
                  />
                  <span className="text-muted-foreground">/ {state.pageCount}</span>
                </form>
              ) : (
                <span>{t('sftp.preview.pdf.pageSummarySingle')}</span>
              )}
              <span aria-hidden="true" className="text-muted-foreground/50">·</span>
              <span>{Math.round(zoom * 100)}%</span>
            </>
          ) : (
            <span className="truncate">{t('sftp.preview.pdf.loading')}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger render={
              <Button
                variant="ghost"
                size="icon-xs"
                className={cn('[&_svg]:size-3.5', fitWidth && sftpPreviewToolbarToggleActiveClassName)}
                aria-pressed={fitWidth}
                onClick={() => setFitWidth((value) => !value)}
                disabled={state.status !== 'ready' || !basePageWidth}
              />
            }>
              <MoveHorizontalIcon />
              <span className="sr-only">{t('sftp.preview.pdf.fitWidth')}</span>
            </TooltipTrigger>
            <TooltipContent>{t('sftp.preview.pdf.fitWidth')}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={
              <Button
                variant="ghost"
                size="icon-xs"
                className="[&_svg]:size-3.5"
                onClick={() => {
                  setFitWidth(false);
                  setZoom((value) => Math.max(0.5, Number((value - 0.25).toFixed(2))));
                }}
                disabled={state.status !== 'ready' || zoom <= 0.5}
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
                onClick={() => {
                  setFitWidth(false);
                  setZoom((value) => Math.min(2.5, Number((value + 0.25).toFixed(2))));
                }}
                disabled={state.status !== 'ready' || zoom >= 2.5}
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
                  setFitWidth(false);
                  setZoom(1);
                }}
                disabled={state.status !== 'ready' || (!fitWidth && zoom === 1)}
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
        {state.status === 'loading' ? (
          <div className="flex min-h-full items-center justify-center p-6 text-xs text-muted-foreground" role="status">
            <span className="flex items-center gap-1">
              <Spinner />
              {t('sftp.preview.pdf.loading')}
            </span>
          </div>
        ) : (
          <div className="flex min-h-full w-max min-w-full flex-col items-center gap-3 px-4 pt-2 pb-4">
            {Array.from({ length: renderedCount }, (_, index) => (
              <PdfPageCanvas
                key={`${state.revision}-${index + 1}`}
                document={state.document}
                pageNumber={index + 1}
                zoom={zoom}
                registerPageElement={registerPageElement}
              />
            ))}
            {state.pageCount > renderedCount && (
              <div className="flex flex-col items-center gap-2 py-2">
                <p className="text-xs text-muted-foreground">
                  {t('sftp.preview.pdf.truncatedPages', { rendered: renderedCount, total: state.pageCount })}
                </p>
                <Button
                  type="button"
                  variant="soft"
                  size="sm"
                  onClick={() => setPageLimit((current) => Math.min(state.pageCount, current + PDF_PAGE_BATCH_SIZE))}
                >
                  {t('sftp.preview.pdf.loadMorePages')}
                </Button>
              </div>
            )}
          </div>
        )}
      </SftpPreviewScrollArea>
    </div>
  );
};
