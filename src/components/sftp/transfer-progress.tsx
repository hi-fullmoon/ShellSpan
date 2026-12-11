import React from 'react';
import {
  ArrowLeftRightIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  DownloadIcon,
  Trash2Icon,
  UploadIcon,
  XIcon,
} from 'lucide-react';
import { cn, formatBytes } from '@/lib/utils';
import { elideMiddle, measureTextWidth } from '@/lib/elide-middle';
import { useI18n } from '@/hooks/useI18n';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Progress } from '@/components/ui/progress';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useTransferStore, isTransferComplete, formatTransferProgress, type TransferOperation } from '@/stores/transferStore';

const COMPLETED_TRANSFER_DISMISS_DELAY_MS = 2000;
const SPEED_DISPLAY_INTERVAL_MS = 400;

interface SpeedSample {
  bytes: number;
  time: number;
  speed: number;
  displayedSpeed: number;
  lastDisplayedAt: number;
}

function formatRemainingDuration(seconds: number): string {
  const clamped = Math.max(1, Math.ceil(seconds));
  if (clamped < 60) return `${clamped}s`;
  const minutes = Math.floor(clamped / 60);
  const secs = clamped % 60;
  if (minutes < 60) return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

const PATH_ELLIPSIS = '…';

function normalizeTransferPath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized || '/';
}

function getTransferSourceRoots(operation: TransferOperation): string[] {
  if (operation.kind === 'upload') {
    const sourcePath = operation.route?.source.path;
    return sourcePath ? sourcePath.split('\n').filter(Boolean) : [];
  }
  if (operation.paths && operation.paths.length > 0) {
    return operation.paths;
  }
  const sourcePath = operation.route?.source.path;
  return sourcePath ? sourcePath.split('\n').filter(Boolean) : [];
}

// Nested entries inside a transferred folder display relative to that folder
// (`topName/sub/.../file`) so deep trees stay scannable. Top-level single-file
// transfers keep their full path so parent directory context stays visible
// whenever the bar has room.
export function displayTransferPath(operation: TransferOperation): string {
  const current = normalizeTransferPath(operation.currentPath ?? operation.operationId);
  for (const root of getTransferSourceRoots(operation)) {
    const normalizedRoot = normalizeTransferPath(root);
    if (normalizedRoot === '/') continue;
    if (current.startsWith(`${normalizedRoot}/`)) {
      const baseName = normalizedRoot.split('/').pop() || normalizedRoot;
      const rest = current.slice(normalizedRoot.length).replace(/^\/+/, '');
      return `${baseName}/${rest}`;
    }
  }
  return current;
}

export interface ElidedTransferPath {
  dir: string;
  name: string;
  elided: boolean;
}

function splitTransferPath(path: string): {
  rawDir: string;
  dirWithSlash: string;
  name: string;
} {
  const normalized = normalizeTransferPath(path);
  if (normalized === '/') {
    return { rawDir: '', dirWithSlash: '', name: '/' };
  }
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash < 0) {
    return { rawDir: '', dirWithSlash: '', name: normalized };
  }
  const rawDir = normalized.slice(0, lastSlash);
  const name = normalized.slice(lastSlash + 1);
  return {
    rawDir,
    dirWithSlash: rawDir ? `${rawDir}/` : '/',
    name,
  };
}

