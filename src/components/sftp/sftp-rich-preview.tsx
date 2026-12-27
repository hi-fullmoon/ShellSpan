import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  BracesIcon,
  CaseSensitiveIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  FolderIcon,
  ListOrderedIcon,
  SearchIcon,
  WrapTextIcon,
  XIcon,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Spinner } from '@/components/ui/empty-state';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Separator } from '@/components/ui/separator';
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { remarkAutolinkBoundaries } from '@/lib/markdown-autolink';
import { usePlatform } from '@/hooks/usePlatform';
import { formatSize } from '@/lib/sftp/sftp-utils';
import {
  getCachedSftpCodeHighlight,
  getSftpCodeLanguage,
  getSftpCodeLanguageLabel,
  highlightSftpCode,
} from '@/lib/sftp/sftp-code-highlight';
import { getSftpPreviewDescriptor } from '@/lib/sftp/sftp-preview';
import {
  buildTextLineMatchIndex,
  countTextLines,
  countTextMatches,
  estimateMaxLineColumns,
  findTextMatchRanges,
  formatPrettyJson,
  injectLineMatchesIntoHighlightedHtml,
  injectMatchesIntoHighlightedHtml,
  splitHighlightedHtmlByLines,
  type LineMatchSegment,
} from '@/lib/sftp/sftp-preview-text';
import {
  parseArchiveEntries,
  parseArchiveEntriesAsync,
  parseDelimitedTable,
  parseOfficePreview,
  parseOfficePreviewAsync,
  type ArchivePreviewEntry,
  type OfficePreview,
  type SpreadsheetPreviewSheet,
  type TabularPreview,
} from '@/lib/sftp/sftp-rich-preview';
import { cn } from '@/lib/utils';
import {
  SftpPreviewNotice,
  SftpPreviewPage,
  SftpPreviewScrollArea,
  SftpPreviewTable,
  SftpPreviewToolbar,
  sftpPreviewToolbarToggleActiveClassName,
} from './sftp-preview-layout';

export interface TextPreviewPreferences {
  wrap: boolean;
  onWrapChange: (wrap: boolean) => void;
  showLineNumbers: boolean;
  onShowLineNumbersChange: (show: boolean) => void;
}

function TextPreviewSummary({
  lineCount,
  languageLabel,
}: {
  lineCount: number;
  languageLabel?: string;
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {languageLabel && (
        <>
          <span data-slot="sftp-preview-language" className="hidden shrink-0 font-medium text-foreground/80 @min-sm/preview:inline">
            {languageLabel}
          </span>
          <span aria-hidden="true" className="hidden text-muted-foreground/50 @min-sm/preview:inline">·</span>
        </>
      )}
      <span className="min-w-0 truncate tabular-nums">{t('sftp.preview.lineCount', { count: lineCount })}</span>
    </div>
  );
}

function renderHighlightedMatches(
  content: string,
  query: string,
  activeMatchIndex: number,
  caseSensitive: boolean,
): React.ReactNode {
  if (!query) return content;
  const ranges = findTextMatchRanges(content, query, caseSensitive);
  if (ranges.length === 0) return content;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  ranges.forEach((range, matchIndex) => {
    if (range.start > cursor) {
      nodes.push(content.slice(cursor, range.start));
    }
    const isActive = matchIndex === activeMatchIndex;
    nodes.push(
      <mark
        key={range.start}
        data-preview-match={isActive ? 'active' : 'match'}
        className={cn(
          'rounded-[2px] text-inherit',
          isActive ? 'bg-app-warning/75 ring-1 ring-app-warning' : 'bg-app-warning/30',
        )}
      >
        {content.slice(range.start, range.end)}
      </mark>,
    );
    cursor = range.end;
  });
  if (cursor < content.length) {
    nodes.push(content.slice(cursor));
  }
  return nodes;
}

function TextPreviewActions({
  content,
  wrap,
  onToggleWrap,
  showLineNumbers,
  onToggleLineNumbers,
  showFind,
  onToggleFind,
  canFormatJson,
  formatJson,
  onToggleFormatJson,
}: {
  content: string;
  wrap: boolean;
  onToggleWrap: () => void;
  showLineNumbers: boolean;
  onToggleLineNumbers: () => void;
  showFind: boolean;
  onToggleFind: () => void;
  canFormatJson?: boolean;
  formatJson?: boolean;
  onToggleFormatJson?: () => void;
}) {
  const { t } = useI18n();
  const platform = usePlatform();
  const findShortcut = platform === 'macos' ? '⌘F' : 'Ctrl+F';

  return (
    <div className="flex shrink-0 items-center gap-1">
      {canFormatJson && onToggleFormatJson && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                className={cn('[&_svg]:size-3.5', formatJson && sftpPreviewToolbarToggleActiveClassName)}
                aria-pressed={Boolean(formatJson)}
                onClick={onToggleFormatJson}
              />
            }
          >
            <BracesIcon />
            <span className="sr-only">{t('sftp.preview.formatJson')}</span>
          </TooltipTrigger>
          <TooltipContent>{t('sftp.preview.formatJson')}</TooltipContent>
        </Tooltip>
      )}
      <Tooltip>
        <TooltipTrigger
          render={<Button variant="ghost" size="icon-xs" className={cn('[&_svg]:size-3.5', showFind && sftpPreviewToolbarToggleActiveClassName)} aria-pressed={showFind} onClick={onToggleFind} />}
        >
          <SearchIcon />
          <span className="sr-only">{t('sftp.preview.findInFile')}</span>
        </TooltipTrigger>
        <TooltipContent>{`${t('sftp.preview.findInFile')} (${findShortcut})`}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              className={cn('[&_svg]:size-3.5', showLineNumbers && sftpPreviewToolbarToggleActiveClassName)}
              aria-pressed={showLineNumbers}
              onClick={onToggleLineNumbers}
            />
          }
        >
          <ListOrderedIcon />
          <span className="sr-only">{t('sftp.preview.toggleLineNumbers')}</span>
        </TooltipTrigger>
        <TooltipContent>{t('sftp.preview.toggleLineNumbers')}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={<Button variant="ghost" size="icon-xs" className={cn('[&_svg]:size-3.5', wrap && sftpPreviewToolbarToggleActiveClassName)} aria-pressed={wrap} onClick={onToggleWrap} />}
        >
          <WrapTextIcon />
          <span className="sr-only">{t('sftp.preview.toggleWrap')}</span>
        </TooltipTrigger>
        <TooltipContent>{t('sftp.preview.toggleWrap')}</TooltipContent>
      </Tooltip>
      <CopyButton key={content} text={content} label={t('sftp.preview.copyContent')} iconOnly size="icon-xs" className="[&_svg]:size-3.5" />
    </div>
  );
}

