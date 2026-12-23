import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  FileDiffIcon,
  Undo2Icon,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PanelEmptyState } from '@/components/ui/empty-state';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import {
  estimateReviewBodyHeight,
  REVIEW_BATCH_READY_PER_FRAME,
  shouldAutoExpandAllFiles,
  TurnReviewFileJumpMenu,
  TurnReviewFileSection,
  type SessionFileChangesData,
} from '@/components/ai/workspace/ai-turn-changes-summary';
import { AiTrashRecoveryNotice } from '@/components/ai/workspace/ai-tool-presentation';
import type { ListFileReferences } from '@/types/agent-file-reference';
import { joinWorkspacePath } from './agent-workspace-file-icon';

export interface AiAgentWorkspaceChangesBridge {
  readonly sessionId: string | null;
  readonly sessionTitle: string | null;
  readonly workspaceRoot?: string | null;
  readonly isRemoteTarget?: boolean;
  readonly listFileReferences?: ListFileReferences;
  readonly changes: SessionFileChangesData;
  readonly onOpenRollback?: (paths: readonly string[]) => void;
}

export interface AgentWorkspaceChangesPanelProps {
  readonly bridge: AiAgentWorkspaceChangesBridge | null;
  readonly workspaceRoot?: string | null;
  readonly canPreviewFiles?: boolean;
}

const SCOPE_ALL = 'all';
const INDEX_JUMP_MENU_MIN_FILES = 5;