export function elidePathMiddle(
  path: string,
  maxWidth: number,
  measureDir: (text: string) => number,
  measureName: (text: string) => number,
): ElidedTransferPath {
  const { rawDir, dirWithSlash, name } = splitTransferPath(path);
  const nameWidth = measureName(name);
  const fullDirWidth = dirWithSlash ? measureDir(dirWithSlash) : 0;

  if (fullDirWidth + nameWidth <= maxWidth) {
    return { dir: dirWithSlash, name, elided: false };
  }

  if (nameWidth > maxWidth) {
    return {
      dir: '',
      name: elideMiddle(name, maxWidth, measureName),
      elided: true,
    };
  }

  if (!dirWithSlash) {
    return { dir: '', name, elided: false };
  }

  const dirBudget = maxWidth - nameWidth;
  const minEllipsisDir = `${PATH_ELLIPSIS}/`;
  if (measureDir(minEllipsisDir) > dirBudget) {
    return { dir: '', name, elided: true };
  }

  const isAbsolute = rawDir.startsWith('/');
  const segments = rawDir.split('/').filter(Boolean);
  const leadPrefix = isAbsolute ? '/' : '';

  if (segments.length >= 2) {
    for (let kept = segments.length - 1; kept >= 1; kept -= 1) {
      const candidates: string[] = [];
      if (kept === 1) {
        candidates.push(`${PATH_ELLIPSIS}/${segments[segments.length - 1]}/`);
        candidates.push(`${leadPrefix}${segments[0]}/${PATH_ELLIPSIS}/`);
      } else {
        const headCount = Math.floor(kept / 2);
        const tailCount = kept - headCount;
        const headPart = segments.slice(0, headCount).join('/');
        const tailPart = segments.slice(segments.length - tailCount).join('/');
        candidates.push(`${leadPrefix}${headPart}/${PATH_ELLIPSIS}/${tailPart}/`);
        if (headCount !== tailCount) {
          const altHead = segments.slice(0, tailCount).join('/');
          const altTail = segments.slice(segments.length - headCount).join('/');
          candidates.push(`${leadPrefix}${altHead}/${PATH_ELLIPSIS}/${altTail}/`);
        }
      }
      for (const candidate of candidates) {
        if (measureDir(candidate) <= dirBudget) {
          return { dir: candidate, name, elided: true };
        }
      }
    }
  }

  if (segments.length === 1 && rawDir) {
    const slashWidth = measureDir('/');
    const charBudget = dirBudget - slashWidth;
    if (charBudget > 0) {
      const elidedDir = elideMiddle(rawDir, charBudget, measureDir);
      const candidate = `${elidedDir}/`;
      if (measureDir(candidate) <= dirBudget) {
        return { dir: candidate, name, elided: true };
      }
    }
  }

  if (leadPrefix) {
    const absEllipsisDir = `${leadPrefix}${PATH_ELLIPSIS}/`;
    if (measureDir(absEllipsisDir) <= dirBudget) {
      return { dir: absEllipsisDir, name, elided: true };
    }
  }

  return { dir: minEllipsisDir, name, elided: true };
}

interface TransferPathLabelProps {
  path: string;
  isDelete: boolean;
  isDeleteFinished: boolean;
  hasRoute: boolean;
  tooltipContent?: string;
}