function TextPreviewFindBar({
  query,
  caseSensitive,
  matchCount,
  activeMatchIndex,
  inputRef,
  onQueryChange,
  onToggleCaseSensitive,
  onPrevious,
  onNext,
  onClose,
}: {
  query: string;
  caseSensitive: boolean;
  matchCount: number;
  activeMatchIndex: number;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onQueryChange: (value: string) => void;
  onToggleCaseSensitive: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const hasQuery = query.length > 0;

  return (
    <div
      data-slot="sftp-preview-find-bar"
      className="absolute top-2 right-3 z-20 flex max-w-[calc(100%-1.5rem)] items-center gap-1 rounded-lg border border-app-border bg-app-surface/95 p-1 shadow-md backdrop-blur-sm"
    >
      <InputGroup className="h-6 w-52 min-w-0 rounded-md bg-app-bg/70 dark:bg-input/30">
        <InputGroupInput
          ref={inputRef}
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder={t('sftp.preview.findPlaceholder')}
          aria-label={t('sftp.preview.findInFile')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              onClose();
            } else if (event.key === 'Enter' && matchCount > 0) {
              event.preventDefault();
              if (event.shiftKey) onPrevious();
              else onNext();
            }
          }}
          className="h-6 px-2 py-0 text-xs [&::-webkit-search-cancel-button]:hidden"
          autoFocus
        />
        {hasQuery && (
          <InputGroupAddon align="inline-end" className="py-0 pr-2 pl-0">
            <span
              data-slot="sftp-preview-find-count"
              className={cn(
                'shrink-0 text-[11px] leading-none tabular-nums',
                matchCount === 0 ? 'text-destructive' : 'text-muted-foreground',
              )}
            >
              {matchCount > 0 ? `${activeMatchIndex + 1}/${matchCount}` : t('sftp.preview.noMatches')}
            </span>
          </InputGroupAddon>
        )}
      </InputGroup>
      <div className="flex shrink-0 items-center gap-0.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className={cn(caseSensitive && sftpPreviewToolbarToggleActiveClassName)}
                aria-pressed={caseSensitive}
                onClick={onToggleCaseSensitive}
                aria-label={t('sftp.preview.matchCase')}
              />
            }
          >
            <CaseSensitiveIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent>{t('sftp.preview.matchCase')}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={matchCount === 0}
                onClick={onPrevious}
                aria-label={t('sftp.preview.previousMatch')}
              />
            }
          >
            <ChevronUpIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent>{`${t('sftp.preview.previousMatch')} (Shift+Enter)`}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={matchCount === 0}
                onClick={onNext}
                aria-label={t('sftp.preview.nextMatch')}
              />
            }
          >
            <ChevronDownIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent>{`${t('sftp.preview.nextMatch')} (Enter)`}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={onClose}
                aria-label={t('common.close')}
              />
            }
          >
            <XIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent>{`${t('common.close')} (Esc)`}</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}

const TEXT_PREVIEW_VIRTUALIZE_LINE_THRESHOLD = 300;
const TEXT_PREVIEW_FIXED_LINE_HEIGHT_PX = 24;
const TEXT_PREVIEW_VIRTUAL_OVERSCAN = 20;

function renderPlainLineMatches(
  line: string,
  segments: readonly LineMatchSegment[] | undefined,
  activeMatchIndex: number,
): React.ReactNode {
  if (!segments || segments.length === 0) return line;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (const segment of segments) {
    if (segment.start > cursor) {
      nodes.push(line.slice(cursor, segment.start));
    }
    const isActiveMatch = segment.matchIndex === activeMatchIndex;
    const isActive = isActiveMatch && segment.isMatchStart;
    nodes.push(
      <mark
        key={`${segment.matchIndex}-${segment.start}`}
        data-preview-match={isActive ? 'active' : 'match'}
        className={cn(
          'rounded-[2px] text-inherit',
          isActiveMatch ? 'bg-app-warning/75 ring-1 ring-app-warning' : 'bg-app-warning/30',
        )}
      >
        {line.slice(segment.start, segment.end)}
      </mark>,
    );
    cursor = segment.end;
  }
  if (cursor < line.length) {
    nodes.push(line.slice(cursor));
  }
  return nodes.length > 0 ? nodes : line;
}

