import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDownIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  FileDiffIcon,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { PanelEmptyState } from '@/components/ui/empty-state';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { useFocusStore } from '@/stores/focusStore';
import { cn } from '@/lib/utils';
import {
  estimateReviewBodyHeight,
  FileChangeIcon,
  REVIEW_BATCH_READY_PER_FRAME,
  shouldAutoExpandAllFiles,
  splitFilePath,
  TurnReviewFileJumpMenu,
  TurnReviewFileSection,
  type SessionFileChangesData,
  type TurnChangedFileEntry,
} from '@/components/ai/workspace/ai-turn-changes-summary';
import { AiTrashRecoveryNotice } from '@/components/ai/workspace/ai-tool-presentation';

export interface AiFocusChangesBridge {
  readonly sessionId: string | null;
  readonly sessionTitle: string | null;
  readonly changes: SessionFileChangesData;
  readonly onOpenRollback?: (paths: readonly string[]) => void;
}

export interface FocusChangesPanelProps {
  readonly bridge: AiFocusChangesBridge | null;
}

const SCOPE_ALL = 'all';
const INDEX_JUMP_MENU_MIN_FILES = 5;
const INDEX_AUTO_OPEN_MAX_FILES = 8;

function FocusChangesIndexItem({
  file,
  active,
  onSelect,
}: {
  readonly file: TurnChangedFileEntry;
  readonly active: boolean;
  readonly onSelect: (path: string) => void;
}) {
  const { t } = useI18n();
  const { basename, directory } = useMemo(() => splitFilePath(file.path), [file.path]);
  return (
    <li className="min-w-0">
      <button
        type="button"
        data-slot="focus-changes-index-item"
        data-active={active || undefined}
        className={cn(
          'ai-turn-changes-file flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 text-left transition-colors',
          active && 'bg-accent/70 text-foreground',
        )}
        aria-label={t('ai.workspace.turnChanges.openDiff', { path: file.path })}
        onClick={() => onSelect(file.path)}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className={cn('flex items-center gap-1', directory ? 'max-w-[60%] shrink-0' : 'min-w-0')}>
            <FileChangeIcon path={file.path} kind={file.kind} />
            <span className="ai-turn-changes-basename min-w-0 truncate text-xs">{basename}</span>
          </span>
          {directory && (
            <span className="ai-turn-changes-dir min-w-0 truncate text-[11px]">{directory}</span>
          )}
        </span>
        <span className="flex shrink-0 items-center gap-1">
          {file.kind === 'deleted' ? (
            <span className="ai-turn-changes-deleted shrink-0 text-[11px]">
              {t('ai.workspace.turnChanges.deleted')}
            </span>
          ) : file.added !== null && file.removed !== null ? (
            <span className="ai-turn-changes-counts inline-flex shrink-0 items-center gap-1 text-[11px] tabular-nums">
              <span data-diff-count="added">+{file.added}</span>
              <span data-diff-count="removed">-{file.removed}</span>
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

export function FocusChangesPanel({ bridge }: FocusChangesPanelProps): React.ReactNode {
  const { t } = useI18n();
  const changesTarget = useFocusStore((state) => state.changesTarget);
  const sessionId = bridge?.sessionId ?? null;
  const changes = bridge?.changes ?? { all: null, turns: [] };
  const onOpenRollback = bridge?.onOpenRollback;

  const [selectedScope, setSelectedScope] = useState<string>(SCOPE_ALL);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [indexOpen, setIndexOpen] = useState(true);

  const prevSessionIdRef = useRef<string | null>(sessionId);
  const handledTargetNonceRef = useRef<number>(0);
  const pendingFilePathRef = useRef<string | null>(null);

  const viewportRef = useRef<HTMLDivElement>(null);
  const sectionElementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const measuredHeightsRef = useRef<Map<string, number>>(new Map());
  const observerRef = useRef<IntersectionObserver | null>(null);

  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      measuredHeightsRef.current.clear();
      setSelectedScope(SCOPE_ALL);
      setActiveFilePath(null);
    }
  }, [sessionId]);

  const effectiveScope = useMemo(() => {
    if (selectedScope === SCOPE_ALL) return SCOPE_ALL;
    return changes.turns.some((turn) => turn.turnKey === selectedScope) ? selectedScope : SCOPE_ALL;
  }, [changes.turns, selectedScope]);

  const activeSummary = useMemo(() => {
    if (effectiveScope === SCOPE_ALL) return changes.all;
    return changes.turns.find((turn) => turn.turnKey === effectiveScope)?.summary ?? changes.all;
  }, [changes.all, changes.turns, effectiveScope]);

  const scopeItems = useMemo(() => {
    if (!changes.all) return [];
    const items: Array<{ readonly value: string; readonly label: string }> = [
      {
        value: SCOPE_ALL,
        label: t('focus.changes.scopeAll', { count: changes.all.files.length }),
      },
    ];
    for (const turn of changes.turns) {
      items.push({
        value: turn.turnKey,
        label: t('focus.changes.scopeTurn', {
          index: turn.turnNumber,
          count: turn.summary.files.length,
        }),
      });
    }
    return items;
  }, [changes.all, changes.turns, t]);

  const expandableFiles = useMemo(
    () => (activeSummary ? activeSummary.files.filter((file) => file.kind !== 'deleted') : []),
    [activeSummary],
  );
  const hasDeletedFiles = Boolean(activeSummary && expandableFiles.length < activeSummary.files.length);
  const autoExpandAll = useMemo(
    () => (activeSummary ? shouldAutoExpandAllFiles(activeSummary) : true),
    [activeSummary],
  );
  const lazyVirtualize = !autoExpandAll;
  const hasIntersectionObserver = typeof IntersectionObserver !== 'undefined';

  const summaryResetKey = useMemo(
    () => `${sessionId ?? ''}:${effectiveScope}:${activeSummary?.files.map((file) => file.path).join('\0') ?? ''}`,
    [activeSummary, effectiveScope, sessionId],
  );

  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [readyPaths, setReadyPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [nearViewportPaths, setNearViewportPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [scrollTarget, setScrollTarget] = useState<{ readonly path: string; readonly nonce: number } | null>(null);

  useEffect(() => {
    if (!activeSummary) {
      setExpandedPaths(new Set());
      setReadyPaths(new Set());
      setNearViewportPaths(new Set());
      return;
    }
    const pendingPath = pendingFilePathRef.current;
    pendingFilePathRef.current = null;
    const targetPath = pendingPath && activeSummary.files.some((file) => file.path === pendingPath)
      ? pendingPath
      : null;
    const nextExpanded = autoExpandAll
      ? expandableFiles.map((file) => file.path)
      : targetPath
        ? [targetPath]
        : expandableFiles.length > 0
          ? [expandableFiles[0].path]
          : [];
    setExpandedPaths(new Set(nextExpanded));
    setReadyPaths(new Set(nextExpanded));
    setNearViewportPaths(
      autoExpandAll || !hasIntersectionObserver
        ? new Set(expandableFiles.map((file) => file.path))
        : new Set(nextExpanded),
    );
    setIndexOpen(activeSummary.files.length <= INDEX_AUTO_OPEN_MAX_FILES);
  }, [summaryResetKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!changesTarget || changesTarget.nonce === handledTargetNonceRef.current) return;
    if (changesTarget.sessionId && sessionId && changesTarget.sessionId !== sessionId) return;
    handledTargetNonceRef.current = changesTarget.nonce;

    const targetScope = changesTarget.turnKey && changes.turns.some((turn) => turn.turnKey === changesTarget.turnKey)
      ? changesTarget.turnKey
      : SCOPE_ALL;
    pendingFilePathRef.current = changesTarget.filePath;
    setSelectedScope(targetScope);
    useFocusStore.getState().clearChangesTarget();

    if (changesTarget.filePath) {
      const targetPath = changesTarget.filePath;
      setActiveFilePath(targetPath);
      setExpandedPaths((prev) => {
        if (prev.has(targetPath)) return prev;
        const next = new Set(prev);
        next.add(targetPath);
        return next;
      });
      setReadyPaths((prev) => {
        if (prev.has(targetPath)) return prev;
        const next = new Set(prev);
        next.add(targetPath);
        return next;
      });
      setNearViewportPaths((prev) => {
        if (prev.has(targetPath)) return prev;
        const next = new Set(prev);
        next.add(targetPath);
        return next;
      });
      setScrollTarget((prev) => ({ path: targetPath, nonce: (prev?.nonce ?? 0) + 1 }));
    } else if (viewportRef.current) {
      viewportRef.current.scrollTop = 0;
    }
  }, [changes.turns, changesTarget, sessionId]);

  const registerSection = useCallback((path: string, element: HTMLElement | null) => {
    const prev = sectionElementsRef.current.get(path);
    if (prev && prev !== element) {
      observerRef.current?.unobserve(prev);
    }
    if (element) {
      sectionElementsRef.current.set(path, element);
      observerRef.current?.observe(element);
    } else {
      sectionElementsRef.current.delete(path);
    }
  }, []);

  useEffect(() => {
    if (!lazyVirtualize || !hasIntersectionObserver) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setNearViewportPaths((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const entry of entries) {
            const path = (entry.target as HTMLElement).dataset.aiTurnChangesReviewFile;
            if (!path) continue;
            if (entry.isIntersecting) {
              if (!next.has(path)) {
                next.add(path);
                changed = true;
              }
            } else if (next.has(path)) {
              next.delete(path);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      },
      { root: viewport, rootMargin: '600px 0px' },
    );
    observerRef.current = observer;
    for (const element of sectionElementsRef.current.values()) {
      observer.observe(element);
    }
    return () => {
      observer.disconnect();
      if (observerRef.current === observer) {
        observerRef.current = null;
      }
    };
  }, [hasIntersectionObserver, lazyVirtualize, summaryResetKey]);

  useEffect(() => {
    if (!activeSummary) return;
    const waiting: string[] = [];
    for (const file of activeSummary.files) {
      if (!expandedPaths.has(file.path)) continue;
      if (readyPaths.has(file.path)) continue;
      if (lazyVirtualize && hasIntersectionObserver && !nearViewportPaths.has(file.path)) continue;
      waiting.push(file.path);
    }
    if (waiting.length === 0) return;

    const batch = waiting.slice(0, REVIEW_BATCH_READY_PER_FRAME);
    const admit = () => {
      setReadyPaths((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const path of batch) {
          if (!next.has(path)) {
            next.add(path);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };

    if (typeof requestAnimationFrame === 'function') {
      const handle = requestAnimationFrame(admit);
      return () => cancelAnimationFrame(handle);
    }
    const timer = globalThis.setTimeout(admit, 0);
    return () => clearTimeout(timer);
  }, [activeSummary, expandedPaths, hasIntersectionObserver, lazyVirtualize, nearViewportPaths, readyPaths]);

  const handleTogglePath = useCallback((path: string, nextOpen: boolean) => {
    setExpandedPaths((prev) => {
      const has = prev.has(path);
      if (nextOpen === has) return prev;
      const next = new Set(prev);
      if (nextOpen) next.add(path);
      else next.delete(path);
      return next;
    });
    if (nextOpen) {
      setReadyPaths((prev) => {
        if (prev.has(path)) return prev;
        const next = new Set(prev);
        next.add(path);
        return next;
      });
      setNearViewportPaths((prev) => {
        if (prev.has(path)) return prev;
        const next = new Set(prev);
        next.add(path);
        return next;
      });
    }
  }, []);

  const handleMeasureBodyHeight = useCallback((
    path: string,
    measuredHeight: number,
    previousPlaceholderHeight: number,
    anchorScroll: boolean,
  ) => {
    const previousHeight = measuredHeightsRef.current.get(path) ?? previousPlaceholderHeight;
    measuredHeightsRef.current.set(path, measuredHeight);
    if (!anchorScroll) return;
    const viewport = viewportRef.current;
    const section = sectionElementsRef.current.get(path);
    if (!viewport || !section) return;
    const delta = measuredHeight - previousHeight;
    if (Math.abs(delta) > 1 && section.offsetTop + 36 < viewport.scrollTop) {
      viewport.scrollTop += delta;
    }
  }, []);

  useLayoutEffect(() => {
    if (!scrollTarget) return;
    const section = sectionElementsRef.current.get(scrollTarget.path);
    const viewport = viewportRef.current;
    if (!section) return;
    if (viewport && typeof section.offsetTop === 'number' && section.offsetTop >= 0) {
      viewport.scrollTop = section.offsetTop;
    } else if (typeof section.scrollIntoView === 'function') {
      section.scrollIntoView({ block: 'start' });
    }
  }, [scrollTarget]);

  const handleJumpToFile = useCallback((path: string) => {
    setActiveFilePath(path);
    const targetFile = activeSummary?.files.find((file) => file.path === path);
    if (targetFile && targetFile.kind !== 'deleted') {
      handleTogglePath(path, true);
    }
    setScrollTarget((prev) => ({ path, nonce: (prev?.nonce ?? 0) + 1 }));
    const section = sectionElementsRef.current.get(path);
    section?.querySelector<HTMLElement>('.ai-turn-changes-review-trigger, .ai-turn-changes-review-row')?.focus();
  }, [activeSummary, handleTogglePath]);

  const allExpanded = useMemo(
    () => expandableFiles.length > 0 && expandableFiles.every((file) => expandedPaths.has(file.path)),
    [expandableFiles, expandedPaths],
  );

  const handleToggleAll = useCallback(() => {
    if (allExpanded) {
      setExpandedPaths(new Set());
    } else {
      setExpandedPaths(new Set(expandableFiles.map((file) => file.path)));
    }
  }, [allExpanded, expandableFiles]);

  const handleRollbackFile = useCallback((path: string) => {
    onOpenRollback?.([path]);
  }, [onOpenRollback]);

  if (!activeSummary) {
    return (
      <section
        data-slot="focus-changes-panel"
        aria-label={t('focus.rightPane.changesTab')}
        className="focus-changes-panel ai-turn-changes-dialog flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card"
      >
        <PanelEmptyState
          icon={<FileDiffIcon className="size-5" aria-hidden="true" />}
          title={t('focus.changes.emptyTitle')}
          description={t('focus.changes.emptyDescription')}
        />
      </section>
    );
  }

  return (
    <section
      data-slot="focus-changes-panel"
      aria-label={t('focus.rightPane.changesTab')}
      className="focus-changes-panel ai-turn-changes-dialog flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card"
    >
      <div
        data-slot="focus-changes-toolbar"
        className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-app-border/40 bg-card px-2.5 py-1"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {changes.turns.length > 1 ? (
            <Select
              items={scopeItems}
              value={effectiveScope}
              onValueChange={(value) => {
                if (typeof value === 'string') {
                  setSelectedScope(value);
                  setActiveFilePath(null);
                  if (viewportRef.current) viewportRef.current.scrollTop = 0;
                }
              }}
            >
              <SelectTrigger
                size="sm"
                variant="ghost"
                data-slot="focus-changes-scope-select"
                aria-label={t('focus.changes.scopeLabel')}
                className="h-8 max-w-full min-w-0 px-2 text-xs font-medium"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                {scopeItems.map((item) => (
                  <SelectItem key={item.value} value={item.value} className="text-xs">
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <span className="min-w-0 truncate px-1 text-xs font-medium text-foreground">
              {t('focus.changes.scopeAll', { count: activeSummary.files.length })}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {activeSummary.files.length >= INDEX_JUMP_MENU_MIN_FILES && (
            <TurnReviewFileJumpMenu files={activeSummary.files} onJumpToFile={handleJumpToFile} buttonSize="sm" />
          )}
          {expandableFiles.length > 1 && (
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t(allExpanded ? 'ai.workspace.turnChanges.collapseAll' : 'ai.workspace.turnChanges.expandAll')}
                    data-testid="focus-changes-toggle-all"
                    onClick={handleToggleAll}
                  />
                )}
              >
                {allExpanded
                  ? <ChevronsDownUpIcon aria-hidden="true" />
                  : <ChevronsUpDownIcon aria-hidden="true" />}
              </TooltipTrigger>
              <TooltipContent>
                {t(allExpanded ? 'ai.workspace.turnChanges.collapseAll' : 'ai.workspace.turnChanges.expandAll')}
              </TooltipContent>
            </Tooltip>
          )}
          {onOpenRollback && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="focus-changes-rollback-trigger"
              aria-label={t('ai.workspace.turnChanges.rollbackAria')}
              onClick={() => onOpenRollback(activeSummary.files.map((file) => file.path))}
            >
              {t('ai.workspace.turnChanges.rollback')}
            </Button>
          )}
        </div>
      </div>

      {activeSummary.files.length > 1 && (
        <Collapsible open={indexOpen} onOpenChange={setIndexOpen} className="shrink-0 border-b border-app-border/40">
          <CollapsibleTrigger
            render={(
              <button
                type="button"
                data-slot="focus-changes-index-toggle"
                aria-expanded={indexOpen}
                className="flex h-8 w-full min-w-0 items-center justify-between gap-2 bg-muted/30 px-3 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
              />
            )}
          >
            <span className="flex min-w-0 items-center gap-1 font-medium">
              <ChevronDownIcon
                className={cn('size-3.5 shrink-0 transition-transform', !indexOpen && '-rotate-90')}
                aria-hidden="true"
              />
              <span className="truncate">
                {t('focus.changes.filesHeading', { count: activeSummary.files.length })}
              </span>
            </span>
            {effectiveScope !== SCOPE_ALL && activeSummary.totalAdded !== null && activeSummary.totalRemoved !== null && (
              <span className="ai-turn-changes-counts inline-flex shrink-0 items-center gap-1 text-[11px] tabular-nums">
                <span data-diff-count="added">+{activeSummary.totalAdded}</span>
                <span data-diff-count="removed">-{activeSummary.totalRemoved}</span>
              </span>
            )}
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ScrollArea
              className="flex max-h-36 min-h-0 w-full flex-col overflow-hidden"
              viewportRender={<div className="max-h-36 min-h-0 flex-1" />}
            >
              <ul
                data-slot="focus-changes-index-list"
                className="m-0 flex min-w-0 list-none flex-col gap-0.5 p-1.5"
              >
                {activeSummary.files.map((file) => (
                  <FocusChangesIndexItem
                    key={file.path}
                    file={file}
                    active={activeFilePath === file.path}
                    onSelect={handleJumpToFile}
                  />
                ))}
              </ul>
            </ScrollArea>
          </CollapsibleContent>
        </Collapsible>
      )}

      <ScrollArea className="min-h-0 flex-1" viewportRef={viewportRef}>
        <div className="flex min-w-0 flex-col">
          {hasDeletedFiles && (
            <div
              className="border-b border-app-border/40 px-3.5 py-2"
              data-ai-turn-changes-trash-notice=""
            >
              <AiTrashRecoveryNotice />
            </div>
          )}
          {activeSummary.files.map((file) => {
            const expanded = expandedPaths.has(file.path);
            const inViewport = !lazyVirtualize || !hasIntersectionObserver || nearViewportPaths.has(file.path);
            const ready = readyPaths.has(file.path);
            const renderContent = expanded && inViewport && ready;
            const preparing = expanded && inViewport && !ready;
            const placeholderHeight = measuredHeightsRef.current.get(file.path) ?? estimateReviewBodyHeight(file);
            return (
              <TurnReviewFileSection
                key={file.path}
                file={file}
                expanded={expanded}
                renderContent={renderContent}
                preparing={preparing}
                placeholderHeight={placeholderHeight}
                registerSection={registerSection}
                onTogglePath={handleTogglePath}
                onMeasureBodyHeight={handleMeasureBodyHeight}
                onRollbackFile={onOpenRollback ? handleRollbackFile : undefined}
              />
            );
          })}
        </div>
      </ScrollArea>
    </section>
  );
}