const TransferPathLabel: React.FC<TransferPathLabelProps> = ({
  path,
  isDelete,
  isDeleteFinished,
  hasRoute,
  tooltipContent,
}) => {
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const textRef = React.useRef<HTMLSpanElement | null>(null);
  const [measurement, setMeasurement] = React.useState<{
    width: number;
    dirFont: string;
    nameFont: string;
  } | null>(null);
  const [fontRevision, setFontRevision] = React.useState(0);
  const [isTextClipped, setIsTextClipped] = React.useState(false);

  const updateMeasurement = React.useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const width = container.clientWidth;
    if (width <= 0) {
      setMeasurement((prev) => (prev === null ? prev : null));
      return;
    }
    const style = window.getComputedStyle(textRef.current ?? container);
    const nameFont = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const dirFont = `400 ${style.fontSize} ${style.fontFamily}`;
    if (measureTextWidth('a', nameFont) === null) return;
    setMeasurement((prev) =>
      prev && prev.width === width && prev.dirFont === dirFont && prev.nameFont === nameFont
        ? prev
        : { width, dirFont, nameFont },
    );
  }, []);

  const updateTextClipped = React.useCallback(() => {
    const textEl = textRef.current;
    if (!textEl) return;
    const clipped = textEl.scrollWidth > textEl.clientWidth + 1;
    setIsTextClipped((prev) => (prev === clipped ? prev : clipped));
  }, []);

  React.useLayoutEffect(() => {
    updateMeasurement();
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateMeasurement);
    observer.observe(element);
    return () => observer.disconnect();
  }, [updateMeasurement]);

  React.useEffect(() => {
    const fonts = typeof document === 'undefined' ? undefined : document.fonts;
    if (!fonts || fonts.status === 'loaded') return;
    let cancelled = false;
    void fonts.ready.then(() => {
      if (cancelled) return;
      updateMeasurement();
      setFontRevision((value) => value + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [updateMeasurement]);

  const elided = React.useMemo<ElidedTransferPath>(() => {
    void fontRevision;
    if (!measurement || measurement.width <= 1) {
      const { dirWithSlash, name } = splitTransferPath(path);
      return { dir: dirWithSlash, name, elided: false };
    }
    const measureDir = (text: string): number => measureTextWidth(text, measurement.dirFont) ?? 0;
    const measureName = (text: string): number => measureTextWidth(text, measurement.nameFont) ?? 0;
    // 1px safety margin avoids a duplicate CSS ellipsis from subpixel rounding.
    return elidePathMiddle(path, measurement.width - 1, measureDir, measureName);
  }, [path, measurement, fontRevision]);

  React.useLayoutEffect(() => {
    updateTextClipped();
  }, [elided.dir, elided.name, measurement?.width, fontRevision, updateTextClipped]);

  const showTooltip = React.useMemo(() => {
    if (!tooltipContent) return false;
    if (hasRoute || elided.elided || isTextClipped) return true;
    return normalizeTransferPath(tooltipContent) !== normalizeTransferPath(path);
  }, [tooltipContent, hasRoute, elided.elided, isTextClipped, path]);

  const dirColorClass = isDelete
    ? (isDeleteFinished ? 'text-muted-foreground/50' : 'text-muted-foreground/60')
    : 'text-muted-foreground';

  return (
    <div
      ref={containerRef}
      data-slot="transfer-path-container"
      className="flex min-w-0 flex-1 items-center"
    >
      <Tooltip disabled={!showTooltip}>
        <TooltipTrigger render={
          <span
            ref={textRef}
            data-slot="transfer-path"
            data-elided={elided.elided ? 'true' : undefined}
            className={cn(
              'min-w-0 max-w-full truncate font-medium',
              isDelete ? (isDeleteFinished ? 'text-muted-foreground/70' : 'text-app-text/70') : 'text-app-text',
            )}
            tabIndex={showTooltip ? 0 : undefined}
            onMouseEnter={updateTextClipped}
          />
        }>
          {elided.dir && (
            <span data-slot="transfer-path-dir" className={cn('font-normal', dirColorClass)}>
              {elided.dir}
            </span>
          )}
          {elided.name}
        </TooltipTrigger>
        <TooltipContent
          align="start"
          className="max-h-[70vh] overflow-y-auto whitespace-pre-wrap break-all"
        >
          {tooltipContent}
        </TooltipContent>
      </Tooltip>
    </div>
  );
};

// Derives a smoothed bytes-per-second rate per operation from the deltas
// between progress events; the backend events carry no speed field.
function useTransferSpeeds(operations: TransferOperation[]): Map<string, number> {
  const samplesRef = React.useRef(new Map<string, SpeedSample>());
  const [speeds, setSpeeds] = React.useState<Map<string, number>>(new Map());

  React.useEffect(() => {
    const now = Date.now();
    const activeIds = new Set(operations.map((op) => op.operationId));
    for (const id of [...samplesRef.current.keys()]) {
      if (!activeIds.has(id)) samplesRef.current.delete(id);
    }

    const next = new Map<string, number>();
    for (const op of operations) {
      const previous = samplesRef.current.get(op.operationId);
      if (!previous) {
        samplesRef.current.set(op.operationId, {
          bytes: op.processedBytes,
          time: now,
          speed: 0,
          displayedSpeed: 0,
          lastDisplayedAt: 0,
        });
        continue;
      }
      const deltaBytes = op.processedBytes - previous.bytes;
      if (deltaBytes < 0) {
        // The counter went backwards (e.g. a retry); restart the sample.
        samplesRef.current.set(op.operationId, {
          bytes: op.processedBytes,
          time: now,
          speed: 0,
          displayedSpeed: 0,
          lastDisplayedAt: 0,
        });
        continue;
      }
      if (deltaBytes === 0) {
        // This update was for another operation; keep the last known rate.
        if (previous.displayedSpeed > 0) next.set(op.operationId, previous.displayedSpeed);
        continue;
      }
      const elapsedSeconds = (now - previous.time) / 1000;
      const instant = elapsedSeconds > 0 ? deltaBytes / elapsedSeconds : 0;
      // EMA smoothing so bursty progress events don't make the readout jump.
      const speed = previous.speed > 0 ? previous.speed * 0.6 + instant * 0.4 : instant;
      const shouldUpdateDisplay = previous.displayedSpeed === 0
        || now - previous.lastDisplayedAt >= SPEED_DISPLAY_INTERVAL_MS;
      const displayedSpeed = shouldUpdateDisplay ? speed : previous.displayedSpeed;
      const lastDisplayedAt = shouldUpdateDisplay ? now : previous.lastDisplayedAt;
      samplesRef.current.set(op.operationId, {
        bytes: op.processedBytes,
        time: now,
        speed,
        displayedSpeed,
        lastDisplayedAt,
      });
      if (displayedSpeed > 0) next.set(op.operationId, displayedSpeed);
    }
    setSpeeds((prev) => {
      if (prev.size === next.size && [...next].every(([id, value]) => prev.get(id) === value)) {
        return prev;
      }
      return next;
    });
  }, [operations]);

  return speeds;
}

export const TransferProgress: React.FC = () => {
  const { t } = useI18n();
  const operations = useTransferStore((state) => state.operations);
  const speeds = useTransferSpeeds(operations);
  const removeOperation = useTransferStore((state) => state.removeOperation);
  const retryOperation = useTransferStore((state) => state.retryOperation);
  const cancelOperation = useTransferStore((state) => state.cancelOperation);
  const completedTimers = React.useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [expanded, setExpanded] = React.useState(false);
  const [primaryOperationId, setPrimaryOperationId] = React.useState<string>();
  const queueId = React.useId();

  // Keep the visible task until it ends. Pending rows follow submission
  // order; changing their presentation does not change the scheduler.
  const visibleActiveOperation = operations.find((op) => op.operationId === primaryOperationId
    && (op.status === 'running' || op.status === undefined || op.status === 'cancelling')
    && !isTransferComplete(op));
  const primaryOperation = visibleActiveOperation
    ?? operations.find((op) => (op.status === 'running' || op.status === undefined) && !isTransferComplete(op))
    ?? operations.find((op) => op.status === 'cancelling')
    ?? operations.find((op) => op.status === 'failed')
    ?? [...operations].reverse().find((op) => op.status === 'pending')
    ?? operations[0];
  const otherOperations = [
    ...operations.filter((op) => op !== primaryOperation && op.status !== 'pending'),
    ...[...operations].reverse().filter((op) => op !== primaryOperation && op.status === 'pending'),
  ];
  const waitingCount = otherOperations.filter((op) => op.status === 'pending').length;
  const failedCount = otherOperations.filter((op) => op.status === 'failed').length;
  const retryableQueuedOps = otherOperations.filter((op) => op.status === 'failed' && Boolean(op.retry));
  const cancellableQueuedOps = otherOperations.filter((op) =>
    (op.cancel || op.status === 'pending')
    && op.status !== 'failed'
    && op.status !== 'cancelling'
    && op.status !== 'cancelled'
    && op.phase !== 'finalizing'
    && !isTransferComplete(op),
  );
  const finishedQueuedOps = otherOperations.filter((op) =>
    isTransferComplete(op) || op.status === 'cancelled' || op.status === 'failed',
  );

  React.useEffect(() => {
    setPrimaryOperationId(primaryOperation?.operationId);
  }, [primaryOperation?.operationId]);

  React.useEffect(() => {
    if (otherOperations.length === 0) setExpanded(false);
  }, [otherOperations.length]);

  React.useEffect(() => {
    const completedIds = new Set(
      operations.filter((operation) => operation.kind !== 'delete' && isTransferComplete(operation)).map((operation) => operation.operationId),
    );

    for (const operationId of completedIds) {
      if (completedTimers.current.has(operationId)) continue;
      const timer = setTimeout(() => {
        completedTimers.current.delete(operationId);
        removeOperation(operationId);
      }, COMPLETED_TRANSFER_DISMISS_DELAY_MS);
      completedTimers.current.set(operationId, timer);
    }

    for (const [operationId, timer] of completedTimers.current) {
      if (completedIds.has(operationId)) continue;
      clearTimeout(timer);
      completedTimers.current.delete(operationId);
    }
  }, [operations, removeOperation]);

  React.useEffect(
    () => () => {
      for (const timer of completedTimers.current.values()) clearTimeout(timer);
      completedTimers.current.clear();
    },
    [],
  );

  if (operations.length === 0) return null;

  const getOperationView = (op: TransferOperation) => {
    const progress = op.totalBytes > 0 ? Math.max(0, Math.min(100, (op.processedBytes / op.totalBytes) * 100)) : 0;
    const isFinalizing = (op.status === 'running' || op.status === undefined)
      && op.phase === 'finalizing' && !isTransferComplete(op);
    const showProgress = op.totalBytes > 0 && op.kind !== 'delete'
      && (op.status === 'running' || op.status === undefined) && !isFinalizing && !isTransferComplete(op);
    const speed = speeds.get(op.operationId);
    const showSpeed = speed !== undefined && speed > 0
      && (op.status === 'running' || op.status === undefined) && !isFinalizing && !isTransferComplete(op);
    // A delete that finished (or was cancelled) leaves the remote entry
    // gone, so its row dims instead of staying red/struck through.
    const isDeleteFinished = op.kind === 'delete' && (isTransferComplete(op) || op.status === 'cancelled');
    const OperationIcon = op.kind === 'delete'
      ? Trash2Icon
      : op.kind === 'download'
        ? DownloadIcon
        : op.kind === 'remote-copy'
          ? ArrowLeftRightIcon
          : UploadIcon;
    const iconColorClass = op.kind === 'delete'
      ? (isDeleteFinished ? 'text-muted-foreground/40' : 'text-muted-foreground/70')
      : op.status === 'pending' || op.status === 'cancelled'
        ? 'text-muted-foreground/50'
        : 'text-muted-foreground/80';

    const showBytes = op.status !== 'pending' && op.totalBytes > 0;
    const hideSingleItemCount = showProgress && op.totalSteps === 1 && op.completedSteps < op.totalSteps;
    const showStatus = !hideSingleItemCount && (!showProgress || op.totalSteps > 0) && (op.totalSteps > 0 || !isFinalizing);

    const metrics: React.ReactNode[] = [];
    if (op.status !== 'failed') {
      if (showBytes) {
        metrics.push(
          <span
            key="bytes"
            data-slot="transfer-bytes"
            className="whitespace-nowrap text-muted-foreground"
          >
            {`${formatBytes(op.processedBytes)} / ${formatBytes(op.totalBytes)}`}
          </span>,
        );
      }
      if (showSpeed) {
        metrics.push(
          <span
            key="speed"
            data-slot="transfer-speed"
            className="whitespace-nowrap text-muted-foreground/60"
          >
            {`${formatBytes(speed)}/s`}
          </span>,
        );
        if (op.totalBytes > op.processedBytes) {
          const remainingSeconds = (op.totalBytes - op.processedBytes) / speed;
          if (Number.isFinite(remainingSeconds) && remainingSeconds > 0) {
            metrics.push(
              <span
                key="eta"
                data-slot="transfer-eta"
                className="whitespace-nowrap text-muted-foreground/60"
              >
                {t('sftp.transfer.eta', { time: formatRemainingDuration(remainingSeconds) })}
              </span>,
            );
          }
        }
      }
      if (showStatus) {
        metrics.push(
          <span
            key="status"
            data-slot="transfer-status"
            className={cn(
              'whitespace-nowrap',
              isTransferComplete(op) ? 'text-app-success' : 'text-muted-foreground',
            )}
          >
            {op.status === 'cancelling'
              ? t(op.kind === 'delete' ? 'sftp.transfer.cancellingDelete' : 'sftp.transfer.cancelling')
              : op.status === 'cancelled'
                ? t('sftp.transfer.cancelled')
                : op.status === 'pending'
                  ? t('sftp.transfer.pending')
                  : <><span className={cn(isTransferComplete(op) && 'text-app-success')}>{formatTransferProgress(op)}</span>{op.totalSteps > 0 && ` ${t('sftp.transfer.items')}`}</>}
          </span>,
        );
      }
      if (isFinalizing) {
        metrics.push(
          <span
            key="phase"
            data-slot="transfer-phase"
            className="whitespace-nowrap text-muted-foreground"
          >
            {t('sftp.transfer.finalizing')}
          </span>,
        );
      }
    }

    const showCancel = (op.cancel || op.status === 'pending')
      && op.status !== 'cancelling'
      && op.status !== 'cancelled'
      && !isFinalizing
      && !isTransferComplete(op);
    const showClose = isTransferComplete(op) || op.status === 'cancelled';
    const failureLabel = t(
      op.kind === 'delete'
        ? 'sftp.transfer.failed'
        : op.kind === 'download'
          ? 'sftp.transfer.downloadFailed'
          : op.kind === 'remote-copy'
            ? 'sftp.transfer.remoteCopyFailed'
            : 'sftp.transfer.uploadFailed',
    );

    return {
      progress,
      showProgress,
      isDeleteFinished,
      OperationIcon,
      iconColorClass,
      metrics,
      showCancel,
      showClose,
      failureLabel,
    };
  };

  const renderIdentity = (
    op: TransferOperation,
    OperationIcon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>,
    iconColorClass: string,
    isDeleteFinished: boolean,
  ) => (
    <div
      data-slot="transfer-identity"
      className="flex min-w-0 flex-1 items-center gap-1"
    >
      <OperationIcon
        className={cn('size-4 shrink-0 -translate-y-px', iconColorClass)}
        aria-hidden="true"
      />
      <TransferPathLabel
        path={displayTransferPath(op)}
        isDelete={op.kind === 'delete'}
        isDeleteFinished={isDeleteFinished}
        hasRoute={Boolean(op.route)}
        tooltipContent={
          op.route
            ? `${t('sftp.transfer.source')}: ${op.route.source.host ?? t('sftp.local')}\n${op.route.source.path}\n${t('sftp.transfer.destination')}: ${op.route.destination.host ?? t('sftp.local')}\n${op.route.destination.path}`
            : op.currentPath
        }
      />
    </div>
  );

  const renderMetricsList = (metrics: React.ReactNode[], className?: string) => (
    <div
      data-slot="transfer-metrics"
      className={cn('flex min-w-0 items-center gap-1.5 whitespace-nowrap tabular-nums', className)}
    >
      {metrics.map((metric, index) => (
        <React.Fragment key={index}>
          {index > 0 && (
            <span aria-hidden="true" className="select-none text-muted-foreground/40">
              ·
            </span>
          )}
          {metric}
        </React.Fragment>
      ))}
    </div>
  );

  const renderQueuedOperation = (op: TransferOperation) => {
    const {
      progress,
      showProgress,
      isDeleteFinished,
      OperationIcon,
      iconColorClass,
      metrics,
      showCancel,
      showClose,
      failureLabel,
    } = getOperationView(op);

    const actions = op.status === 'failed' ? (
      <div key={`failed-actions-${op.operationId}`} className="-mr-1 flex shrink-0 items-center gap-1">
        {op.retry && (
          <Button variant="link" size="xs" onClick={() => void retryOperation(op.operationId)}>
            {t('common.retry')}
          </Button>
        )}
        <Button variant="ghost" size="xs" onClick={() => removeOperation(op.operationId)}>
          {t('sftp.transfer.discard')}
        </Button>
      </div>
    ) : (showCancel || showClose) ? (
      <div key={`transfer-actions-${op.operationId}`} className="-mr-1 flex shrink-0 items-center gap-1">
        {showCancel && (
          <Button variant="ghost" size="xs" onClick={() => op.cancel ? void cancelOperation(op.operationId) : removeOperation(op.operationId)}>
            {t(op.status === 'pending' ? 'sftp.transfer.removeQueued' : 'common.cancel')}
          </Button>
        )}
        {showClose && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t('common.close')}
            onClick={() => removeOperation(op.operationId)}
          >
            <XIcon />
          </Button>
        )}
      </div>
    ) : null;

    return (
      <div
        key={op.operationId}
        data-error-category={op.errorCategory}
        data-slot="transfer-task-row"
        className="flex items-center gap-2 border-b border-app-border/50 px-2 py-1.5 text-xs last:border-b-0"
      >
        <div className="min-w-0 flex-1">
          {renderIdentity(op, OperationIcon, iconColorClass, isDeleteFinished)}

          {op.status === 'failed' ? (
            <div className="mt-0.5 flex min-w-0 items-center pl-5 text-[11px] leading-tight">
              <Tooltip disabled={!op.error}>
                <TooltipTrigger
                  render={
                    <span className="flex min-w-0 max-w-full cursor-help items-center gap-1">
                      <span className="flex shrink-0 items-center gap-1 text-destructive">
                        <CircleAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
                        {failureLabel}
                      </span>
                      {op.error && (
                        <>
                          <span aria-hidden="true" className="shrink-0 select-none text-muted-foreground/40">·</span>
                          <span className="min-w-0 truncate text-muted-foreground">{op.error}</span>
                        </>
                      )}
                    </span>
                  }
                />
                <TooltipContent align="start" className="break-all">{op.error}</TooltipContent>
              </Tooltip>
            </div>
          ) : showProgress ? (
            <div className="mt-1 pl-5">
              <div data-slot="transfer-progress-bar" className="w-full">
                <Progress
                  value={progress}
                  aria-label={displayTransferPath(op)}
                  className="w-full [&_[data-slot=progress-track]]:h-1.5 [&_[data-slot=progress-track]]:bg-app-border"
                />
              </div>
              <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] leading-tight tabular-nums">
                {metrics.length > 0 ? renderMetricsList(metrics) : <span />}
                <span className="shrink-0 font-medium text-app-text">{Math.round(progress)}%</span>
              </div>
            </div>
          ) : metrics.length > 0 ? (
            <div className="mt-0.5 pl-5 text-[11px] leading-tight">
              {renderMetricsList(metrics)}
            </div>
          ) : null}
        </div>
        {actions}
      </div>
    );
  };

  const renderPrimaryOperation = (op: TransferOperation) => {
    const {
      progress,
      showProgress,
      isDeleteFinished,
      OperationIcon,
      iconColorClass,
      metrics,
      showCancel,
      showClose,
      failureLabel,
    } = getOperationView(op);

    const showQueueToggle = otherOperations.length > 0;
    const hasTaskAction = op.status === 'failed' || showCancel || showClose;
    const hasProgressCluster = op.status !== 'failed' && (showProgress || metrics.length > 0);
    const queueLabel = failedCount > 0
      ? t('sftp.transfer.failedCount', { count: failedCount })
      : waitingCount > 0
        ? t('sftp.transfer.waitingCount', { count: waitingCount })
        : t('sftp.transfer.taskCount', { count: otherOperations.length });

    // The primary row stays mounted for the queue toggle's focus, but
    // task actions must remount so a held press cannot target its successor.
    return (
      <div
        key="primary-transfer"
        data-error-category={op.errorCategory}
        data-slot="transfer-task-row"
        className={cn(
          'flex min-h-9 min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-2 text-xs',
          showProgress ? 'py-1.5 @min-[760px]/transfer:py-1' : 'py-1',
        )}
      >
        {renderIdentity(op, OperationIcon, iconColorClass, isDeleteFinished)}

        {hasProgressCluster && (
          <div
            data-slot="transfer-progress-cluster"
            className={cn(
              'flex max-w-full items-center gap-x-3 gap-y-1 tabular-nums',
              showProgress && '@max-[760px]/transfer:order-last @max-[760px]/transfer:w-full @max-[760px]/transfer:flex-wrap',
            )}
          >
            {metrics.length > 0 && renderMetricsList(
              metrics,
              showProgress ? '@max-[760px]/transfer:order-last' : undefined,
            )}
            {showProgress && (
              <div
                data-slot="transfer-progress-bar"
                className="flex shrink-0 items-center gap-2 @max-[760px]/transfer:min-w-0 @max-[760px]/transfer:flex-1 @min-[760px]/transfer:w-44"
              >
                <Progress
                  value={progress}
                  aria-label={displayTransferPath(op)}
                  className="min-w-0 flex-1 [&_[data-slot=progress-track]]:h-1.5 [&_[data-slot=progress-track]]:bg-app-border"
                />
                <span className="w-8 shrink-0 text-left font-medium text-app-text">
                  {Math.round(progress)}%
                </span>
              </div>
            )}
          </div>
        )}

        {(hasTaskAction || showQueueToggle) && (
          <div
            data-slot="transfer-meta"
            className="flex shrink-0 items-center gap-2"
          >
            {hasProgressCluster && (
              <span
                aria-hidden="true"
                className={cn('h-3 w-px shrink-0 bg-app-border', showProgress && '@max-[760px]/transfer:hidden')}
              />
            )}

            {op.status === 'failed' ? (
              <div key={`failed-actions-${op.operationId}`} className="flex shrink-0 items-center gap-1.5">
                <Tooltip disabled={!op.error}>
                  <TooltipTrigger
                    render={
                      <span className="flex cursor-help items-center gap-1 whitespace-nowrap text-destructive">
                        <CircleAlertIcon className="size-4 shrink-0" aria-hidden="true" />
                        {failureLabel}
                      </span>
                    }
                  />
                  <TooltipContent className="break-all">{op.error}</TooltipContent>
                </Tooltip>
                <span aria-hidden="true" className="h-3 w-px shrink-0 bg-app-border" />
                <div className="flex shrink-0 items-center gap-1">
                  {op.retry && (
                    <Button variant="link" size="xs" onClick={() => void retryOperation(op.operationId)}>
                      {t('common.retry')}
                    </Button>
                  )}
                  <Button variant="ghost" size="xs" onClick={() => removeOperation(op.operationId)}>
                    {t('sftp.transfer.discard')}
                  </Button>
                </div>
              </div>
            ) : (showCancel || showClose) ? (
              <div key={`transfer-actions-${op.operationId}`} className="flex shrink-0 items-center gap-1">
                {showCancel && (
                  <Button variant="ghost" size="xs" onClick={() => op.cancel ? void cancelOperation(op.operationId) : removeOperation(op.operationId)}>
                    {t(op.status === 'pending' ? 'sftp.transfer.removeQueued' : 'common.cancel')}
                  </Button>
                )}
                {showClose && (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t('common.close')}
                    onClick={() => removeOperation(op.operationId)}
                  >
                    <XIcon />
                  </Button>
                )}
              </div>
            ) : null}

            {showQueueToggle && (
              <>
                {hasTaskAction && (
                  <span aria-hidden="true" className="h-3 w-px shrink-0 bg-app-border" />
                )}
                <Popover open={expanded} onOpenChange={setExpanded}>
                  <PopoverTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="xs"
                        className={cn(
                          'shrink-0',
                          expanded && 'bg-accent',
                          failedCount > 0 && 'text-destructive hover:text-destructive',
                        )}
                        aria-label={t(expanded ? 'sftp.transfer.collapseQueue' : 'sftp.transfer.expandQueue')}
                      />
                    }
                  >
                    {queueLabel}
                    {expanded ? <ChevronDownIcon data-icon="inline-end" /> : <ChevronUpIcon data-icon="inline-end" />}
                  </PopoverTrigger>
                  <PopoverContent
                    id={queueId}
                    side="top"
                    align="end"
                    sideOffset={12}
                    collisionPadding={8}
                    initialFocus={false}
                    data-slot="transfer-queue-popover"
                    className="max-h-[min(24rem,var(--available-height))] w-[min(420px,calc(100vw-16px))] gap-0 overflow-hidden p-0 text-xs"
                  >
                    <div
                      data-slot="transfer-queue-header"
                      className="flex shrink-0 items-center justify-between gap-2 border-b border-app-border/60 px-2 py-1.5"
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium text-app-text">{t('sftp.transfers.title')}</span>
                        <span className="rounded-full bg-app-surface-muted px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground tabular-nums">
                          {otherOperations.length}
                        </span>
                      </div>
                      <div className="flex items-center gap-1">
                        {retryableQueuedOps.length > 0 && (
                          <Button
                            variant="link"
                            size="xs"
                            onClick={() => {
                              retryableQueuedOps.forEach((queuedOp) => {
                                void retryOperation(queuedOp.operationId);
                              });
                            }}
                          >
                            {t('sftp.transfer.retryAll')}
                          </Button>
                        )}
                        {cancellableQueuedOps.length > 1 && (
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => {
                              cancellableQueuedOps.forEach((queuedOp) => {
                                if (queuedOp.cancel) {
                                  void cancelOperation(queuedOp.operationId);
                                } else {
                                  removeOperation(queuedOp.operationId);
                                }
                              });
                            }}
                          >
                            {t('sftp.transfer.cancelAll')}
                          </Button>
                        )}
                        {finishedQueuedOps.length > 0 && (
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => {
                              finishedQueuedOps.forEach((queuedOp) => {
                                removeOperation(queuedOp.operationId);
                              });
                            }}
                          >
                            {t('sftp.transfer.clearFinished')}
                          </Button>
                        )}
                        {retryableQueuedOps.length === 0 && cancellableQueuedOps.length <= 1 && finishedQueuedOps.length === 0 && (failedCount > 0 || waitingCount > 0) && (
                          <span className={cn('text-[11px] tabular-nums', failedCount > 0 ? 'text-destructive' : 'text-muted-foreground')}>
                            {failedCount > 0
                              ? t('sftp.transfer.failedCount', { count: failedCount })
                              : t('sftp.transfer.waitingCount', { count: waitingCount })}
                          </span>
                        )}
                      </div>
                    </div>
                    <ScrollArea size="thin" className="min-h-0 flex-1">
                      {otherOperations.map((queuedOp) => renderQueuedOperation(queuedOp))}
                    </ScrollArea>
                  </PopoverContent>
                </Popover>
              </>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="@container/transfer shrink-0 border-t border-app-border/50 bg-app-surface">
      {renderPrimaryOperation(primaryOperation)}
    </div>
  );
};
