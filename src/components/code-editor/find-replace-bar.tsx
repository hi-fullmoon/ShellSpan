import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  findNext,
  findPrevious,
  getSearchQuery,
  replaceAll,
  replaceNext,
  SearchQuery,
  setSearchQuery,
} from '@codemirror/search';
import type { EditorView } from '@codemirror/view';
import {
  CaseSensitiveIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  RegexIcon,
  ReplaceAllIcon,
  ReplaceIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { cn } from '@/lib/utils';

export interface CodeEditorFindReplaceBarProps {
  readonly view: EditorView | null;
  readonly open: boolean;
  readonly showReplace: boolean;
  readonly readOnly: boolean;
  readonly docVersion: number;
  readonly onToggleReplace: () => void;
  readonly onClose: () => void;
}

const TOGGLE_ACTIVE_CLASS = 'bg-accent text-accent-foreground';

function computeSearchCounts(
  view: EditorView | null,
  query: SearchQuery,
): { readonly total: number; readonly active: number } {
  if (!view || !query.valid || !query.search) {
    return { total: 0, active: 0 };
  }
  const selection = view.state.selection.main;
  const cursor = query.getCursor(view.state.doc);
  let total = 0;
  let active = 0;
  let step = cursor.next();
  while (!step.done) {
    total += 1;
    if (
      active === 0
      && step.value.from === selection.from
      && step.value.to === selection.to
    ) {
      active = total;
    }
    if (total >= 10_000) break;
    step = cursor.next();
  }
  return { total, active };
}

export const CodeEditorFindReplaceBar: React.FC<CodeEditorFindReplaceBarProps> = ({
  view,
  open,
  showReplace,
  readOnly,
  docVersion,
  onToggleReplace,
  onClose,
}) => {
  const { t } = useI18n();
  const findInputRef = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  const [replace, setReplace] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regexp, setRegexp] = useState(false);
  const [counts, setCounts] = useState<{ readonly total: number; readonly active: number }>({
    total: 0,
    active: 0,
  });

  const syncQuery = useCallback(
    (next: { search: string; replace: string; caseSensitive: boolean; regexp: boolean }) => {
      if (!view) return;
      const query = new SearchQuery({
        search: next.search,
        replace: next.replace,
        caseSensitive: next.caseSensitive,
        regexp: next.regexp,
      });
      view.dispatch({ effects: setSearchQuery.of(query) });
      setCounts(computeSearchCounts(view, query));
    },
    [view],
  );

  useEffect(() => {
    if (!open || !view) return;
    const selection = view.state.selection.main;
    if (!selection.empty && selection.to - selection.from <= 200) {
      const selected = view.state.sliceDoc(selection.from, selection.to);
      if (!selected.includes('\n')) {
        setSearch(selected);
        syncQuery({ search: selected, replace, caseSensitive, regexp });
      }
    } else {
      const existing = getSearchQuery(view.state);
      if (existing.search && !search) {
        setSearch(existing.search);
      }
    }
    window.requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
    // Only seed selection when the bar opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, view]);

  useEffect(() => {
    if (!open || !view) return;
    syncQuery({ search, replace, caseSensitive, regexp });
  }, [caseSensitive, docVersion, open, regexp, replace, search, syncQuery, view]);

  useEffect(() => {
    if (open || !view) return;
    const existing = getSearchQuery(view.state);
    if (existing.search) {
      view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: '' })) });
    }
  }, [open, view]);

  const refreshCounts = useCallback(() => {
    if (!view) return;
    setCounts(computeSearchCounts(view, getSearchQuery(view.state)));
  }, [view]);

  const handleFindNext = useCallback(() => {
    if (!view || !search) return;
    findNext(view);
    refreshCounts();
  }, [refreshCounts, search, view]);

  const handleFindPrevious = useCallback(() => {
    if (!view || !search) return;
    findPrevious(view);
    refreshCounts();
  }, [refreshCounts, search, view]);

  const handleReplaceNext = useCallback(() => {
    if (!view || readOnly || !search) return;
    replaceNext(view);
    refreshCounts();
  }, [readOnly, refreshCounts, search, view]);

  const handleReplaceAll = useCallback(() => {
    if (!view || readOnly || !search) return;
    replaceAll(view);
    refreshCounts();
  }, [readOnly, refreshCounts, search, view]);

  const handleClose = useCallback(() => {
    onClose();
    view?.focus();
  }, [onClose, view]);

  if (!open) return null;

  const hasQuery = search.length > 0;
  const queryInvalid = regexp && hasQuery && !new SearchQuery({ search, regexp: true }).valid;
  const replaceVisible = showReplace && !readOnly;

  return (
    <div
      data-slot="code-editor-find-bar"
      className={cn(
        'absolute top-2 right-3 z-20 grid max-w-[calc(100%-1.5rem)] items-center gap-1 rounded-lg border border-app-border bg-app-surface/95 p-1 shadow-md backdrop-blur-sm',
        readOnly
          ? 'grid-cols-[minmax(0,1fr)_auto]'
          : 'grid-cols-[auto_minmax(0,1fr)_auto]',
      )}
    >
      {!readOnly && (
        <Tooltip>
          <TooltipTrigger
            render={(
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="[&_svg]:size-3.5"
                aria-label={t('editor.find.toggleReplace')}
                aria-expanded={replaceVisible}
                onClick={onToggleReplace}
              />
            )}
          >
            {replaceVisible
              ? <ChevronDownIcon aria-hidden="true" />
              : <ChevronRightIcon aria-hidden="true" />}
          </TooltipTrigger>
          <TooltipContent>{t('editor.find.toggleReplace')}</TooltipContent>
        </Tooltip>
      )}

      <InputGroup className="h-6 w-52 max-w-full min-w-0 rounded-md bg-app-bg/70 dark:bg-input/30">
          <InputGroupAddon align="inline-start" className="py-0 pr-0 pl-1.5 [&_svg:not([class*='size-'])]:size-3.5">
            <SearchIcon aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            ref={findInputRef}
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('sftp.preview.findPlaceholder')}
            aria-label={t('sftp.preview.findInFile')}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                handleClose();
              } else if (event.key === 'Enter') {
                event.preventDefault();
                if (event.shiftKey) handleFindPrevious();
                else handleFindNext();
              }
            }}
            className="h-6 px-1.5 py-0 text-xs [&::-webkit-search-cancel-button]:hidden"
          />
          {hasQuery && (
            <InputGroupAddon align="inline-end" className="py-0 pr-2 pl-0">
              <span
                data-slot="code-editor-find-count"
                className={cn(
                  'shrink-0 text-[11px] leading-none tabular-nums',
                  queryInvalid || counts.total === 0 ? 'text-destructive' : 'text-muted-foreground',
                )}
              >
                {queryInvalid
                  ? t('editor.find.invalidRegex')
                  : counts.total > 0
                    ? `${counts.active || 1}/${counts.total}`
                    : t('sftp.preview.noMatches')}
              </span>
            </InputGroupAddon>
          )}
        </InputGroup>

        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={(
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className={cn('[&_svg]:size-3.5', caseSensitive && TOGGLE_ACTIVE_CLASS)}
                  aria-pressed={caseSensitive}
                  aria-label={t('sftp.preview.matchCase')}
                  onClick={() => setCaseSensitive((value) => !value)}
                />
              )}
            >
              <CaseSensitiveIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>{t('sftp.preview.matchCase')}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={(
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className={cn('[&_svg]:size-3.5', regexp && TOGGLE_ACTIVE_CLASS)}
                  aria-pressed={regexp}
                  aria-label={t('editor.find.useRegex')}
                  onClick={() => setRegexp((value) => !value)}
                />
              )}
            >
              <RegexIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>{t('editor.find.useRegex')}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={(
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="[&_svg]:size-3.5"
                  disabled={counts.total === 0}
                  aria-label={t('sftp.preview.previousMatch')}
                  onClick={handleFindPrevious}
                />
              )}
            >
              <ChevronUpIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>{t('sftp.preview.previousMatch')}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={(
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="[&_svg]:size-3.5"
                  disabled={counts.total === 0}
                  aria-label={t('sftp.preview.nextMatch')}
                  onClick={handleFindNext}
                />
              )}
            >
              <ChevronDownIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>{t('sftp.preview.nextMatch')}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={(
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="[&_svg]:size-3.5"
                  aria-label={t('common.close')}
                  onClick={handleClose}
                />
              )}
            >
              <XIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>{`${t('common.close')} (Esc)`}</TooltipContent>
          </Tooltip>
      </div>

      {replaceVisible && (
        <>
          <InputGroup className="col-start-2 h-6 w-52 max-w-full min-w-0 rounded-md bg-app-bg/70 dark:bg-input/30">
            <InputGroupInput
              type="text"
              value={replace}
              onChange={(event) => setReplace(event.target.value)}
              placeholder={t('editor.find.replacePlaceholder')}
              aria-label={t('editor.find.replacePlaceholder')}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  handleClose();
                } else if (event.key === 'Enter') {
                  event.preventDefault();
                  handleReplaceNext();
                }
              }}
              className="h-6 px-2 py-0 text-xs"
            />
          </InputGroup>

          <div className="col-start-3 flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="[&_svg]:size-3.5"
                    disabled={counts.total === 0}
                    aria-label={t('editor.find.replaceOne')}
                    onClick={handleReplaceNext}
                  />
                )}
              >
                <ReplaceIcon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>{t('editor.find.replaceOne')}</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="[&_svg]:size-3.5"
                    disabled={counts.total === 0}
                    aria-label={t('editor.find.replaceAll')}
                    onClick={handleReplaceAll}
                  />
                )}
              >
                <ReplaceAllIcon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>{t('editor.find.replaceAll')}</TooltipContent>
            </Tooltip>
          </div>
        </>
      )}
    </div>
  );
};
