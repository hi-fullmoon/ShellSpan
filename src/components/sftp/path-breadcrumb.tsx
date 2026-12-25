import React, { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FolderIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useI18n } from '@/hooks/useI18n';
import type { LocaleKey } from '@/locales';
import {
  formatDisplayLocalPath,
  parsePortablePath,
  parsePosixPath,
  type PathSegment,
} from '@/lib/path-utils';
import {
  calculateVisibleLeadingCount,
  partitionBreadcrumbSegments,
  readBreadcrumbMetrics,
} from './path-breadcrumb-layout';

const SHOW_HIDDEN_SEGMENTS_KEY: LocaleKey = 'sftp.breadcrumb.showHiddenSegments';
const HIDDEN_SEGMENTS_KEY: LocaleKey = 'sftp.breadcrumb.hiddenSegments';

export interface PathBreadcrumbHandle {
  startEditing: () => void;
}

export interface PathBreadcrumbProps {
  path: string;
  onNavigate: (path: string) => void;
  pathKind?: 'local' | 'remote';
  className?: string;
}

function navigateFromButton(
  event: React.MouseEvent<HTMLButtonElement>,
  target: string,
  onNavigate: (path: string) => void,
): void {
  // A double-click emits two click events before the double-click event.
  // Navigate on the first click only and leave double-click-to-edit to the
  // breadcrumb background.
  if (event.detail > 1) return;
  onNavigate(target);
}

const ChevronIcon: React.FC = () => (
  <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="size-3 shrink-0 text-app-text-soft">
    <path d="M9 18l6-6-6-6" />
  </svg>
);

interface BreadcrumbSegmentProps extends PathSegment {
  isRoot?: boolean;
  onNavigate: (path: string) => void;
}

const BreadcrumbSegment: React.FC<BreadcrumbSegmentProps> = ({ name, path, isRoot, onNavigate }) => {
  const labelRef = useRef<HTMLSpanElement>(null);

  return (
    <>
      {!isRoot && <ChevronIcon />}
      <Tooltip
        onOpenChange={(open, details) => {
          const label = labelRef.current;
          if (open && (!label || label.scrollWidth <= label.clientWidth)) {
            details.cancel();
          }
        }}
      >
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              onClick={(event) => navigateFromButton(event, path, onNavigate)}
              onDoubleClick={(event) => event.stopPropagation()}
              className={cn('h-6 px-1 text-muted-foreground hover:text-app-text', !isRoot && '[&_svg]:size-3')}
            />
          }
        >
          {!isRoot && <FolderIcon data-icon="inline-start" className="text-app-primary" />}
          <span ref={labelRef} className="max-w-[200px] truncate leading-none">{name}</span>
        </TooltipTrigger>
        <TooltipContent>{name}</TooltipContent>
      </Tooltip>
    </>
  );
};

