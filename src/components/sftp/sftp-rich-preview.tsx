import React, { useEffect, useMemo, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ChevronDownIcon,
  ChevronUpIcon,
  FileArchiveIcon,
  FolderIcon,
  ListOrderedIcon,
  SearchIcon,
  WrapTextIcon,
  XIcon,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Input } from '@/components/ui/input';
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
import { formatSize } from '@/lib/sftp/sftp-utils';
import { getSftpCodeLanguage, highlightSftpCode } from '@/lib/sftp/sftp-code-highlight';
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
import { SftpPreviewNotice, SftpPreviewPage, SftpPreviewScrollArea, SftpPreviewTable, SftpPreviewToolbar } from './sftp-preview-layout';

function TextPreviewLineCount({ content }: { content: string }) {
  const { t } = useI18n();
  const lineCount = useMemo(() => {
    if (!content) return 0;
    let count = 1;
    let index = content.indexOf('\n');
    while (index !== -1) {
      count += 1;
      index = content.indexOf('\n', index + 1);
    }
    return count;
  }, [content]);
  return <span className="min-w-0 truncate">{t('sftp.preview.lineCount', { count: lineCount })}</span>;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countTextMatches(content: string, query: string): number {
  if (!query) return 0;
  const pattern = new RegExp(escapeRegExp(query), 'gi');
  let count = 0;
  while (pattern.exec(content) !== null) {
    count += 1;
  }
  return count;
}

function renderHighlightedMatches(
  content: string,
  query: string,
  activeMatchIndex: number,
): React.ReactNode {
  if (!query) return content;
  const pattern = new RegExp(escapeRegExp(query), 'gi');
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let matchIndex = 0;
  let match = pattern.exec(content);
  while (match !== null) {
    const found = match.index;
    const matchedText = match[0];
    if (found > cursor) {
      nodes.push(content.slice(cursor, found));
    }
    const isActive = matchIndex === activeMatchIndex;
    nodes.push(
      <mark
        key={found}
        data-preview-match={isActive ? 'active' : 'match'}
        className={cn(
          'rounded-[2px] text-inherit',
          isActive ? 'bg-app-warning/75 ring-1 ring-app-warning' : 'bg-app-warning/30',
        )}
      >
        {matchedText}
      </mark>,
    );
    cursor = found + matchedText.length;
    matchIndex += 1;
    match = pattern.exec(content);
  }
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
}: {
  content: string;
  wrap: boolean;
  onToggleWrap: () => void;
  showLineNumbers: boolean;
  onToggleLineNumbers: () => void;
  showFind: boolean;
  onToggleFind: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="flex shrink-0 items-center gap-1">
      <Tooltip>
        <TooltipTrigger
          render={<Button variant="ghost" size="icon-sm" className={cn(showFind && 'text-primary')} aria-pressed={showFind} onClick={onToggleFind} />}
        >
          <SearchIcon />
          <span className="sr-only">{t('sftp.preview.findInFile')}</span>
        </TooltipTrigger>
        <TooltipContent>{t('sftp.preview.findInFile')}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className={cn(showLineNumbers && !wrap && 'text-primary')}
              aria-pressed={showLineNumbers && !wrap}
              disabled={wrap}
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
          render={<Button variant="ghost" size="icon-sm" className={cn(wrap && 'text-primary')} aria-pressed={wrap} onClick={onToggleWrap} />}
        >
          <WrapTextIcon />
          <span className="sr-only">{t('sftp.preview.toggleWrap')}</span>
        </TooltipTrigger>
        <TooltipContent>{t('sftp.preview.toggleWrap')}</TooltipContent>
      </Tooltip>
      <CopyButton key={content} text={content} label={t('sftp.preview.copyContent')} iconOnly size="icon-sm" />
    </div>
  );
}