export function AgentWorkspaceChangesPanel({
  bridge,
  workspaceRoot = null,
  canPreviewFiles = true,
}: AgentWorkspaceChangesPanelProps): React.ReactNode {
  const { t } = useI18n();
  const changesTarget = useAgentWorkspaceStore((state) => state.changesTarget);
  const openFileTab = useAgentWorkspaceStore((state) => state.openFileTab);
  const sessionId = bridge?.sessionId ?? null;
  const resolvedWorkspaceRoot = workspaceRoot ?? bridge?.workspaceRoot ?? null;
  const changes = bridge?.changes ?? { all: null, turns: [] };
  const onOpenRollback = bridge?.onOpenRollback;

  const [selectedScope, setSelectedScope] = useState<string>(SCOPE_ALL);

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
        label: t('agentWorkspace.changes.scopeAll', { count: changes.all.files.length }),
      },
    ];
    for (const turn of changes.turns) {
      items.push({
        value: turn.turnKey,
        label: t('agentWorkspace.changes.scopeTurn', {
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

  const scopeResetKey = `${sessionId ?? ''}:${effectiveScope}`;
  const summaryResetKey = useMemo(
    () => `${sessionId ?? ''}:${effectiveScope}:${activeSummary?.files.map((file) => file.path).join('\0') ?? ''}`,
    [activeSummary, effectiveScope, sessionId],
  );
  const lastScopeResetKeyRef = useRef<string | null>(null);
  const knownPathsRef = useRef<ReadonlySet<string>>(new Set());
  const savedScrollTopRef = useRef(0);

  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [readyPaths, setReadyPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [nearViewportPaths, setNearViewportPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [scrollTarget, setScrollTarget] = useState<{ readonly path: string; readonly nonce: number } | null>(null);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onScroll = (): void => {
      if (viewport.clientHeight > 0) {
        savedScrollTopRef.current = viewport.scrollTop;
      }
    };
    viewport.addEventListener('scroll', onScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      let wasHidden = viewport.clientHeight === 0;
      observer = new ResizeObserver(() => {
        const isHidden = viewport.clientHeight === 0;
        if (wasHidden && !isHidden && savedScrollTopRef.current > 0) {
          viewport.scrollTop = savedScrollTopRef.current;
        }
        wasHidden = isHidden;
      });
      observer.observe(viewport);
    }
    return () => {
      viewport.removeEventListener('scroll', onScroll);
      observer?.disconnect();
    };
  }, [activeSummary !== null]);

  useEffect(() => {
    if (!activeSummary) {
      lastScopeResetKeyRef.current = null;
      knownPathsRef.current = new Set();
      setExpandedPaths(new Set());
      setReadyPaths(new Set());
      setNearViewportPaths(new Set());
      return;
    }
    const scopeChanged = lastScopeResetKeyRef.current !== scopeResetKey;
    lastScopeResetKeyRef.current = scopeResetKey;
    const pendingPath = pendingFilePathRef.current;
    pendingFilePathRef.current = null;
    const targetPath = pendingPath && activeSummary.files.some((file) => file.path === pendingPath)
      ? pendingPath
      : null;
    if (!scopeChanged && !targetPath) {
      // Live file updates in the same session/scope: preserve user's manual expand/collapse state.
      const validPaths = new Set(expandableFiles.map((file) => file.path));
      const prevKnown = knownPathsRef.current;
      knownPathsRef.current = validPaths;
      setExpandedPaths((prev) => {
        const next = new Set([...prev].filter((path) => validPaths.has(path)));
        if (autoExpandAll) {
          for (const file of expandableFiles) {
            if (!prevKnown.has(file.path)) next.add(file.path);
          }
        }
        return next;
      });
      setReadyPaths((prev) => {
        const next = new Set([...prev].filter((path) => validPaths.has(path)));
        if (autoExpandAll) {
          for (const file of expandableFiles) {
            if (!prevKnown.has(file.path)) next.add(file.path);
          }
        }
        return next;
      });
      if (autoExpandAll || !hasIntersectionObserver) {
        setNearViewportPaths(new Set(expandableFiles.map((file) => file.path)));
      }
      return;
    }
    knownPathsRef.current = new Set(expandableFiles.map((file) => file.path));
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
  }, [summaryResetKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!changesTarget || changesTarget.nonce === handledTargetNonceRef.current) return;
    if (changesTarget.sessionId && (!sessionId || changesTarget.sessionId !== sessionId)) return;
    handledTargetNonceRef.current = changesTarget.nonce;

    const targetScope = changes.turns.length > 1
      && changesTarget.turnKey
      && changes.turns.some((turn) => turn.turnKey === changesTarget.turnKey)
      ? changesTarget.turnKey
      : SCOPE_ALL;
    const scopeWillChange = targetScope !== effectiveScope;
    if (scopeWillChange) {
      pendingFilePathRef.current = changesTarget.filePath;
    }
    setSelectedScope(targetScope);
    useAgentWorkspaceStore.getState().clearChangesTarget();

    if (changesTarget.filePath) {
      const targetPath = changesTarget.filePath;
      if (!scopeWillChange && !autoExpandAll) {
        setExpandedPaths(new Set([targetPath]));
        setReadyPaths(new Set([targetPath]));
        setNearViewportPaths(new Set([targetPath]));
      } else {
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
      }
      setScrollTarget((prev) => ({ path: targetPath, nonce: (prev?.nonce ?? 0) + 1 }));
    } else if (viewportRef.current) {
      setScrollTarget(null);
      viewportRef.current.scrollTop = 0;
    }
  }, [autoExpandAll, changes.turns, changesTarget, effectiveScope, sessionId]);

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
    if (viewport && viewport.clientHeight === 0 && typeof section.scrollIntoView !== 'function') return;
    if (viewport && typeof section.offsetTop === 'number' && section.offsetTop >= 0) {
      viewport.scrollTop = section.offsetTop;
      savedScrollTopRef.current = section.offsetTop;
    } else if (typeof section.scrollIntoView === 'function') {
      section.scrollIntoView({ block: 'start' });
    }
    setScrollTarget(null);
  }, [scrollTarget, summaryResetKey]);

  const handleJumpToFile = useCallback((path: string) => {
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

  const handlePreviewFile = useCallback((path: string) => {
    const resolved = joinWorkspacePath(resolvedWorkspaceRoot, path);
    if (resolved) {
      openFileTab(resolved);
    }
  }, [openFileTab, resolvedWorkspaceRoot]);

  if (!activeSummary) {
    return (
      <section
        data-slot="agent-workspace-changes-panel"
        aria-label={t('agentWorkspace.rightPane.changesTab')}
        className="agent-workspace-changes-panel ai-turn-changes-dialog flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card"
      >
        <PanelEmptyState
          icon={<FileDiffIcon className="size-5" aria-hidden="true" />}
          title={t('agentWorkspace.changes.emptyTitle')}
          description={t('agentWorkspace.changes.emptyDescription')}
        />
      </section>
    );
  }

  return (
    <section
      data-slot="agent-workspace-changes-panel"
      aria-label={t('agentWorkspace.rightPane.changesTab')}
      className="agent-workspace-changes-panel ai-turn-changes-dialog flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card"
    >
      <div
        data-slot="agent-workspace-changes-toolbar"
        className="flex h-9 min-h-9 shrink-0 items-center justify-between gap-2 border-b border-app-border/40 bg-card px-3 py-1"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {changes.turns.length > 1 ? (
            <Select
              items={scopeItems}
              value={effectiveScope}
              onValueChange={(value) => {
                if (typeof value === 'string') {
                  setScrollTarget(null);
                  setSelectedScope(value);
                  savedScrollTopRef.current = 0;
                  if (viewportRef.current) viewportRef.current.scrollTop = 0;
                }
              }}
            >
              <SelectTrigger
                size="sm"
                variant="ghost"
                data-slot="agent-workspace-changes-scope-select"
                aria-label={t('agentWorkspace.changes.scopeLabel')}
                className="-ml-1.5 h-6 max-w-full min-w-0 rounded-md px-1.5 text-xs font-medium data-[size=sm]:h-6 data-[size=sm]:rounded-md [&_svg]:size-3.5"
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
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {t('agentWorkspace.changes.scopeAll', { count: activeSummary.files.length })}
            </span>
          )}
          {activeSummary.totalAdded !== null && activeSummary.totalRemoved !== null && (
            <span
              className="ai-turn-changes-counts inline-flex shrink-0 items-center gap-1 text-[11px] tabular-nums"
              data-agent-workspace-changes-header-totals=""
            >
              <span data-diff-count="added">+{activeSummary.totalAdded}</span>
              <span data-diff-count="removed">-{activeSummary.totalRemoved}</span>
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {activeSummary.files.length >= INDEX_JUMP_MENU_MIN_FILES && (
            <TurnReviewFileJumpMenu files={activeSummary.files} onJumpToFile={handleJumpToFile} buttonSize="xs" />
          )}
          {expandableFiles.length > 1 && (
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
                    aria-label={t(allExpanded ? 'ai.workspace.turnChanges.collapseAll' : 'ai.workspace.turnChanges.expandAll')}
                    data-testid="agent-workspace-changes-toggle-all"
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
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
                    data-testid="agent-workspace-changes-rollback-trigger"
                    aria-label={t('ai.workspace.turnChanges.rollbackAria')}
                    onClick={() => onOpenRollback(activeSummary.files.map((file) => file.path))}
                  />
                )}
              >
                <Undo2Icon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>{t('ai.workspace.turnChanges.rollback')}</TooltipContent>
            </Tooltip>
          )}
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1" viewportRef={viewportRef}>
        <div
          data-slot="agent-workspace-changes-list"
          className="flex min-w-0 flex-col group-data-[has-overflow-y]/scroll-area:pr-4"
        >
          {hasDeletedFiles && (
            <div
              className="border-b border-app-border/40 px-3 py-2"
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
                onPreviewFile={
                  canPreviewFiles && !bridge?.isRemoteTarget && file.kind !== 'deleted' && joinWorkspacePath(resolvedWorkspaceRoot, file.path)
                    ? handlePreviewFile
                    : undefined
                }
              />
            );
          })}
        </div>
      </ScrollArea>
    </section>
  );
}
