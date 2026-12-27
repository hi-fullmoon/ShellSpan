import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  ArrowUpRightIcon,
  FileDiffIcon,
  FileTextIcon,
  LoaderCircleIcon,
  PauseCircleIcon,
  SearchIcon,
  SquareTerminalIcon,
  XIcon,
} from 'lucide-react';
import type { AiSidebarBridge } from '@/components/ai/workspace/ai-workspace-controller';
import type { TurnFileChangesSummary } from '@/components/ai/workspace/ai-turn-changes-summary';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { sessionStatusDotClass } from '@/components/terminal/terminal-tab-bar';
import { useI18n } from '@/hooks/useI18n';
import { terminalLoginLabel, terminalLoginScopeKey } from '@/lib/ai/terminal-login-scope';
import { invokePickLocalFiles, isTauriRuntime } from '@/lib/ipc/tauri';
import type { AiSessionSummary } from '@/lib/ai/session-adapter';
import { isTopLevelAiSession } from '@/lib/ai/session-list';
import { cn } from '@/lib/utils';
import {
  AGENT_WORKSPACE_LAUNCHER_TAB_ID,
  useAgentWorkspaceStore,
} from '@/stores/agentWorkspaceStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import type { FileCandidate, ListFileReferences } from '@/types/agent-file-reference';
import {
  AgentWorkspaceFileIcon,
  joinWorkspacePath,
  toWorkspaceRelativePath,
} from './agent-workspace-file-icon';

const SEARCH_DEBOUNCE_MS = 120;
const MAX_WORKSPACE_RESULTS = 12;
const MAX_MODIFIED_FILES = 5;
const MAX_RECENT_FILES = 4;