function TextPreviewFindBar({
  query,
  matchCount,
  activeMatchIndex,
  inputRef,
  onQueryChange,
  onPrevious,
  onNext,
  onClose,
}: {
  query: string;
  matchCount: number;
  activeMatchIndex: number;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onQueryChange: (value: string) => void;
  onPrevious: () => void;
  onNext: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const hasQuery = query.length > 0;

  return (
    <div
      data-slot="sftp-preview-find-bar"
      className="flex shrink-0 items-center gap-1.5 border-b border-app-border/65 bg-app-surface px-4 py-1.5 @min-xl/preview:px-6"
    >
      <Input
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
        className="h-8 max-w-xs text-xs"
        autoFocus
      />
      {hasQuery && (
        <span data-slot="sftp-preview-find-count" className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {matchCount > 0 ? `${activeMatchIndex + 1}/${matchCount}` : t('sftp.preview.noMatches')}
        </span>
      )}
      <div className="flex items-center gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={matchCount === 0}
          onClick={onPrevious}
          aria-label={t('sftp.preview.previousMatch')}
        >
          <ChevronUpIcon aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={matchCount === 0}
          onClick={onNext}
          aria-label={t('sftp.preview.nextMatch')}
        >
          <ChevronDownIcon aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          aria-label={t('common.close')}
        >
          <XIcon aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

function TextPreviewBody({
  content,
  fileName,
  wrap,
  showLineNumbers = false,
  findQuery = '',
  activeMatchIndex = 0,
}: {
  content: string;
  fileName?: string;
  wrap: boolean;
  showLineNumbers?: boolean;
  findQuery?: string;
  activeMatchIndex?: number;
}) {
  const { t } = useI18n();
  const [highlighted, setHighlighted] = useState<{ content: string; fileName?: string; html: string | null }>();
  const containerRef = useRef<HTMLDivElement>(null);
  const language = getSftpCodeLanguage(fileName);
  const hasFindQuery = findQuery.length > 0;
  const highlightedHtml = !hasFindQuery && highlighted?.content === content && highlighted.fileName === fileName ? highlighted.html : null;
  const lineCount = useMemo(() => {
    if (!content) return 0;
    let count = 1;
    let index = content.indexOf('\n');
    while (index !== -1) {
      count += 1;
      index = content.indexOf('\n', index + 1);
    }
    return count;
  }, [content]);

  useEffect(() => {
    const controller = new AbortController();
    void highlightSftpCode(content, fileName, controller.signal).then((html) => {
      if (!controller.signal.aborted) setHighlighted({ content, fileName, html });
    });
    return () => controller.abort();
  }, [content, fileName]);

  useEffect(() => {
    if (!hasFindQuery) return;
    const activeMark = containerRef.current?.querySelector<HTMLElement>('[data-preview-match="active"]');
    activeMark?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, [activeMatchIndex, findQuery, hasFindQuery]);

  return (
    <SftpPreviewScrollArea className="bg-app-surface" horizontal={!wrap}>
      <div ref={containerRef} className={cn('flex min-h-full', !wrap && 'w-max min-w-full')}>
        {showLineNumbers && !wrap && lineCount > 0 && (
          <div
            data-slot="sftp-preview-line-numbers"
            aria-hidden="true"
            className="select-none border-r border-app-border/50 px-3 pt-2 pb-4 text-right font-mono text-[12px] leading-6 text-muted-foreground/60 tabular-nums"
          >
            {Array.from({ length: lineCount }, (_, index) => (
              <div key={index + 1}>{index + 1}</div>
            ))}
          </div>
        )}
        <pre
          className={cn(
            'min-h-full flex-1 px-4 pt-2 pb-4 font-mono text-[13px] leading-6 text-foreground selection:bg-primary/20 @min-xl/preview:px-6',
            wrap ? 'whitespace-pre-wrap break-words' : 'w-max min-w-full whitespace-pre',
          )}
        >
          {highlightedHtml !== null ? (
            // The worker returns only escaped highlight.js markup, never raw file HTML.
            <code className="sftp-source-code" data-language={language} data-highlighted="true" dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
          ) : (
            <code className="sftp-source-code" data-language={language} data-highlighted="false">
              {content
                ? (hasFindQuery ? renderHighlightedMatches(content, findQuery, activeMatchIndex) : content)
                : t('sftp.preview.emptyFile')}
            </code>
          )}
        </pre>
      </div>
    </SftpPreviewScrollArea>
  );
}

function useTextPreviewControls(content: string, enabled = true) {
  const [wrap, setWrap] = useState(false);
  const [showLineNumbers, setShowLineNumbers] = useState(false);
  const [showFind, setShowFind] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setWrap(false);
    setShowFind(false);
    setFindQuery('');
    setActiveMatchIndex(0);
  }, [content]);

  const matchCount = useMemo(() => countTextMatches(content, findQuery), [content, findQuery]);
  const safeActiveMatchIndex = matchCount > 0 ? Math.min(activeMatchIndex, matchCount - 1) : 0;

  useEffect(() => {
    if (!enabled) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setShowFind(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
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

export const PlainTextPreview: React.FC<{ content: string; fileName?: string; active?: boolean }> = ({
  content,
  fileName,
  active = true,
}) => {
  const controls = useTextPreviewControls(content, active);
  return (
    <>
      <SftpPreviewToolbar size="sm">
        <TextPreviewLineCount content={content} />
        <TextPreviewActions
          content={content}
          wrap={controls.wrap}
          onToggleWrap={() => controls.setWrap((value) => !value)}
          showLineNumbers={controls.showLineNumbers}
          onToggleLineNumbers={() => controls.setShowLineNumbers((value) => !value)}
          showFind={controls.showFind}
          onToggleFind={() => {
            if (controls.showFind) controls.closeFind();
            else controls.setShowFind(true);
          }}
        />
      </SftpPreviewToolbar>
      {controls.showFind && (
        <TextPreviewFindBar
          query={controls.findQuery}
          matchCount={controls.matchCount}
          activeMatchIndex={controls.activeMatchIndex}
          inputRef={controls.findInputRef}
          onQueryChange={controls.setFindQuery}
          onPrevious={controls.goPreviousMatch}
          onNext={controls.goNextMatch}
          onClose={controls.closeFind}
        />
      )}
      <TextPreviewBody
        content={content}
        fileName={fileName}
        wrap={controls.wrap}
        showLineNumbers={controls.showLineNumbers}
        findQuery={controls.showFind ? controls.findQuery : ''}
        activeMatchIndex={controls.activeMatchIndex}
      />
    </>
  );
};

const PreviewTabs: React.FC<{
  preview: React.ReactNode;
  source: string;
  sourceFileName?: string;
  summary?: React.ReactNode;
  active?: boolean;
}> = ({ preview, source, sourceFileName, summary, active = true }) => {
  const { t } = useI18n();
  const [showSource, setShowSource] = useState(false);
  const controls = useTextPreviewControls(source, showSource && active);
  return (
    <Tabs
      defaultValue="preview"
      onValueChange={(value) => {
        setShowSource(value === 'source');
        controls.setWrap(false);
        controls.closeFind();
      }}
      className="min-h-0 flex-1 gap-0"
    >
      <SftpPreviewToolbar>
        <TabsList className="shrink-0">
          <TabsTrigger value="preview">{t('sftp.preview.view.preview')}</TabsTrigger>
          <TabsTrigger value="source">{t('sftp.preview.view.source')}</TabsTrigger>
        </TabsList>
        {showSource ? (
          <div className="flex min-w-0 items-center gap-2">
            <TextPreviewLineCount content={source} />
            <TextPreviewActions
              content={source}
              wrap={controls.wrap}
              onToggleWrap={() => controls.setWrap((value) => !value)}
              showLineNumbers={controls.showLineNumbers}
              onToggleLineNumbers={() => controls.setShowLineNumbers((value) => !value)}
              showFind={controls.showFind}
              onToggleFind={() => {
                if (controls.showFind) controls.closeFind();
                else controls.setShowFind(true);
              }}
            />
          </div>
        ) : summary && <span className="min-w-0 truncate">{summary}</span>}
      </SftpPreviewToolbar>
      <TabsContent value="preview" className="min-h-0 flex flex-1 flex-col">{preview}</TabsContent>
      <TabsContent value="source" className="min-h-0 flex flex-1 flex-col">
        {controls.showFind && (
          <TextPreviewFindBar
            query={controls.findQuery}
            matchCount={controls.matchCount}
            activeMatchIndex={controls.activeMatchIndex}
            inputRef={controls.findInputRef}
            onQueryChange={controls.setFindQuery}
            onPrevious={controls.goPreviousMatch}
            onNext={controls.goNextMatch}
            onClose={controls.closeFind}
          />
        )}
        <TextPreviewBody
          content={source}
          fileName={sourceFileName}
          wrap={controls.wrap}
          showLineNumbers={controls.showLineNumbers}
          findQuery={controls.showFind ? controls.findQuery : ''}
          activeMatchIndex={controls.activeMatchIndex}
        />
      </TabsContent>
    </Tabs>
  );
};

export const MarkdownPreview: React.FC<{ content: string; fileName?: string; active?: boolean }> = ({
  content,
  fileName,
  active = true,
}) => {
  const { t } = useI18n();
  const rendered = (
    <SftpPreviewScrollArea>
      <SftpPreviewPage className="gap-4 text-sm leading-6 wrap-anywhere">
        <Markdown
          remarkPlugins={[remarkGfm]}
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
            pre: ({ children }) => <pre className="overflow-x-auto rounded-lg border bg-muted/50 p-4 font-mono text-xs leading-5 [&_code]:bg-transparent [&_code]:p-0">{children}</pre>,
            table: ({ children }) => <div className="overflow-x-auto rounded-lg border"><table className="w-full border-collapse text-left text-xs">{children}</table></div>,
            td: ({ children }) => <td className="border-t px-2 py-1.5 align-top">{children}</td>,
            th: ({ children }) => <th className="bg-muted px-2 py-1.5 font-medium">{children}</th>,
            ul: ({ children }) => <ul className="flex list-disc flex-col gap-1 pl-6">{children}</ul>,
          }}
        >
          {content}
        </Markdown>
      </SftpPreviewPage>
    </SftpPreviewScrollArea>
  );
  return <PreviewTabs preview={rendered} source={content} sourceFileName={fileName} active={active} />;
};

const DataTable: React.FC<{ data: TabularPreview }> = ({ data }) => {
  const { t } = useI18n();
  return (
    <SftpPreviewScrollArea className="bg-app-surface" horizontal>
      <SftpPreviewTable className="min-w-max">
        <TableHeader>
          <TableRow>
            <TableHead className="w-12 text-right text-muted-foreground">#</TableHead>
            {data.columns.map((column, index) => <TableHead key={`${column}-${index}`}>{column}</TableHead>)}
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.rows.map((row, rowIndex) => (
            <TableRow key={rowIndex} className="even:bg-muted/25">
              <TableCell className="text-right font-mono text-muted-foreground">{rowIndex + 1}</TableCell>
              {data.columns.map((_, columnIndex) => (
                <TableCell key={columnIndex} className="max-w-80 truncate font-mono">
                  {row[columnIndex]}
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

export const StructuredDataPreview: React.FC<{ content: string; extension: string; fileName?: string; active?: boolean }> = ({
  content,
  extension,
  fileName,
  active = true,
}) => {
  const { t } = useI18n();
  const data = useMemo(() => {
    if (extension === 'csv') return parseDelimitedTable(content, ',');
    if (extension === 'tsv') return parseDelimitedTable(content, '\t');
    return undefined;
  }, [content, extension]);
  if (!data) return <PlainTextPreview content={content} fileName={fileName} active={active} />;
  return (
    <PreviewTabs
      preview={<DataTable data={data} />}
      source={content}
      sourceFileName={fileName}
      summary={t('sftp.preview.table.summary', { rows: data.rows.length, columns: data.columns.length })}
      active={active}
    />
  );
};

export const ArchivePreview: React.FC<{ content: string; extension: string; fallback: React.ReactNode }> = ({ content, extension, fallback }) => {
  const { t } = useI18n();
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
    content: string;
    extension: string;
    entries: ArchivePreviewEntry[] | undefined;
  }>();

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
        {t('common.loading')}
      </div>
    );
  }
  const entries = canUseWorker ? asyncState?.entries : syncEntries;
  if (!entries) return <>{fallback}</>;
  return (
    <>
      <SftpPreviewToolbar>
        <span>{t('sftp.preview.archive.summary', { count: entries.length })}</span>
      </SftpPreviewToolbar>
      <SftpPreviewScrollArea className="bg-app-surface">
        <SftpPreviewTable className="table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead>{t('sftp.preview.archive.name')}</TableHead>
              <TableHead className="w-20 @min-xl/preview:w-32">{t('sftp.preview.archive.type')}</TableHead>
              <TableHead className="w-20 text-right @min-xl/preview:w-32">{t('sftp.preview.archive.size')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {entries.map((entry, index) => (
              <TableRow key={`${entry.name}-${index}`} className="even:bg-muted/25">
                <TableCell className="max-w-xl">
                  <span className="flex min-w-0 items-center gap-1">
                    {entry.isDirectory ? <FolderIcon className="size-4 shrink-0 text-muted-foreground" /> : <FileArchiveIcon className="size-4 shrink-0 text-muted-foreground" />}
                    <span className="truncate">{entry.name}</span>
                  </span>
                </TableCell>
                <TableCell>{entry.isDirectory ? t('sftp.preview.archive.folder') : t('sftp.preview.archive.file')}</TableCell>
                <TableCell className="text-right font-mono text-muted-foreground">{entry.isDirectory ? '—' : formatSize(entry.size)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </SftpPreviewTable>
      </SftpPreviewScrollArea>
    </>
  );
};

const SpreadsheetSheet: React.FC<{ sheet: SpreadsheetPreviewSheet }> = ({ sheet }) => (
  <DataTable data={{ columns: sheet.columns, rows: sheet.rows, omittedRows: sheet.omittedRows }} />
);

export const OfficeDocumentPreview: React.FC<{ content: string; extension: string }> = ({ content, extension }) => {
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
    content: string;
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
        {t('common.loading')}
      </div>
    );
  }
  const preview = canUseWorker ? asyncState?.preview : syncPreview;
  if (!preview) {
    return (
      <SftpPreviewNotice
        title={t('sftp.preview.office.unavailableTitle')}
        description={t('sftp.preview.office.unavailableDescription')}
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
