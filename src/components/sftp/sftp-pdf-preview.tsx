import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getDocument, PDFWorker, type PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { RotateCcwIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/empty-state';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { hasPdfMagicHeader } from '@/lib/sftp/sftp-preview';
import { decodePreviewBase64 } from '@/lib/sftp/sftp-rich-preview';
import { SftpPreviewNotice, SftpPreviewScrollArea, SftpPreviewToolbar } from './sftp-preview-layout';

const MAX_RENDERED_PDF_PAGES = 50;
const EAGER_RENDERED_PDF_PAGES = 3;
const BASE_PDF_SCALE = 1.25;

interface PdfPageCanvasProps {
  document: PDFDocumentProxy;
  pageNumber: number;
  zoom: number;
}

const PdfPageCanvas: React.FC<PdfPageCanvasProps> = ({ document, pageNumber, zoom }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const renderChainRef = useRef<Promise<void>>(Promise.resolve());
  const [shouldRender, setShouldRender] = useState(
    () => pageNumber <= EAGER_RENDERED_PDF_PAGES || typeof IntersectionObserver === 'undefined',
  );
  const [renderedSize, setRenderedSize] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    if (shouldRender) return undefined;
    const element = containerRef.current;
    if (!element || typeof IntersectionObserver === 'undefined') {
      setShouldRender(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setShouldRender(true);
          observer.disconnect();
        }
      },
      { rootMargin: '400px 0px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [shouldRender]);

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
      const cssViewport = page.getViewport({ scale: BASE_PDF_SCALE * zoom });
      const renderViewport = page.getViewport({ scale: BASE_PDF_SCALE * zoom * dpr });
      const cssWidth = Math.max(1, Math.floor(cssViewport.width));
      const cssHeight = Math.max(1, Math.floor(cssViewport.height));
      canvas.width = Math.max(1, Math.floor(renderViewport.width));
      canvas.height = Math.max(1, Math.floor(renderViewport.height));
      canvas.style.width = `${cssWidth}px`;
      canvas.style.height = `${cssHeight}px`;
      setRenderedSize((current) =>
        current && current.width === cssWidth && current.height === cssHeight
          ? current
          : { width: cssWidth, height: cssHeight },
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

  const placeholderHeight = Math.round(720 * zoom);
  const placeholderWidth = Math.round(520 * zoom);

  return (
    <div
      ref={containerRef}
      style={
        renderedSize
          ? { minWidth: renderedSize.width, minHeight: renderedSize.height }
          : { minWidth: placeholderWidth, minHeight: placeholderHeight }
      }
      className="flex items-center justify-center"
    >
      {shouldRender ? (
        <canvas
          ref={canvasRef}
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

export const SftpPdfPreview: React.FC<{ content: string; name: string; active?: boolean }> = ({ content, name, active = true }) => {
  const { t } = useI18n();
  const [zoom, setZoom] = useState(1);
  const viewportRef = useRef<HTMLDivElement>(null);
  const documentRevisionRef = useRef(0);
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; revision: number; document: PDFDocumentProxy; pageCount: number }
    | { status: 'error' }
  >({ status: 'loading' });

  const decoded = useMemo(() => {
    try {
      const bytes = decodePreviewBase64(content);
      if (!hasPdfMagicHeader(bytes)) return { ok: false as const };
      return { ok: true as const, bytes };
    } catch {
      return { ok: false as const };
    }
  }, [content]);

  useEffect(() => {
    setZoom(1);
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
        if (mounted) setState({ status: 'error' });
      };

      void loadingTask.promise
        .then((pdfDocument) => {
          if (!mounted) return;
          documentRevisionRef.current += 1;
          setState({
            status: 'ready',
            revision: documentRevisionRef.current,
            document: pdfDocument,
            pageCount: pdfDocument.numPages,
          });
        })
        .catch(() => {
          if (mounted) setState({ status: 'error' });
        });
    } catch {
      worker?.destroy();
      port?.terminate();
      setState({ status: 'error' });
      return undefined;
    }

    return () => {
      mounted = false;
      void loadingTask?.destroy().catch(() => undefined);
      worker?.destroy();
      port?.terminate();
    };
  }, [decoded]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || state.status !== 'ready') return undefined;
    const handleWheel = (event: WheelEvent): void => {
      if ((!event.ctrlKey && !event.metaKey) || event.deltaY === 0) return;
      event.preventDefault();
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
      if (
        event.target instanceof HTMLElement
        && (event.target.isContentEditable
          || event.target instanceof HTMLInputElement
          || event.target instanceof HTMLTextAreaElement
          || event.target instanceof HTMLSelectElement)
      ) {
        return;
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        setZoom((value) => Math.min(2.5, Number((value + 0.25).toFixed(2))));
      } else if (event.key === '-') {
        event.preventDefault();
        setZoom((value) => Math.max(0.5, Number((value - 0.25).toFixed(2))));
      } else if (event.key === '0') {
        event.preventDefault();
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
      />
    );
  }

  const renderedCount = state.status === 'ready' ? Math.min(state.pageCount, MAX_RENDERED_PDF_PAGES) : 0;

  return (
    <div
      data-slot="sftp-pdf-preview"
      aria-label={name}
      className="flex min-h-0 w-full flex-1 flex-col"
    >
      <SftpPreviewToolbar>
        <span className="min-w-0 truncate tabular-nums">
          {state.status === 'ready'
            ? `${state.pageCount === 1
                ? t('sftp.preview.pdf.pageSummarySingle')
                : t('sftp.preview.pdf.pageSummary', { count: state.pageCount })} · ${Math.round(zoom * 100)}%`
            : t('sftp.preview.pdf.loading')}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger render={
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setZoom((value) => Math.max(0.5, Number((value - 0.25).toFixed(2))))}
                disabled={state.status !== 'ready' || zoom <= 0.5}
              />
            }>
              <ZoomOutIcon />
              <span className="sr-only">{t('sftp.preview.zoomOut')}</span>
            </TooltipTrigger>
            <TooltipContent>{t('sftp.preview.zoomOut')}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setZoom((value) => Math.min(2.5, Number((value + 0.25).toFixed(2))))}
                disabled={state.status !== 'ready' || zoom >= 2.5}
              />
            }>
              <ZoomInIcon />
              <span className="sr-only">{t('sftp.preview.zoomIn')}</span>
            </TooltipTrigger>
            <TooltipContent>{t('sftp.preview.zoomIn')}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setZoom(1)}
                disabled={state.status !== 'ready' || zoom === 1}
              />
            }>
              <RotateCcwIcon />
              <span className="sr-only">{t('sftp.preview.resetZoom')}</span>
            </TooltipTrigger>
            <TooltipContent>{t('sftp.preview.resetZoom')}</TooltipContent>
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
              />
            ))}
            {state.pageCount > renderedCount && (
              <p className="text-xs text-muted-foreground">
                {t('sftp.preview.pdf.truncatedPages', { rendered: renderedCount, total: state.pageCount })}
              </p>
            )}
          </div>
        )}
      </SftpPreviewScrollArea>
    </div>
  );
};