interface LauncherRow {
  readonly id: string;
  readonly group: 'action' | 'workspace' | 'modified' | 'recent' | 'task';
  readonly label: string;
  readonly subtitle?: string;
  readonly badge?: ReactNode;
  readonly icon: ReactNode | ((highlighted: boolean) => ReactNode);
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

export interface AgentWorkspaceNewTabPanelProps {
  readonly changesSummary?: TurnFileChangesSummary | null;
  readonly workspaceRoot?: string | null;
  readonly canPreviewFiles?: boolean;
  readonly listFileReferences?: ListFileReferences;
  readonly projectBridge?: AiSidebarBridge | null;
  readonly terminalBridge?: AiSidebarBridge | null;
  /** Optional override for picking local files (primarily for tests). */
  readonly onPickLocalFiles?: () => Promise<string[]>;
}

function isRunningOrWaiting(session: AiSessionSummary): boolean {
  return !session.archived && (session.status === 'running' || session.status === 'waiting');
}

function extractFileName(path: string): string {
  const segments = path.trim().split(/[/\\]+/).filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : path;
}

export function AgentWorkspaceNewTabPanel({
  changesSummary = null,
  workspaceRoot = null,
  canPreviewFiles = true,
  listFileReferences,
  projectBridge = null,
  terminalBridge = null,
  onPickLocalFiles,
}: AgentWorkspaceNewTabPanelProps = {}): ReactNode {
  const { t } = useI18n();
  const openFileTab = useAgentWorkspaceStore((state) => state.openFileTab);
  const openChangesPane = useAgentWorkspaceStore((state) => state.openChangesPane);
  const activateTerminalTab = useAgentWorkspaceStore((state) => state.activateTerminalTab);
  const closeCompanionTab = useAgentWorkspaceStore((state) => state.closeCompanionTab);
  const recentFilePaths = useAgentWorkspaceStore((state) => state.recentFilePaths);
  const sessions = useTerminalStore((state) => state.sessions);

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [workspaceMatches, setWorkspaceMatches] = useState<readonly FileCandidate[]>([]);
  const [searchingFiles, setSearchingFiles] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);

  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();
  const canPickLocalFiles = Boolean(onPickLocalFiles) || isTauriRuntime();
  const changedFileCount = changesSummary?.files.length ?? 0;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!canPreviewFiles || !trimmedQuery || !listFileReferences) {
      setWorkspaceMatches([]);
      setSearchingFiles(false);
      return;
    }

    const controller = new AbortController();
    setSearchingFiles(true);
    const timer = window.setTimeout(() => {
      void listFileReferences(trimmedQuery, controller.signal, workspaceRoot ?? undefined)
        .then((result) => {
          if (controller.signal.aborted) return;
          setWorkspaceMatches(
            result.entries
              .filter((entry) => entry.kind === 'file')
              .slice(0, MAX_WORKSPACE_RESULTS),
          );
          setSearchingFiles(false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setWorkspaceMatches([]);
          setSearchingFiles(false);
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [canPreviewFiles, listFileReferences, trimmedQuery, workspaceRoot]);

  const handlePickFiles = useCallback(async (): Promise<void> => {
    if (!canPickLocalFiles) return;
    try {
      const picked = onPickLocalFiles
        ? await onPickLocalFiles()
        : await invokePickLocalFiles();
      for (const filePath of picked) {
        if (filePath.trim()) {
          openFileTab(filePath);
        }
      }
    } catch {
      // Ignore user cancellation or unavailable native picker.
    }
  }, [canPickLocalFiles, onPickLocalFiles, openFileTab]);

  const handleNewTerminal = useCallback((): void => {
    document.dispatchEvent(new CustomEvent('shellspan:new-terminal-tab', {
      detail: { mode: 'open' },
    }));
  }, []);

  const openSessionTask = useCallback((
    lane: 'project' | 'terminal',
    bridge: AiSidebarBridge,
    summary: AiSessionSummary,
  ) => {
    const focus = useAgentWorkspaceStore.getState();
    if (lane === 'terminal') {
      const connected = useTerminalStore.getState().sessions.filter((item) => item.status === 'connected' && !item.ptyInfo?.sandboxBinding);
      const directId = summary.targetId?.startsWith('terminal-')
        ? summary.targetId.slice('terminal-'.length)
        : null;
      const matched = (directId ? connected.find((item) => item.sessionId === directId) : undefined)
        ?? connected.find((item) => terminalLoginScopeKey(item) === summary.scopeKey);
      focus.enterForTerminal(matched?.sessionId ?? null, summary.id);
    } else {
      focus.enterForProject(undefined, summary.id);
    }
    focus.closeCompanionTab(AGENT_WORKSPACE_LAUNCHER_TAB_ID);
    bridge.openSession(summary);
  }, []);

  const activeAgentTasks = useMemo(() => {
    const items: Array<{
      readonly lane: 'project' | 'terminal';
      readonly bridge: AiSidebarBridge;
      readonly summary: AiSessionSummary;
    }> = [];
    const seen = new Set<string>();
    const collect = (lane: 'project' | 'terminal', bridge: AiSidebarBridge | null): void => {
      if (!bridge) return;
      for (const summary of bridge.sessions) {
        if (seen.has(summary.id) || !isTopLevelAiSession(summary, bridge.sessions) || !isRunningOrWaiting(summary)) continue;
        seen.add(summary.id);
        items.push({ lane, bridge, summary });
      }
    };
    collect('project', projectBridge);
    collect('terminal', terminalBridge);
    return items;
  }, [projectBridge, terminalBridge]);

  const sections = useMemo(() => {
    const matchesQuery = (...fields: Array<string | undefined>): boolean => {
      if (!normalizedQuery) return true;
      return fields.some((field) => field?.toLowerCase().includes(normalizedQuery));
    };

    const actionRows: LauncherRow[] = ([
      {
        id: 'action:changes',
        group: 'action',
        label: t('agentWorkspace.rightPane.addChanges'),
        icon: <FileDiffIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />,
        badge: changedFileCount > 0 ? (
          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-foreground/[0.06] px-1.5 text-[11px] leading-none font-medium tabular-nums text-muted-foreground dark:bg-foreground/[0.09]">
            <span className="agent-workspace-launcher-text-trim">{changedFileCount}</span>
          </span>
        ) : undefined,
        onSelect: () => openChangesPane(),
      },
      {
        id: 'action:open-file',
        group: 'action',
        label: t('agentWorkspace.rightPane.addFilePreview'),
        icon: <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />,
        disabled: !canPickLocalFiles,
        onSelect: () => {
          void handlePickFiles();
        },
      },
      {
        id: 'action:new-terminal',
        group: 'action',
        label: t('agentWorkspace.rightPane.addTerminal'),
        icon: <SquareTerminalIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />,
        onSelect: handleNewTerminal,
      },
    ] satisfies LauncherRow[]).filter((row) => matchesQuery(row.label));

    const workspaceRows: LauncherRow[] = canPreviewFiles && trimmedQuery
      ? workspaceMatches.flatMap((candidate) => {
          const fullPath = joinWorkspacePath(workspaceRoot, candidate.path);
          if (!fullPath) return [];
          const fileName = extractFileName(candidate.path);
          const relPath = toWorkspaceRelativePath(fullPath, workspaceRoot);
          return [{
            id: `workspace:${fullPath}`,
            group: 'workspace' as const,
            label: fileName,
            subtitle: relPath !== fileName ? relPath : undefined,
            icon: <AgentWorkspaceFileIcon path={fullPath} />,
            onSelect: () => openFileTab(fullPath, fileName),
          }];
        })
      : [];

    const seenFilePaths = new Set(workspaceRows.map((row) => row.id.slice('workspace:'.length)));

    const modifiedRows: LauncherRow[] = canPreviewFiles
      ? (changesSummary?.files ?? [])
      .filter((file) => file.kind !== 'deleted')
      .flatMap((file) => {
        const fullPath = joinWorkspacePath(workspaceRoot, file.path);
        if (!fullPath || seenFilePaths.has(fullPath)) return [];
        const fileName = extractFileName(file.path);
        const relPath = toWorkspaceRelativePath(fullPath, workspaceRoot);
        if (!matchesQuery(fileName, relPath, file.path)) return [];
        seenFilePaths.add(fullPath);
        return [{
          id: `modified:${fullPath}`,
          group: 'modified' as const,
          label: fileName,
          subtitle: relPath !== fileName ? relPath : undefined,
          icon: <AgentWorkspaceFileIcon path={fullPath} />,
          badge: file.added !== null && file.removed !== null ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-[11px] tabular-nums">
              <span className="text-emerald-600 dark:text-emerald-400">+{file.added}</span>
              <span className="text-rose-600 dark:text-rose-400">-{file.removed}</span>
            </span>
          ) : undefined,
          onSelect: () => openFileTab(fullPath, fileName),
        }];
      })
      .slice(0, MAX_MODIFIED_FILES)
      : [];

    const recentRows: LauncherRow[] = recentFilePaths
      .flatMap((filePath) => {
        if (seenFilePaths.has(filePath)) return [];
        const fileName = extractFileName(filePath);
        const relPath = toWorkspaceRelativePath(filePath, workspaceRoot);
        if (!matchesQuery(fileName, relPath, filePath)) return [];
        seenFilePaths.add(filePath);
        return [{
          id: `recent:${filePath}`,
          group: 'recent' as const,
          label: fileName,
          subtitle: relPath !== fileName ? relPath : undefined,
          icon: <AgentWorkspaceFileIcon path={filePath} />,
          onSelect: () => openFileTab(filePath, fileName),
        }];
      })
      .slice(0, MAX_RECENT_FILES);

    const terminalTaskRows: LauncherRow[] = sessions.flatMap((session: TerminalSession) => {
      const identity = session.port === 0
        ? t('ai.workspace.localTarget')
        : terminalLoginLabel(session) ?? session.host;
      if (!matchesQuery(session.title, identity, session.host)) return [];
      return [{
        id: `terminal:${session.sessionId}`,
        group: 'task' as const,
        label: session.title,
        subtitle: identity !== session.title ? identity : undefined,
        icon: (highlighted: boolean) => (
          <span className="relative inline-flex shrink-0 items-center">
            <SquareTerminalIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span
              aria-hidden="true"
              className={cn(
                'absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1',
                highlighted ? 'ring-accent' : 'ring-card',
                sessionStatusDotClass(session.status),
              )}
            />
          </span>
        ),
        onSelect: () => activateTerminalTab(session.sessionId),
      }];
    });

    const agentTaskRows: LauncherRow[] = activeAgentTasks.flatMap(({ lane, bridge, summary }) => {
      const title = summary.title.trim() || summary.id;
      if (!matchesQuery(title, summary.workspaceRoot ?? undefined)) return [];
      const isWaiting = summary.status === 'waiting';
      return [{
        id: `agent:${summary.id}`,
        group: 'task' as const,
        label: title,
        icon: isWaiting
          ? <PauseCircleIcon aria-hidden="true" className="size-3.5 shrink-0 text-amber-500" />
          : <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-muted-foreground" />,
        badge: (
          <span className="inline-flex shrink-0 items-center gap-1">
            <span className="inline-flex h-4 items-center justify-center rounded-full bg-foreground/[0.06] px-1.5 text-[11px] leading-none text-muted-foreground dark:bg-foreground/[0.09]">
              <span className="agent-workspace-launcher-text-trim">
                {t(isWaiting ? 'agentWorkspace.launcher.taskWaiting' : 'agentWorkspace.launcher.taskRunning')}
              </span>
            </span>
            <ArrowUpRightIcon
              aria-hidden="true"
              data-slot="agent-workspace-launcher-cross-pane"
              className="size-3 shrink-0 text-muted-foreground/70"
            />
          </span>
        ),
        onSelect: () => openSessionTask(lane, bridge, summary),
      }];
    });

    const backgroundRows = [...agentTaskRows, ...terminalTaskRows];

    return {
      actionRows,
      workspaceRows,
      modifiedRows,
      recentRows,
      backgroundRows,
    };
  }, [
    activateTerminalTab,
    activeAgentTasks,
    canPickLocalFiles,
    changedFileCount,
    changesSummary?.files,
    handleNewTerminal,
    handlePickFiles,
    normalizedQuery,
    openChangesPane,
    openFileTab,
    openSessionTask,
    recentFilePaths,
    sessions,
    t,
    trimmedQuery,
    workspaceMatches,
    workspaceRoot,
  ]);

  const flatRows = useMemo<readonly LauncherRow[]>(
    () => [
      ...sections.workspaceRows,
      ...sections.actionRows,
      ...sections.modifiedRows,
      ...sections.recentRows,
      ...sections.backgroundRows,
    ],
    [sections],
  );

  const clampedActiveIndex = flatRows.length > 0
    ? Math.min(activeIndex, flatRows.length - 1)
    : -1;

  useEffect(() => {
    setActiveIndex(0);
  }, [normalizedQuery]);

  const handleInputKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (query) {
        setQuery('');
      } else {
        closeCompanionTab(AGENT_WORKSPACE_LAUNCHER_TAB_ID);
      }
      return;
    }
    if (flatRows.length === 0) return;
    const stepIndex = (delta: 1 | -1): number => {
      for (let offset = 1; offset <= flatRows.length; offset += 1) {
        const candidate = (clampedActiveIndex + delta * offset + flatRows.length) % flatRows.length;
        if (!flatRows[candidate].disabled) return candidate;
      }
      return clampedActiveIndex;
    };
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = stepIndex(1);
      setActiveIndex(next);
      rowRefs.current.get(flatRows[next].id)?.scrollIntoView?.({ block: 'nearest' });
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const next = stepIndex(-1);
      setActiveIndex(next);
      rowRefs.current.get(flatRows[next].id)?.scrollIntoView?.({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      const target = clampedActiveIndex >= 0 ? flatRows[clampedActiveIndex] : flatRows[0];
      if (target && !target.disabled) {
        event.preventDefault();
        target.onSelect();
      }
    }
  }, [clampedActiveIndex, closeCompanionTab, flatRows, query]);

  const hasFileRows = sections.workspaceRows.length > 0
    || sections.modifiedRows.length > 0
    || sections.recentRows.length > 0;
  const iconSlotWidthClass = hasFileRows ? 'w-5' : 'w-4';

  const rowIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    flatRows.forEach((row, idx) => map.set(row.id, idx));
    return map;
  }, [flatRows]);

  const renderRows = (rows: readonly LauncherRow[]): ReactNode => (
    <div className="flex flex-col gap-0.5">
      {rows.map((row) => {
        const index = rowIndexMap.get(row.id) ?? -1;
        const isHighlighted = index === clampedActiveIndex;
        return (
          <button
            key={row.id}
            ref={(node) => {
              if (node) rowRefs.current.set(row.id, node);
              else rowRefs.current.delete(row.id);
            }}
            type="button"
            disabled={row.disabled}
            data-slot="agent-workspace-launcher-item"
            data-launcher-id={row.id}
            data-highlighted={isHighlighted || undefined}
            onMouseMove={(event) => {
              const prev = lastPointerRef.current;
              if (prev && prev.x === event.clientX && prev.y === event.clientY) return;
              lastPointerRef.current = { x: event.clientX, y: event.clientY };
              if (index >= 0) setActiveIndex(index);
            }}
            onClick={() => {
              if (!row.disabled) row.onSelect();
            }}
            className={cn(
              'flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2 text-left text-xs transition-colors outline-none',
              isHighlighted
                ? 'bg-accent text-foreground'
                : 'text-foreground/90',
              row.disabled && 'cursor-not-allowed opacity-45',
            )}
          >
            <span className="flex min-w-0 flex-1 items-center gap-1">
              <span className={cn('inline-flex h-4 min-w-4 shrink-0 items-center justify-center', iconSlotWidthClass)}>
                {typeof row.icon === 'function' ? row.icon(isHighlighted) : row.icon}
              </span>
              <span
                className={cn(
                  'agent-workspace-launcher-text-trim min-w-0 truncate leading-4 font-medium',
                  row.subtitle && 'max-w-[60%] shrink-0',
                )}
              >
                {row.label}
              </span>
              {row.subtitle && (
                <span className="agent-workspace-launcher-text-trim ml-1 min-w-0 truncate text-[11px] leading-4 text-muted-foreground">
                  {row.subtitle}
                </span>
              )}
            </span>
            {row.badge && <span className="inline-flex shrink-0 items-center">{row.badge}</span>}
          </button>
        );
      })}
    </div>
  );

  return (
    <section
      data-slot="agent-workspace-new-tab-panel"
      aria-label={t('agentWorkspace.launcher.ariaLabel')}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card"
    >
      <ScrollArea className="min-h-0 flex-1">
        <ScrollAreaContent className="mx-auto flex w-full max-w-[540px] flex-col gap-3 p-3" style={{ minWidth: 0 }}>
          <InputGroup
            variant="transparent"
            className="agent-workspace-launcher-search h-8 rounded-lg has-[>[data-align=inline-start]]:[&>input]:pl-1"
          >
            <InputGroupAddon
              align="inline-start"
              className="py-0 pr-0 pl-2 text-muted-foreground/80 transition-colors group-focus-within/input-group:text-muted-foreground"
            >
              {searchingFiles ? (
                <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
              ) : (
                <SearchIcon aria-hidden="true" className="size-3.5" />
              )}
            </InputGroupAddon>
            <InputGroupInput
              ref={inputRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={handleInputKeyDown}
              placeholder={t(
                canPreviewFiles && Boolean(listFileReferences)
                  ? 'agentWorkspace.launcher.searchPlaceholder'
                  : 'agentWorkspace.launcher.searchPlaceholderNoWorkspace',
              )}
              aria-label={t('agentWorkspace.launcher.searchLabel')}
              className="agent-workspace-sidebar-search-input h-full min-w-0 py-0 pr-2 pl-1 text-xs placeholder:text-muted-foreground/65"
            />
            {query && (
              <InputGroupAddon align="inline-end" className="py-0 pr-1 pl-0">
                <Tooltip>
                  <TooltipTrigger
                    render={(
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t('agentWorkspace.launcher.clearSearch')}
                        onClick={() => {
                          setQuery('');
                          inputRef.current?.focus();
                        }}
                      />
                    )}
                  >
                    <XIcon aria-hidden="true" />
                  </TooltipTrigger>
                  <TooltipContent>{t('agentWorkspace.launcher.clearSearch')}</TooltipContent>
                </Tooltip>
              </InputGroupAddon>
            )}
          </InputGroup>

          {sections.workspaceRows.length > 0 && (
            <div data-slot="agent-workspace-launcher-workspace-files" className="flex flex-col gap-1">
              <div className="flex items-center gap-1.5 px-2 text-[11px] font-medium text-muted-foreground">
                <span>{t('agentWorkspace.launcher.workspaceFiles')}</span>
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-foreground/[0.06] px-1.5 text-[11px] leading-none tabular-nums dark:bg-foreground/[0.09]">
                  <span className="agent-workspace-launcher-text-trim">{sections.workspaceRows.length}</span>
                </span>
              </div>
              {renderRows(sections.workspaceRows)}
            </div>
          )}

          {sections.actionRows.length > 0 && (
            <div data-slot="agent-workspace-launcher-actions" className="flex flex-col gap-1">
              {renderRows(sections.actionRows)}
            </div>
          )}

          {sections.modifiedRows.length > 0 && (
            <div
              data-slot="agent-workspace-launcher-modified-files"
              className={cn(
                'flex flex-col gap-1',
                sections.actionRows.length > 0 && 'border-t border-app-border/40 pt-3',
              )}
            >
              <div className="flex items-center gap-1.5 px-2 text-[11px] font-medium text-muted-foreground">
                <span>{t('agentWorkspace.launcher.modifiedFiles')}</span>
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-foreground/[0.06] px-1.5 text-[11px] leading-none tabular-nums dark:bg-foreground/[0.09]">
                  <span className="agent-workspace-launcher-text-trim">{sections.modifiedRows.length}</span>
                </span>
              </div>
              {renderRows(sections.modifiedRows)}
            </div>
          )}

          {sections.recentRows.length > 0 && (
            <div
              data-slot="agent-workspace-launcher-recent-files"
              className={cn(
                'flex flex-col gap-1',
                sections.actionRows.length > 0 && sections.modifiedRows.length === 0 && 'border-t border-app-border/40 pt-3',
              )}
            >
              <div className="flex items-center gap-1.5 px-2 text-[11px] font-medium text-muted-foreground">
                <span>{t('agentWorkspace.launcher.recentFiles')}</span>
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-foreground/[0.06] px-1.5 text-[11px] leading-none tabular-nums dark:bg-foreground/[0.09]">
                  <span className="agent-workspace-launcher-text-trim">{sections.recentRows.length}</span>
                </span>
              </div>
              {renderRows(sections.recentRows)}
            </div>
          )}

          {sections.backgroundRows.length > 0 && (
            <div
              data-slot="agent-workspace-launcher-background-tasks"
              className={cn(
                'flex flex-col gap-1',
                sections.actionRows.length > 0
                  && sections.modifiedRows.length === 0
                  && sections.recentRows.length === 0
                  && 'border-t border-app-border/40 pt-3',
              )}
            >
              <div className="flex items-center gap-1.5 px-2 text-[11px] font-medium text-muted-foreground">
                <span>{t('agentWorkspace.launcher.backgroundTasks')}</span>
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-foreground/[0.06] px-1.5 text-[11px] leading-none tabular-nums dark:bg-foreground/[0.09]">
                  <span className="agent-workspace-launcher-text-trim">{sections.backgroundRows.length}</span>
                </span>
              </div>
              {renderRows(sections.backgroundRows)}
            </div>
          )}

          {flatRows.length === 0 && !searchingFiles && (
            <p className="px-2 py-5 text-center text-xs text-muted-foreground">
              {t('agentWorkspace.launcher.emptyResults')}
            </p>
          )}
        </ScrollAreaContent>
      </ScrollArea>
    </section>
  );
}