function TextPreviewBody({
  content,
  lineCount,
  fileName,
  wrap,
  showLineNumbers = true,
  showFind = false,
  findQuery = '',
  caseSensitive = false,
  activeMatchIndex = 0,
}: {
  content: string;
  lineCount: number;
  fileName?: string;
  wrap: boolean;
  showLineNumbers?: boolean;
  showFind?: boolean;
  findQuery?: string;
  caseSensitive?: boolean;
  activeMatchIndex?: number;
}) {
  const { t } = useI18n();
  const [highlighted, setHighlighted] = useState<{ content: string; fileName?: string; html: string | null }>();
  const viewportRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const language = getSftpCodeLanguage(fileName);
  const hasFindQuery = findQuery.length > 0;
  const cachedHighlightedHtml = getCachedSftpCodeHighlight(content, fileName);
  const baseHighlightedHtml = cachedHighlightedHtml
    ?? (highlighted?.content === content && highlighted.fileName === fileName ? highlighted.html : null);

  useEffect(() => {
    if (cachedHighlightedHtml !== null) return undefined;
    const controller = new AbortController();
    void highlightSftpCode(content, fileName, controller.signal).then((html) => {
      if (!controller.signal.aborted) setHighlighted({ content, fileName, html });
    });
    return () => controller.abort();
  }, [cachedHighlightedHtml, content, fileName]);

  const rawLines = useMemo(() => (content ? content.split('\n') : []), [content]);
  const isVirtualized = rawLines.length >= TEXT_PREVIEW_VIRTUALIZE_LINE_THRESHOLD;
  const renderAsLineRows = Boolean(content) && (isVirtualized || (showLineNumbers && lineCount > 0));

  const baseHighlightedLines = useMemo(() => {
    if (!renderAsLineRows || baseHighlightedHtml === null) return null;
    return splitHighlightedHtmlByLines(baseHighlightedHtml);
  }, [baseHighlightedHtml, renderAsLineRows]);

  const highlightedBlockHtml = useMemo(() => {
    if (renderAsLineRows || baseHighlightedHtml === null) return null;
    if (!hasFindQuery) return baseHighlightedHtml;
    return injectMatchesIntoHighlightedHtml(baseHighlightedHtml, findQuery, activeMatchIndex, caseSensitive);
  }, [activeMatchIndex, baseHighlightedHtml, caseSensitive, findQuery, hasFindQuery, renderAsLineRows]);

  const lineMatchIndex = useMemo(() => {
    if (!renderAsLineRows || !hasFindQuery || rawLines.length === 0) return null;
    return buildTextLineMatchIndex(rawLines, findTextMatchRanges(content, findQuery, caseSensitive));
  }, [caseSensitive, content, findQuery, hasFindQuery, rawLines, renderAsLineRows]);

  const maxLineCols = useMemo(
    () => (isVirtualized && !wrap ? estimateMaxLineColumns(rawLines) : 0),
    [isVirtualized, rawLines, wrap],
  );

  const virtualizer = useVirtualizer({
    count: isVirtualized ? rawLines.length : 0,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => TEXT_PREVIEW_FIXED_LINE_HEIGHT_PX,
    initialRect: { width: 800, height: 600 },
    measureElement: wrap
      ? (element) => element.getBoundingClientRect().height
      : undefined,
    overscan: TEXT_PREVIEW_VIRTUAL_OVERSCAN,
    useFlushSync: false,
  });

  useEffect(() => {
    if (isVirtualized) {
      virtualizer.measure();
    }
  }, [content, isVirtualized, showLineNumbers, virtualizer, wrap]);

  useEffect(() => {
    if (!hasFindQuery) return;
    if (isVirtualized) {
      const targetLine = lineMatchIndex?.matchLines[activeMatchIndex];
      if (targetLine !== undefined) {
        virtualizer.scrollToIndex(targetLine, { align: 'center' });
        const frame = requestAnimationFrame(() => {
          containerRef.current
            ?.querySelector<HTMLElement>('[data-preview-match="active"]')
            ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        });
        return () => cancelAnimationFrame(frame);
      }
      return;
    }
    const activeMark = containerRef.current?.querySelector<HTMLElement>('[data-preview-match="active"]');
    activeMark?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, [activeMatchIndex, caseSensitive, findQuery, hasFindQuery, isVirtualized, lineMatchIndex, virtualizer]);

  const gutterDigits = Math.max(2, String(Math.max(1, lineCount)).length);
  const topPaddingClass = showFind ? 'pt-11' : 'pt-2';
  const gutterWidthStyle = showLineNumbers
    ? ({ '--preview-gutter-width': `calc(${gutterDigits}ch + 1.5rem)` } as React.CSSProperties)
    : undefined;

  const renderLineRow = (
    index: number,
    virtualRow?: { readonly index: number; readonly start: number; readonly size: number },
  ): React.ReactNode => {
    const segments = lineMatchIndex?.segmentsByLine.get(index);
    const isHighlighted = baseHighlightedLines !== null;
    const baseLineHtml = isHighlighted ? (baseHighlightedLines[index] ?? '') : null;
    const lineHtml = baseLineHtml !== null
      ? (segments ? injectLineMatchesIntoHighlightedHtml(baseLineHtml, segments, activeMatchIndex) : baseLineHtml)
      : null;

    return (
      <div
        key={index}
        ref={virtualRow && wrap ? virtualizer.measureElement : undefined}
        data-index={virtualRow ? virtualRow.index : undefined}
        style={virtualRow ? {
          position: 'absolute',
          top: 0,
          left: 0,
          transform: `translateY(${virtualRow.start}px)`,
          height: wrap ? undefined : `${virtualRow.size}px`,
          width: wrap ? '100%' : undefined,
        } : undefined}
        className={cn(
          'flex [contain:layout_style]',
          virtualRow ? (wrap ? 'w-full' : 'w-max min-w-full') : 'w-full',
        )}
      >
        {showLineNumbers && (
          <span
            data-slot="sftp-preview-line-number"
            aria-hidden="true"
            className="w-[var(--preview-gutter-width)] shrink-0 select-none border-r border-app-border/50 px-3 text-right text-[12px] leading-6 text-muted-foreground/60 tabular-nums"
          >
            {index + 1}
          </span>
        )}
        {lineHtml !== null ? (
          <code
            className={cn(
              'sftp-source-code min-h-6 flex-1 px-3',
              wrap ? 'min-w-0 whitespace-pre-wrap break-words' : 'whitespace-pre',
            )}
            data-language={language}
            data-highlighted="true"
            // The worker returns only escaped highlight.js markup, never raw file HTML.
            dangerouslySetInnerHTML={{ __html: lineHtml }}
          />
        ) : (
          <code
            className={cn(
              'sftp-source-code min-h-6 flex-1 px-3',
              wrap ? 'min-w-0 whitespace-pre-wrap break-words' : 'whitespace-pre',
            )}
            data-language={language}
            data-highlighted="false"
          >
            {renderPlainLineMatches(rawLines[index] ?? '', segments, activeMatchIndex)}
          </code>
        )}
      </div>
    );
  };

  return (
    <SftpPreviewScrollArea viewportRef={viewportRef} className="bg-app-surface" horizontal={!wrap}>
      <div ref={containerRef} className={cn('flex min-h-full', !wrap && 'w-max min-w-full')}>
        {renderAsLineRows ? (
          <div
            data-slot={showLineNumbers ? 'sftp-preview-line-numbers' : 'sftp-preview-lines'}
            data-virtualized={isVirtualized ? 'true' : undefined}
            style={gutterWidthStyle}
            className={cn(
              'min-h-full flex-1 pb-4 font-mono text-[13px] leading-6 text-foreground selection:bg-primary/20',
              topPaddingClass,
              wrap ? 'w-full min-w-0' : 'w-max min-w-full',
            )}
          >
            {isVirtualized ? (
              <div
                className="relative w-full"
                style={{
                  height: `${virtualizer.getTotalSize()}px`,
                  minWidth: !wrap && maxLineCols > 0
                    ? `calc(${maxLineCols}ch + ${showLineNumbers ? 'var(--preview-gutter-width) + ' : ''}2rem)`
                    : undefined,
                }}
              >
                {virtualizer.getVirtualItems().map((virtualRow) => renderLineRow(virtualRow.index, virtualRow))}
              </div>
            ) : (
              rawLines.map((_, index) => renderLineRow(index))
            )}
          </div>
        ) : (
          <pre
            className={cn(
              'min-h-full flex-1 px-3 pb-4 font-mono text-[13px] leading-6 text-foreground selection:bg-primary/20',
              topPaddingClass,
              wrap ? 'whitespace-pre-wrap break-words' : 'w-max min-w-full whitespace-pre',
            )}
          >
            {highlightedBlockHtml !== null ? (
              // The worker returns only escaped highlight.js markup, never raw file HTML.
              <code className="sftp-source-code" data-language={language} data-highlighted="true" dangerouslySetInnerHTML={{ __html: highlightedBlockHtml }} />
            ) : (
              <code className="sftp-source-code" data-language={language} data-highlighted="false">
                {content
                  ? (hasFindQuery ? renderHighlightedMatches(content, findQuery, activeMatchIndex, caseSensitive) : content)
                  : t('sftp.preview.emptyFile')}
              </code>
            )}
          </pre>
        )}
      </div>
    </SftpPreviewScrollArea>
  );
}

function useTextPreviewControls(
  content: string,
  enabled = true,
  preferences?: TextPreviewPreferences,
) {
  const [localWrap, setLocalWrap] = useState(false);
  const [localShowLineNumbers, setLocalShowLineNumbers] = useState(true);
  const [showFind, setShowFind] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);

  const wrap = preferences ? preferences.wrap : localWrap;
  const setWrap = (updater: boolean | ((value: boolean) => boolean)) => {
    const next = typeof updater === 'function' ? updater(wrap) : updater;
    if (preferences) preferences.onWrapChange(next);
    else setLocalWrap(next);
  };

  const showLineNumbers = preferences ? preferences.showLineNumbers : localShowLineNumbers;
  const setShowLineNumbers = (updater: boolean | ((value: boolean) => boolean)) => {
    const next = typeof updater === 'function' ? updater(showLineNumbers) : updater;
    if (preferences) preferences.onShowLineNumbersChange(next);
    else setLocalShowLineNumbers(next);
  };

  const hasPreferencesRef = useRef(Boolean(preferences));
  hasPreferencesRef.current = Boolean(preferences);

  useEffect(() => {
    if (!hasPreferencesRef.current) {
      setLocalWrap(false);
    }
    setShowFind(false);
    setFindQuery('');
    setActiveMatchIndex(0);
  }, [content]);

  const matchCount = useMemo(
    () => countTextMatches(content, findQuery, caseSensitive),
    [caseSensitive, content, findQuery],
  );
  const safeActiveMatchIndex = matchCount > 0 ? Math.min(activeMatchIndex, matchCount - 1) : 0;

  useEffect(() => {
    if (!enabled) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setShowFind(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [enabled]);

  return {
    wrap,
    setWrap,
    showLineNumbers,
    setShowLineNumbers,
    showFind,
    setShowFind,
    findQuery,
    caseSensitive,
    toggleCaseSensitive: () => {
      setCaseSensitive((value) => !value);
      setActiveMatchIndex(0);
    },
    setFindQuery: (next: string) => {
      setFindQuery(next);
      setActiveMatchIndex(0);
    },
    matchCount,
    activeMatchIndex: safeActiveMatchIndex,
    findInputRef,
    goPreviousMatch: () => {
      if (matchCount === 0) return;
      setActiveMatchIndex((index) => (Math.min(index, matchCount - 1) - 1 + matchCount) % matchCount);
    },
    goNextMatch: () => {
      if (matchCount === 0) return;
      setActiveMatchIndex((index) => (Math.min(index, matchCount - 1) + 1) % matchCount);
    },
    closeFind: () => {
      setShowFind(false);
      setFindQuery('');
      setActiveMatchIndex(0);
    },
  };
}

export interface PlainTextPreviewToolbarContext {
  readonly content: string;
  readonly lineCount: number;
  readonly languageLabel?: string;
  readonly wrap: boolean;
  readonly onToggleWrap: () => void;
  readonly showLineNumbers: boolean;
  readonly onToggleLineNumbers: () => void;
  readonly showFind: boolean;
  readonly onToggleFind: () => void;
  readonly canFormatJson: boolean;
  readonly formatJson: boolean;
  readonly onToggleFormatJson: () => void;
}

export const PlainTextPreview: React.FC<{
  content: string;
  fileName?: string;
  active?: boolean;
  preferences?: TextPreviewPreferences;
  extraActions?: React.ReactNode;
  renderToolbar?: (context: PlainTextPreviewToolbarContext) => React.ReactNode;
}> = ({
  content,
  fileName,
  active = true,
  preferences,
  extraActions,
  renderToolbar,
}) => {
  const isJsonFile = fileName?.trim().toLowerCase().endsWith('.json') ?? false;
  const formattedJson = useMemo(
    () => (isJsonFile ? formatPrettyJson(content) : null),
    [content, isJsonFile],
  );
  const [useFormattedJson, setUseFormattedJson] = useState(false);

  useEffect(() => {
    setUseFormattedJson(false);
  }, [content, fileName]);

  const effectiveContent = useFormattedJson && formattedJson !== null ? formattedJson : content;
  const lineCount = useMemo(() => countTextLines(effectiveContent), [effectiveContent]);
  const languageLabel = useMemo(() => getSftpCodeLanguageLabel(fileName), [fileName]);
  const controls = useTextPreviewControls(effectiveContent, active, preferences);

  const toolbarContext: PlainTextPreviewToolbarContext = {
    content: effectiveContent,
    lineCount,
    languageLabel,
    wrap: controls.wrap,
    onToggleWrap: () => controls.setWrap((value) => !value),
    showLineNumbers: controls.showLineNumbers,
    onToggleLineNumbers: () => controls.setShowLineNumbers((value) => !value),
    showFind: controls.showFind,
    onToggleFind: () => {
      if (controls.showFind) controls.closeFind();
      else controls.setShowFind(true);
    },
    canFormatJson: formattedJson !== null,
    formatJson: useFormattedJson,
    onToggleFormatJson: () => setUseFormattedJson((value) => !value),
  };

  return (
    <>
      {renderToolbar ? renderToolbar(toolbarContext) : (
        <SftpPreviewToolbar size="sm">
          <TextPreviewSummary lineCount={lineCount} languageLabel={languageLabel} />
          <div className="flex shrink-0 items-center gap-1">
            <TextPreviewActions
              content={effectiveContent}
              wrap={controls.wrap}
              onToggleWrap={toolbarContext.onToggleWrap}
              showLineNumbers={controls.showLineNumbers}
              onToggleLineNumbers={toolbarContext.onToggleLineNumbers}
              showFind={controls.showFind}
              onToggleFind={toolbarContext.onToggleFind}
              canFormatJson={toolbarContext.canFormatJson}
              formatJson={toolbarContext.formatJson}
              onToggleFormatJson={toolbarContext.onToggleFormatJson}
            />
            {extraActions}
          </div>
        </SftpPreviewToolbar>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {controls.showFind && (
          <TextPreviewFindBar
            query={controls.findQuery}
            caseSensitive={controls.caseSensitive}
            matchCount={controls.matchCount}
            activeMatchIndex={controls.activeMatchIndex}
            inputRef={controls.findInputRef}
            onQueryChange={controls.setFindQuery}
            onToggleCaseSensitive={controls.toggleCaseSensitive}
            onPrevious={controls.goPreviousMatch}
            onNext={controls.goNextMatch}
            onClose={controls.closeFind}
          />
        )}
        <TextPreviewBody
          content={effectiveContent}
          lineCount={lineCount}
          fileName={fileName}
          wrap={controls.wrap}
          showLineNumbers={controls.showLineNumbers}
          showFind={controls.showFind}
          findQuery={controls.showFind ? controls.findQuery : ''}
          caseSensitive={controls.caseSensitive}
          activeMatchIndex={controls.activeMatchIndex}
        />
      </div>
    </>
  );
};

export interface PreviewTabsSourceRenderContext {
  readonly content: string;
  readonly wrap: boolean;
  readonly showLineNumbers: boolean;
  readonly active: boolean;
  readonly findOpen: boolean;
  readonly onFindOpenChange: (open: boolean) => void;
}

export type PreviewTabsViewMode = 'preview' | 'source';

const PreviewTabs: React.FC<{
  preview: React.ReactNode;
  source: string;
  sourceFileName?: string;
  summary?: React.ReactNode;
  sourceStatus?: React.ReactNode;
  previewActions?: React.ReactNode;
  sourceExtraActions?: React.ReactNode;
  trailingActions?: React.ReactNode;
  renderSource?: (context: PreviewTabsSourceRenderContext) => React.ReactNode;
  active?: boolean;
  preferences?: TextPreviewPreferences;
  viewMode?: PreviewTabsViewMode;
  onViewModeChange?: (mode: PreviewTabsViewMode) => void;
  hideToolbar?: boolean;
  findOpen?: boolean;
  onFindOpenChange?: (open: boolean) => void;
}> = ({
  preview,
  source,
  sourceFileName,
  summary,
  sourceStatus,
  previewActions,
  sourceExtraActions,
  trailingActions,
  renderSource,
  active = true,
  preferences,
  viewMode: controlledViewMode,
  onViewModeChange,
  hideToolbar = false,
  findOpen: controlledFindOpen,
  onFindOpenChange,
}) => {
  const { t } = useI18n();
  const [internalViewMode, setInternalViewMode] = useState<PreviewTabsViewMode>('preview');
  const activeViewMode = controlledViewMode ?? internalViewMode;
  const showSource = activeViewMode === 'source';
  const [internalCustomFindOpen, setInternalCustomFindOpen] = useState(false);
  const lineCount = useMemo(() => countTextLines(source), [source]);
  const languageLabel = useMemo(() => getSftpCodeLanguageLabel(sourceFileName), [sourceFileName]);
  const controls = useTextPreviewControls(source, showSource && active && !renderSource, preferences);
  const customFindOpen = controlledFindOpen ?? internalCustomFindOpen;
  const setCustomFindOpen = React.useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(customFindOpen) : next;
    if (controlledFindOpen === undefined) {
      setInternalCustomFindOpen(resolved);
    }
    onFindOpenChange?.(resolved);
  }, [controlledFindOpen, customFindOpen, onFindOpenChange]);

  useEffect(() => {
    if (controlledFindOpen === undefined || renderSource) return;
    if (controlledFindOpen && !controls.showFind) {
      controls.setShowFind(true);
    } else if (!controlledFindOpen && controls.showFind) {
      controls.closeFind();
    }
  }, [controlledFindOpen, controls, renderSource]);

  const effectiveFindOpen = renderSource ? customFindOpen : controls.showFind;
  const handleCloseBuiltInFind = React.useCallback(() => {
    controls.closeFind();
    onFindOpenChange?.(false);
  }, [controls, onFindOpenChange]);

  return (
    <Tabs
      value={activeViewMode}
      onValueChange={(value) => {
        const nextMode: PreviewTabsViewMode = value === 'source' ? 'source' : 'preview';
        if (controlledViewMode === undefined) {
          setInternalViewMode(nextMode);
        }
        onViewModeChange?.(nextMode);
        controls.closeFind();
        setCustomFindOpen(false);
      }}
      className="min-h-0 flex-1 gap-0"
    >
      {!hideToolbar && (
        <SftpPreviewToolbar wrap={Boolean(trailingActions)}>
          <TabsList className="h-6 shrink-0 gap-0.5 rounded-md bg-muted/80 p-0.5 group-data-horizontal/tabs:h-6 dark:bg-muted/50">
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
          {showSource ? (
            <div className="flex min-w-0 items-center gap-2">
              <div className={cn('flex min-w-0 items-center gap-1.5', trailingActions && 'hidden @min-md/preview:flex')}>
                <TextPreviewSummary lineCount={lineCount} languageLabel={languageLabel} />
                {sourceStatus}
              </div>
              {sourceExtraActions}
              <div className="flex shrink-0 items-center gap-1">
                <TextPreviewActions
                  content={source}
                  wrap={controls.wrap}
                  onToggleWrap={() => controls.setWrap((value) => !value)}
                  showLineNumbers={controls.showLineNumbers}
                  onToggleLineNumbers={() => controls.setShowLineNumbers((value) => !value)}
                  showFind={effectiveFindOpen}
                  onToggleFind={() => {
                    if (renderSource) {
                      setCustomFindOpen((value) => !value);
                    } else if (controls.showFind) {
                      handleCloseBuiltInFind();
                    } else {
                      controls.setShowFind(true);
                      onFindOpenChange?.(true);
                    }
                  }}
                />
                {trailingActions}
              </div>
            </div>
          ) : (
            <div className="flex min-w-0 items-center gap-2">
              {summary && <span className="min-w-0 truncate">{summary}</span>}
              {(previewActions || trailingActions) && (
                <div className="flex shrink-0 items-center gap-1">
                  {previewActions}
                  {trailingActions}
                </div>
              )}
            </div>
          )}
        </SftpPreviewToolbar>
      )}
      <TabsContent value="preview" className="min-h-0 flex flex-1 flex-col">{preview}</TabsContent>
      <TabsContent value="source" className="relative min-h-0 flex flex-1 flex-col">
        {renderSource ? (
          renderSource({
            content: source,
            wrap: controls.wrap,
            showLineNumbers: controls.showLineNumbers,
            active: showSource && active,
            findOpen: customFindOpen,
            onFindOpenChange: setCustomFindOpen,
          })
        ) : (
          <>
            {controls.showFind && (
              <TextPreviewFindBar
                query={controls.findQuery}
                caseSensitive={controls.caseSensitive}
                matchCount={controls.matchCount}
                activeMatchIndex={controls.activeMatchIndex}
                inputRef={controls.findInputRef}
                onQueryChange={controls.setFindQuery}
                onToggleCaseSensitive={controls.toggleCaseSensitive}
                onPrevious={controls.goPreviousMatch}
                onNext={controls.goNextMatch}
                onClose={handleCloseBuiltInFind}
              />
            )}
            <TextPreviewBody
              content={source}
              lineCount={lineCount}
              fileName={sourceFileName}
              wrap={controls.wrap}
              showLineNumbers={controls.showLineNumbers}
              showFind={controls.showFind}
              findQuery={controls.showFind ? controls.findQuery : ''}
              caseSensitive={controls.caseSensitive}
              activeMatchIndex={controls.activeMatchIndex}
            />
          </>
        )}
      </TabsContent>
    </Tabs>
  );
};

const MarkdownCodeBlock: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { t } = useI18n();
  const codeElement = React.isValidElement<{ className?: string; children?: React.ReactNode }>(children)
    ? children
    : null;
  const className = codeElement?.props.className ?? '';
  const langMatch = /language-([a-zA-Z0-9_+-]+)/.exec(className);
  const rawLang = langMatch?.[1]?.toLowerCase();
  const rawText = typeof codeElement?.props.children === 'string'
    ? codeElement.props.children.replace(/\n$/, '')
    : Array.isArray(codeElement?.props.children)
      ? codeElement.props.children.join('').replace(/\n$/, '')
      : '';
  const syntheticFileName = rawLang ? `snippet.${rawLang}` : undefined;
  const cachedHighlightedHtml = getCachedSftpCodeHighlight(rawText, syntheticFileName);
  const [highlighted, setHighlighted] = useState<{ text: string; lang?: string; html: string | null }>();

  useEffect(() => {
    if (!syntheticFileName || !rawText || cachedHighlightedHtml !== null) return undefined;
    const controller = new AbortController();
    void highlightSftpCode(rawText, syntheticFileName, controller.signal).then((html) => {
      if (!controller.signal.aborted) setHighlighted({ text: rawText, lang: rawLang, html });
    });
    return () => controller.abort();
  }, [cachedHighlightedHtml, rawLang, rawText, syntheticFileName]);

  const highlightedHtml = cachedHighlightedHtml
    ?? (highlighted?.text === rawText && highlighted.lang === rawLang ? highlighted.html : null);

  return (
    <div className="group/md-code relative">
      {rawText && (
        <div className="absolute top-1.5 right-1.5 z-10 opacity-0 transition-opacity group-hover/md-code:opacity-100 focus-within:opacity-100">
          <CopyButton text={rawText} label={t('sftp.preview.copyContent')} iconOnly size="icon-xs" />
        </div>
      )}
      <pre className="overflow-x-auto rounded-lg border bg-muted/50 p-4 font-mono text-xs leading-5 [&_code]:bg-transparent [&_code]:p-0">
        {highlightedHtml !== null ? (
          <code className="sftp-source-code" data-language={rawLang} data-highlighted="true" dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
        ) : (
          children
        )}
      </pre>
    </div>
  );
};

const MARKDOWN_PREVIEW_PLUGINS = [remarkGfm, remarkAutolinkBoundaries];

export const MarkdownPreview: React.FC<{
  content: string;
  fileName?: string;
  active?: boolean;
  preferences?: TextPreviewPreferences;
  summary?: React.ReactNode;
  sourceStatus?: React.ReactNode;
  sourceExtraActions?: React.ReactNode;
  trailingActions?: React.ReactNode;
  renderSource?: (context: PreviewTabsSourceRenderContext) => React.ReactNode;
  viewMode?: PreviewTabsViewMode;
  onViewModeChange?: (mode: PreviewTabsViewMode) => void;
  hideToolbar?: boolean;
  findOpen?: boolean;
  onFindOpenChange?: (open: boolean) => void;
}> = ({
  content,
  fileName,
  active = true,
  preferences,
  summary,
  sourceStatus,
  sourceExtraActions,
  trailingActions,
  renderSource,
  viewMode,
  onViewModeChange,
  hideToolbar = false,
  findOpen,
  onFindOpenChange,
}) => {
  const { t } = useI18n();
  const rendered = (
    <SftpPreviewScrollArea>
      <SftpPreviewPage className="gap-4 text-sm leading-6 wrap-anywhere">
        <Markdown
          remarkPlugins={MARKDOWN_PREVIEW_PLUGINS}
          skipHtml
          components={{
            a: ({ children, href }) => <a href={href} target="_blank" rel="noreferrer" className="font-medium underline underline-offset-4">{children}</a>,
            blockquote: ({ children }) => <blockquote className="border-l-2 pl-4 text-muted-foreground">{children}</blockquote>,
            code: ({ children, className }) => <code className={cn('rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]', className)}>{children}</code>,
            h1: ({ children }) => <h1 className="text-2xl font-semibold tracking-tight @min-xl/preview:text-3xl">{children}</h1>,
            h2: ({ children }) => <h2 className="mt-3 text-xl font-semibold tracking-tight">{children}</h2>,
            h3: ({ children }) => <h3 className="mt-1 text-base font-semibold">{children}</h3>,
            hr: () => <Separator />,
            img: ({ alt }) => <span className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">{t('sftp.preview.markdown.image', { name: alt || 'image' })}</span>,
            ol: ({ children }) => <ol className="flex list-decimal flex-col gap-1 pl-6">{children}</ol>,
            p: ({ children }) => <p>{children}</p>,
            pre: ({ children }) => <MarkdownCodeBlock>{children}</MarkdownCodeBlock>,
            table: ({ children }) => (
              <div
                data-slot="sftp-markdown-table"
                className="sftp-markdown-table-wrap min-w-0 max-w-full overflow-x-auto overscroll-x-contain rounded-lg border border-app-border"
              >
                <table className="sftp-markdown-table">{children}</table>
              </div>
            ),
            td: ({ children, style, align }) => <td style={style} align={align}>{children}</td>,
            th: ({ children, style, align }) => <th style={style} align={align}>{children}</th>,
            ul: ({ children }) => <ul className="flex list-disc flex-col gap-1 pl-6">{children}</ul>,
          }}
        >
          {content}
        </Markdown>
      </SftpPreviewPage>
    </SftpPreviewScrollArea>
  );
  return (
    <PreviewTabs
      preview={rendered}
      source={content}
      sourceFileName={fileName}
      summary={summary}
      sourceStatus={sourceStatus}
      previewActions={<CopyButton key={content} text={content} label={t('sftp.preview.copyContent')} iconOnly size="icon-xs" className="[&_svg]:size-3.5" />}
      sourceExtraActions={sourceExtraActions}
      trailingActions={trailingActions}
      renderSource={renderSource}
      active={active}
      preferences={preferences}
      viewMode={viewMode}
      onViewModeChange={onViewModeChange}
      hideToolbar={hideToolbar}
      findOpen={findOpen}
      onFindOpenChange={onFindOpenChange}
    />
  );
};

const DataTableCellValue: React.FC<{ value: string | undefined }> = ({ value }) => {
  const text = value ?? '';
  if (text.length <= 24) {
    return <>{text}</>;
  }
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="block truncate" />}>
        {text}
      </TooltipTrigger>
      <TooltipContent className="max-w-md whitespace-pre-wrap break-all font-mono text-xs">
        {text}
      </TooltipContent>
    </Tooltip>
  );
};