export const PathBreadcrumb = React.forwardRef<PathBreadcrumbHandle, PathBreadcrumbProps>(
  ({ path, onNavigate, pathKind = 'remote', className }, ref) => {
  const { t } = useI18n();
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState(path);
  const [containerWidth, setContainerWidth] = useState(0);
  const [measurementWidth, setMeasurementWidth] = useState(0);
  const [visibleLeadingCount, setVisibleLeadingCount] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const measurementRef = useRef<HTMLDivElement>(null);
  const suppressTrailingMultiClickRef = useRef(false);

  const parsedPath = useMemo(
    () => (pathKind === 'local' ? parsePortablePath(path) : parsePosixPath(path)),
    [path, pathKind],
  );
  const { rootLabel, rootPath, segments } = parsedPath;
  const isRoot = segments.length === 0;
  const { leadingSegments, hiddenSegments, currentSegment } = useMemo(
    () => partitionBreadcrumbSegments(segments, visibleLeadingCount),
    [segments, visibleLeadingCount],
  );

  useEffect(() => {
    setIsEditing(false);
    setEditValue(path);
  }, [path]);

  useEffect(() => {
    const container = containerRef.current;
    const measurement = measurementRef.current;
    if (!container || !measurement || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      entries.forEach((entry) => {
        const nextWidth = Math.round(entry.contentRect.width);
        if (entry.target === measurement) {
          setMeasurementWidth((currentWidth) => (currentWidth === nextWidth ? currentWidth : nextWidth));
          return;
        }
        if (entry.target === container || !entry.target) {
          setContainerWidth((currentWidth) => (currentWidth === nextWidth ? currentWidth : nextWidth));
        }
      });
    });
    observer.observe(container);
    observer.observe(measurement);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const available = containerWidth || Math.max(0, (containerRef.current?.clientWidth ?? 0) - 16);
    const metrics = readBreadcrumbMetrics(measurementRef.current, segments.length);
    const nextVisibleCount = calculateVisibleLeadingCount(segments, available, metrics);
    setVisibleLeadingCount((currentCount) => (currentCount === nextVisibleCount ? currentCount : nextVisibleCount));
  }, [containerWidth, measurementWidth, segments]);

  const startEditing = useCallback((): void => {
    suppressTrailingMultiClickRef.current = false;
    setEditValue(path);
    setIsEditing(true);
  }, [path]);

  useImperativeHandle(ref, () => ({ startEditing }), [startEditing]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    suppressTrailingMultiClickRef.current = false;
    if (e.key === 'Enter') {
      e.preventDefault();
      setIsEditing(false);
      const target = editValue.trim();
      onNavigate(pathKind === 'local' ? formatDisplayLocalPath(target) : target);
    } else if (e.key === 'Escape') {
      setIsEditing(false);
      setEditValue(path);
    }
  };

  const handleBlur = (): void => {
    suppressTrailingMultiClickRef.current = false;
    setIsEditing(false);
    setEditValue(path);
  };

  return (
    <div
      ref={containerRef}
      data-slot="path-breadcrumb"
      className={cn(
        'relative flex h-8 min-w-0 items-center gap-1 overflow-hidden rounded-md border border-app-border bg-app-surface px-2 text-xs',
        className,
      )}
      onMouseDown={(event) => {
        if (isEditing && event.target === event.currentTarget) {
          event.preventDefault();
        }
      }}
      onDoubleClick={() => {
        if (!isEditing) {
          suppressTrailingMultiClickRef.current = true;
          setEditValue(path);
          setIsEditing(true);
        }
      }}
    >
      <div
        ref={measurementRef}
        data-breadcrumb-measurement
        aria-hidden="true"
        className="pointer-events-none invisible absolute left-0 top-0 flex w-max items-center gap-1"
      >
        <Button data-breadcrumb-root tabIndex={-1} variant="ghost" size="sm" className="h-6 gap-1 px-1">
          <span className="truncate max-w-[200px] leading-none">{rootLabel}</span>
        </Button>
        <Button data-breadcrumb-ellipsis tabIndex={-1} variant="ghost" size="sm" disabled className="h-6 px-1">
          <span className="leading-none">...</span>
        </Button>
        {segments.map((segment) => (
          <React.Fragment key={segment.path}>
            <ChevronIcon />
            <Button data-breadcrumb-segment tabIndex={-1} variant="ghost" size="sm" className="h-6 px-1 [&_svg]:size-3">
              <FolderIcon data-icon="inline-start" />
              <span className="max-w-[200px] truncate leading-none">{segment.name}</span>
            </Button>
          </React.Fragment>
        ))}
      </div>
      {isEditing ? (
        <Input
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
          onMouseDown={(e) => {
            if (!suppressTrailingMultiClickRef.current) return;
            suppressTrailingMultiClickRef.current = false;
            if (e.detail >= 3) {
              e.preventDefault();
              const end = e.currentTarget.value.length;
              e.currentTarget.setSelectionRange(end, end);
            }
          }}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
          autoFocus
          onFocus={(e) => e.target.select()}
          className="h-full w-full rounded-none border-0 bg-transparent px-0 py-0 text-xs leading-none shadow-none outline-none! focus-visible:outline-none!"
        />
      ) : (
        <>
          <BreadcrumbSegment key={rootPath} name={rootLabel} path={rootPath} isRoot onNavigate={onNavigate} />
          {!isRoot && (
            <>
              {!currentSegment ? (
                segments.map((segment) => (
                  <BreadcrumbSegment key={segment.path} {...segment} onNavigate={onNavigate} />
                ))
              ) : (
                <>
                  {leadingSegments.map((segment) => (
                    <BreadcrumbSegment key={segment.path} {...segment} onNavigate={onNavigate} />
                  ))}
                  <ChevronIcon />
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={t(SHOW_HIDDEN_SEGMENTS_KEY)}
                          onDoubleClick={(event) => event.stopPropagation()}
                          className="h-6 px-1 text-muted-foreground hover:text-app-text"
                        />
                      }
                    >
                      <span className="leading-none">...</span>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent side="bottom" align="start" className="w-auto min-w-40 max-w-80">
                      <DropdownMenuGroup aria-label={t(HIDDEN_SEGMENTS_KEY)}>
                        {hiddenSegments.map((segment) => (
                          <DropdownMenuItem
                            key={segment.path}
                            onClick={() => onNavigate(segment.path)}
                            className="max-w-80"
                          >
                            <FolderIcon data-icon="inline-start" className="text-app-primary" />
                            <span className="truncate">{segment.name}</span>
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuGroup>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <BreadcrumbSegment key={currentSegment.path} {...currentSegment} onNavigate={onNavigate} />
                </>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
  },
);

PathBreadcrumb.displayName = 'PathBreadcrumb';