const DataTable: React.FC<{ data: TabularPreview }> = ({ data }) => {
  const { t } = useI18n();
  return (
    <SftpPreviewScrollArea className="bg-app-surface" horizontal>
      <SftpPreviewTable className="min-w-max">
        <TableHeader>
          <TableRow>
            <TableHead className="sticky left-0 z-20 w-12 bg-app-bg text-right text-muted-foreground">#</TableHead>
            {data.columns.map((column, index) => <TableHead key={`${column}-${index}`}>{column}</TableHead>)}
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.rows.map((row, rowIndex) => (
            <TableRow key={rowIndex} className="even:bg-muted/25">
              <TableCell className="sticky left-0 z-10 bg-app-surface text-right font-mono text-muted-foreground tabular-nums">
                {rowIndex + 1}
              </TableCell>
              {data.columns.map((_, columnIndex) => (
                <TableCell key={columnIndex} className="max-w-80 truncate font-mono">
                  <DataTableCellValue value={row[columnIndex]} />
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </SftpPreviewTable>
      {data.omittedRows && <p className="p-3 text-xs text-muted-foreground">{t('sftp.preview.table.truncated')}</p>}
    </SftpPreviewScrollArea>
  );
};

export const StructuredDataPreview: React.FC<{
  content: string;
  extension: string;
  fileName?: string;
  active?: boolean;
  preferences?: TextPreviewPreferences;
  viewMode?: PreviewTabsViewMode;
  onViewModeChange?: (mode: PreviewTabsViewMode) => void;
  hideToolbar?: boolean;
  findOpen?: boolean;
  onFindOpenChange?: (open: boolean) => void;
}> = ({
  content,
  extension,
  fileName,
  active = true,
  preferences,
  viewMode,
  onViewModeChange,
  hideToolbar = false,
  findOpen,
  onFindOpenChange,
}) => {
  const { t } = useI18n();
  const data = useMemo(() => {
    if (extension === 'csv') return parseDelimitedTable(content, ',');
    if (extension === 'tsv') return parseDelimitedTable(content, '\t');
    return undefined;
  }, [content, extension]);
  if (!data) return <PlainTextPreview content={content} fileName={fileName} active={active} preferences={preferences} />;
  return (
    <PreviewTabs
      preview={<DataTable data={data} />}
      source={content}
      sourceFileName={fileName}
      summary={t('sftp.preview.table.summary', { rows: data.rows.length, columns: data.columns.length })}
      active={active}
      preferences={preferences}
      viewMode={viewMode}
      onViewModeChange={onViewModeChange}
      hideToolbar={hideToolbar}
      findOpen={findOpen}
      onFindOpenChange={onFindOpenChange}
    />
  );
};

export const ArchivePreview: React.FC<{ content: string | Uint8Array; extension: string; fallback: React.ReactNode }> = ({ content, extension, fallback }) => {
  const { t } = useI18n();
  const [filterQuery, setFilterQuery] = useState('');
  const canUseWorker = typeof Worker !== 'undefined';
  const syncEntries = useMemo(() => {
    if (canUseWorker) return undefined;
    try {
      return parseArchiveEntries(content, extension);
    } catch {
      return undefined;
    }
  }, [canUseWorker, content, extension]);
  const [asyncState, setAsyncState] = useState<{
    content: string | Uint8Array;
    extension: string;
    entries: ArchivePreviewEntry[] | undefined;
  }>();

  useEffect(() => {
    setFilterQuery('');
  }, [content, extension]);

  useEffect(() => {
    if (!canUseWorker) return undefined;
    const controller = new AbortController();
    void parseArchiveEntriesAsync(content, extension, controller.signal).then((parsed) => {
      if (!controller.signal.aborted) {
        setAsyncState({ content, extension, entries: parsed });
      }
    });
    return () => controller.abort();
  }, [canUseWorker, content, extension]);

  const asyncReady = asyncState?.content === content && asyncState.extension === extension;
  if (canUseWorker && !asyncReady) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-xs text-muted-foreground" role="status">
        <span className="flex items-center gap-1">
          <Spinner aria-hidden="true" />
          {t('common.loading')}
        </span>
      </div>
    );
  }
  const entries = canUseWorker ? asyncState?.entries : syncEntries;
  if (!entries) return <>{fallback}</>;

  const normalizedQuery = filterQuery.trim().toLowerCase();
  const filteredEntries = normalizedQuery
    ? entries.filter((entry) => entry.name.toLowerCase().includes(normalizedQuery))
    : entries;
  const totalUncompressedBytes = entries.reduce((sum, entry) => sum + (entry.isDirectory ? 0 : entry.size), 0);

  return (
    <>
      <SftpPreviewToolbar>
        <span className="min-w-0 truncate tabular-nums">
          {normalizedQuery
            ? t('sftp.preview.archive.filteredSummary', { matched: filteredEntries.length, total: entries.length })
            : `${t('sftp.preview.archive.summary', { count: entries.length })} · ${formatSize(totalUncompressedBytes)}`}
        </span>
        <InputGroup className="h-7 w-40 shrink-0 rounded-md bg-app-surface @min-xl/preview:w-56">
          <InputGroupAddon align="inline-start" className="py-0 pr-0 pl-2 [&_svg:not([class*='size-'])]:size-3.5">
            <SearchIcon aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            value={filterQuery}
            onChange={(event) => setFilterQuery(event.target.value)}
            placeholder={t('sftp.preview.archive.filterPlaceholder')}
            aria-label={t('sftp.preview.archive.filterPlaceholder')}
            className="h-7 px-1.5 py-0 text-xs [&::-webkit-search-cancel-button]:hidden"
          />
          {filterQuery && (
            <InputGroupAddon align="inline-end" className="py-0 pr-1 pl-0">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="size-5"
                onClick={() => setFilterQuery('')}
                aria-label={t('common.clear')}
              >
                <XIcon aria-hidden="true" />
              </Button>
            </InputGroupAddon>
          )}
        </InputGroup>
      </SftpPreviewToolbar>
      <SftpPreviewScrollArea className="bg-app-surface">
        {filteredEntries.length === 0 ? (
          <div className="flex min-h-full items-center justify-center p-6 text-xs text-muted-foreground">
            {t('sftp.preview.noMatches')}
          </div>
        ) : (
          <SftpPreviewTable className="table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead>{t('sftp.preview.archive.name')}</TableHead>
                <TableHead className="w-20 @min-xl/preview:w-32">{t('sftp.preview.archive.type')}</TableHead>
                <TableHead className="w-20 text-right @min-xl/preview:w-32">{t('sftp.preview.archive.size')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredEntries.map((entry, index) => {
                const EntryIcon = entry.isDirectory
                  ? FolderIcon
                  : getSftpPreviewDescriptor(entry.name, 'utf8').icon;
                return (
                  <TableRow key={`${entry.name}-${index}`} className="even:bg-muted/25">
                    <TableCell className="max-w-xl">
                      <span className="flex min-w-0 items-center gap-1">
                        <EntryIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="truncate">{entry.name}</span>
                      </span>
                    </TableCell>
                    <TableCell>{entry.isDirectory ? t('sftp.preview.archive.folder') : t('sftp.preview.archive.file')}</TableCell>
                    <TableCell className="text-right font-mono text-muted-foreground tabular-nums">{entry.isDirectory ? '—' : formatSize(entry.size)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </SftpPreviewTable>
        )}
      </SftpPreviewScrollArea>
    </>
  );
};

const SpreadsheetSheet: React.FC<{ sheet: SpreadsheetPreviewSheet }> = ({ sheet }) => (
  <DataTable data={{ columns: sheet.columns, rows: sheet.rows, omittedRows: sheet.omittedRows }} />
);

export const OfficeDocumentPreview: React.FC<{
  content: string | Uint8Array;
  extension: string;
  noticeActions?: React.ReactNode;
}> = ({ content, extension, noticeActions }) => {
  const { t } = useI18n();
  const canUseWorker = typeof Worker !== 'undefined' && extension !== 'doc';
  const syncPreview = useMemo(() => {
    if (canUseWorker) return undefined;
    try {
      return parseOfficePreview(content, extension);
    } catch {
      return undefined;
    }
  }, [canUseWorker, content, extension]);
  const [asyncState, setAsyncState] = useState<{
    content: string | Uint8Array;
    extension: string;
    preview: OfficePreview | undefined;
  }>();

  useEffect(() => {
    if (!canUseWorker) return undefined;
    const controller = new AbortController();
    void parseOfficePreviewAsync(content, extension, controller.signal).then((parsed) => {
      if (!controller.signal.aborted) {
        setAsyncState({ content, extension, preview: parsed });
      }
    });
    return () => controller.abort();
  }, [canUseWorker, content, extension]);

  const asyncReady = asyncState?.content === content && asyncState.extension === extension;
  if (canUseWorker && !asyncReady) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-xs text-muted-foreground" role="status">
        <span className="flex items-center gap-1">
          <Spinner aria-hidden="true" />
          {t('common.loading')}
        </span>
      </div>
    );
  }
  const preview = canUseWorker ? asyncState?.preview : syncPreview;
  if (!preview) {
    return (
      <SftpPreviewNotice
        title={t('sftp.preview.office.unavailableTitle')}
        description={t('sftp.preview.office.unavailableDescription')}
        actions={noticeActions}
      />
    );
  }
  if (preview.kind === 'document') {
    return (
      <SftpPreviewScrollArea>
        <SftpPreviewPage className="min-h-[34rem] gap-3 wrap-anywhere">
          {preview.blocks.map((block, index) => block.kind === 'heading'
            ? <h2 key={index} className="mt-3 text-lg font-semibold tracking-tight first:mt-0">{block.text}</h2>
            : <p key={index} className="whitespace-pre-wrap text-sm leading-6">{block.text}</p>)}
        </SftpPreviewPage>
      </SftpPreviewScrollArea>
    );
  }
  if (preview.kind === 'spreadsheet') {
    return (
      <Tabs defaultValue="0" className="min-h-0 flex-1 gap-0">
        <SftpPreviewToolbar>
          <TabsList variant="line" className="h-8 max-w-full justify-start overflow-x-auto p-0">
            {preview.sheets.map((sheet, index) => <TabsTrigger key={`${sheet.name}-${index}`} value={String(index)}>{sheet.name}</TabsTrigger>)}
          </TabsList>
        </SftpPreviewToolbar>
        {preview.sheets.map((sheet, index) => <TabsContent key={`${sheet.name}-${index}`} value={String(index)} className="min-h-0 flex flex-1 flex-col"><SpreadsheetSheet sheet={sheet} /></TabsContent>)}
      </Tabs>
    );
  }
  return (
    <SftpPreviewScrollArea>
      <div className={cn(
        'mx-auto grid gap-3 px-4 pt-2 pb-4 @min-xl/preview:px-8 @min-xl/preview:pb-8',
        preview.slides.length === 1 ? 'max-w-3xl' : 'max-w-6xl @min-3xl/preview:grid-cols-2',
      )}>
        {preview.slides.map((slide) => (
          <section key={slide.number} className="relative aspect-video overflow-hidden rounded-lg bg-app-surface p-4 shadow-card ring-1 ring-app-border/60 ring-inset @min-xl/preview:p-6">
            <Badge variant="secondary" className="absolute bottom-2 right-2">{slide.number}</Badge>
            <div className="flex h-full flex-col justify-center gap-3 overflow-hidden">
              {slide.lines.length > 0 ? slide.lines.map((line, index) => index === 0
                ? <h2 key={index} className="line-clamp-2 text-xl font-semibold tracking-tight">{line}</h2>
                : <p key={index} className="line-clamp-3 text-sm text-muted-foreground">{line}</p>)
                : <p className="text-sm text-muted-foreground">{t('sftp.preview.presentation.emptySlide')}</p>}
            </div>
          </section>
        ))}
      </div>
    </SftpPreviewScrollArea>
  );
};
