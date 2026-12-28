import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type WheelEvent } from 'react';
import {
  ChevronDownIcon,
  FileDiffIcon,
  PlusIcon,
  SearchIcon,
  SquareTerminalIcon,
  XIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  AGENT_WORKSPACE_CHANGES_TAB_ID,
  AGENT_WORKSPACE_LAUNCHER_TAB_ID,
  agentWorkspaceTerminalTabKey,
  useAgentWorkspaceStore,
  type AgentWorkspaceCompanionFileTab,
} from '@/stores/agentWorkspaceStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import { useI18n } from '@/hooks/useI18n';
import { useLastValue } from '@/hooks/useLastValue';
import { usePlatform } from '@/hooks/usePlatform';
import { useReconnectSession } from '@/hooks/useReconnectSession';
import { getShortcutKeys } from '@/lib/shortcuts';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { writeClipboardText } from '@/lib/clipboard';
import { invokeRevealPath, invokeWriteLocalFile, isTauriRuntime } from '@/lib/ipc/tauri';
import { UnsavedChangesDialog } from '@/components/code-editor/unsaved-changes-dialog';
import {
  buildLocalDocumentKey,
  useCodeEditorDocumentStore,
} from '@/stores/codeEditorDocumentStore';
import type { TurnFileChangesSummary } from '@/components/ai/workspace/ai-turn-changes-summary';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Kbd } from '@/components/ui/kbd';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { SandboxTabIcon, useSandboxTabPresentation } from '@/components/terminal/tab-bar-shared';
import { sessionStatusDotClass } from '@/components/terminal/terminal-tab-bar';
import { cn } from '@/lib/utils';
import { AgentWorkspaceControls } from './agent-workspace-controls';
import { AgentWorkspaceFileIcon } from './agent-workspace-file-icon';

function TerminalTabIcon({
  session,
  active = false,
}: {
  readonly session: TerminalSession;
  readonly active?: boolean;
}): ReactNode {
  const sandbox = useSandboxTabPresentation(session);
  if (sandbox.isSandbox) {
    return <SandboxTabIcon visualState={sandbox.visualState} className="size-3.5" />;
  }
  return (
    <span className="relative inline-flex shrink-0 items-center">
      <SquareTerminalIcon aria-hidden="true" className="size-3.5 shrink-0" />
      <span
        aria-hidden="true"
        className={cn(
          'absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1',
          active ? 'ring-app-tab-active' : 'ring-card',
          sessionStatusDotClass(session.status),
        )}
      />
    </span>
  );
}

type RenderedRightPaneTab =
  | { readonly key: typeof AGENT_WORKSPACE_CHANGES_TAB_ID; readonly kind: 'changes'; readonly active: boolean }
  | { readonly key: typeof AGENT_WORKSPACE_LAUNCHER_TAB_ID; readonly kind: 'launcher'; readonly active: boolean }
  | { readonly key: string; readonly kind: 'file'; readonly tab: AgentWorkspaceCompanionFileTab; readonly active: boolean }
  | { readonly key: string; readonly kind: 'terminal'; readonly session: TerminalSession; readonly active: boolean }
  | { readonly key: 'terminal:empty'; readonly kind: 'terminal-empty'; readonly active: boolean };

const TAB_FADE_SAFE_INSET_PX = 24;

export interface AgentWorkspaceTerminalHeaderProps {
  readonly changesSummary?: TurnFileChangesSummary | null;
}

export function AgentWorkspaceTerminalHeader({
  changesSummary = null,
}: AgentWorkspaceTerminalHeaderProps = {}): ReactNode {
  const { t } = useI18n();
  const platform = usePlatform();
  const launcherBinding = useAppStore(
    (state) => state.shortcuts.openAgentWorkspaceLauncher ?? DEFAULT_SHORTCUTS.openAgentWorkspaceLauncher,
  );
  const launcherShortcut = launcherBinding
    ? getShortcutKeys(launcherBinding, platform).join(platform === 'macos' ? '' : '+')
    : '';
  const reconnectSession = useReconnectSession();
  const enabled = useAgentWorkspaceStore((state) => state.enabled);
  const terminalOpen = useAgentWorkspaceStore((state) => state.terminalOpen);
  const rightPaneMaximized = useAgentWorkspaceStore((state) => state.rightPaneMaximized);
  const rightPaneTab = useAgentWorkspaceStore((state) => state.rightPaneTab);
  const companionTabs = useAgentWorkspaceStore((state) => state.companionTabs);
  const activeCompanionTabId = useAgentWorkspaceStore((state) => state.activeCompanionTabId);
  const rightPaneTabOrder = useAgentWorkspaceStore((state) => state.rightPaneTabOrder);
  const rightPaneTabRevealNonce = useAgentWorkspaceStore((state) => state.rightPaneTabRevealNonce);
  const activateCompanionTab = useAgentWorkspaceStore((state) => state.activateCompanionTab);
  const closeCompanionTab = useAgentWorkspaceStore((state) => state.closeCompanionTab);
  const pinFileTab = useAgentWorkspaceStore((state) => state.pinFileTab);
  const closeOtherCompanionTabs = useAgentWorkspaceStore((state) => state.closeOtherCompanionTabs);
  const closeCompanionTabsToRight = useAgentWorkspaceStore((state) => state.closeCompanionTabsToRight);
  const closeAllFileTabs = useAgentWorkspaceStore((state) => state.closeAllFileTabs);
  const activateTerminalTab = useAgentWorkspaceStore((state) => state.activateTerminalTab);
  const openLauncherTab = useAgentWorkspaceStore((state) => state.openLauncherTab);
  const setRightPaneTab = useAgentWorkspaceStore((state) => state.setRightPaneTab);
  const canRevealLocally = isTauriRuntime();

  const sessions = useTerminalStore((state) => state.sessions);
  const activeSessionId = useTerminalStore((state) => state.activeSessionId);
  const editorDocuments = useCodeEditorDocumentStore((state) => state.documents);

  const scrollRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [openContextMenuKey, setOpenContextMenuKey] = useState<string | null>(null);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);
  const [tabOverflow, setTabOverflow] = useState<{ readonly left: boolean; readonly right: boolean }>({
    left: false,
    right: false,
  });
  const [pendingClose, setPendingClose] = useState<{
    readonly dirtyTabs: readonly AgentWorkspaceCompanionFileTab[];
    readonly allAffectedDocKeys: readonly string[];
    readonly executeClose: () => void;
  } | null>(null);
  const lastPendingClose = useLastValue(pendingClose);
  const [savingBeforeClose, setSavingBeforeClose] = useState(false);

  const changedFileCount = changesSummary?.files.length ?? 0;

  const tabs = useMemo<RenderedRightPaneTab[]>(() => {
    const companionById = new Map(companionTabs.map((tab) => [tab.id, tab] as const));
    const sessionByKey = new Map(sessions.map((session) => [agentWorkspaceTerminalTabKey(session.sessionId), session] as const));
    const emitted = new Set<string>();
    const result: RenderedRightPaneTab[] = [];

    const pushKey = (key: string): void => {
      if (emitted.has(key)) return;
      const companion = companionById.get(key);
      if (companion) {
        emitted.add(key);
        if (companion.kind === 'changes') {
          result.push({
            key: AGENT_WORKSPACE_CHANGES_TAB_ID,
            kind: 'changes',
            active: rightPaneTab === 'changes',
          });
        } else if (companion.kind === 'launcher') {
          result.push({
            key: AGENT_WORKSPACE_LAUNCHER_TAB_ID,
            kind: 'launcher',
            active: rightPaneTab === 'launcher',
          });
        } else {
          result.push({
            key: companion.id,
            kind: 'file',
            tab: companion,
            active: rightPaneTab === 'file' && activeCompanionTabId === companion.id,
          });
        }
        return;
      }
      const session = sessionByKey.get(key);
      if (session) {
        emitted.add(key);
        result.push({
          key,
          kind: 'terminal',
          session,
          active: rightPaneTab === 'terminal' && activeSessionId === session.sessionId,
        });
      }
    };

    for (const key of rightPaneTabOrder) {
      pushKey(key);
    }
    for (const tab of companionTabs) {
      pushKey(tab.id);
    }
    for (const session of sessions) {
      pushKey(agentWorkspaceTerminalTabKey(session.sessionId));
    }

    if (sessions.length === 0 && (rightPaneTab === 'terminal' || result.length === 0)) {
      result.push({
        key: 'terminal:empty',
        kind: 'terminal-empty',
        active: rightPaneTab === 'terminal',
      });
    }

    return result;
  }, [activeCompanionTabId, activeSessionId, companionTabs, rightPaneTab, rightPaneTabOrder, sessions]);

  const activeTabKey = useMemo(
    () => tabs.find((item) => item.active)?.key ?? null,
    [tabs],
  );
  const tabOrderKey = useMemo(
    () => tabs.map((item) => item.key).join('\0'),
    [tabs],
  );
  const hasTabOverflow = tabOverflow.left || tabOverflow.right;

  const syncTabOverflow = useCallback((): void => {
    const container = scrollRef.current;
    if (!container) return;
    const maxScroll = Math.max(0, container.scrollWidth - container.clientWidth);
    const nextLeft = container.scrollLeft > 1;
    const nextRight = maxScroll - container.scrollLeft > 1;
    setTabOverflow((prev) => (
      prev.left === nextLeft && prev.right === nextRight
        ? prev
        : { left: nextLeft, right: nextRight }
    ));
  }, []);

  const scrollActiveTabIntoView = useCallback((): void => {
    if (!activeTabKey) return;
    const container = scrollRef.current;
    const tabButton = tabRefs.current.get(activeTabKey);
    if (!container || !tabButton) return;
    const tabEl = tabButton.closest<HTMLElement>('[data-slot="agent-workspace-right-tab-item"]') ?? tabButton;
    const containerRect = container.getBoundingClientRect();
    const tabRect = tabEl.getBoundingClientRect();
    if (containerRect.width <= 0 || tabRect.width <= 0) return;

    const maxScroll = Math.max(0, container.scrollWidth - container.clientWidth);
    if (maxScroll <= 1) {
      if (container.scrollLeft !== 0) {
        container.scrollLeft = 0;
      }
      syncTabOverflow();
      return;
    }

    let nextScrollLeft = container.scrollLeft;
    if (tabRect.width >= containerRect.width) {
      nextScrollLeft += tabRect.left - containerRect.left;
    } else {
      const safeInset = Math.min(
        TAB_FADE_SAFE_INSET_PX,
        Math.max(0, Math.floor((containerRect.width - tabRect.width) / 2)),
      );
      if (tabRect.left < containerRect.left + safeInset) {
        nextScrollLeft -= (containerRect.left + safeInset) - tabRect.left;
      } else if (tabRect.right > containerRect.right - safeInset) {
        nextScrollLeft += tabRect.right - (containerRect.right - safeInset);
      }
    }

    const clampedScrollLeft = Math.max(0, Math.min(maxScroll, nextScrollLeft));
    if (Math.abs(clampedScrollLeft - container.scrollLeft) > 0.5) {
      container.scrollLeft = clampedScrollLeft;
    }
    syncTabOverflow();
  }, [activeTabKey, syncTabOverflow]);

  useEffect(() => {
    if (!enabled) return;
    scrollActiveTabIntoView();
    syncTabOverflow();
  }, [
    enabled,
    terminalOpen,
    hasTabOverflow,
    rightPaneTabRevealNonce,
    tabOrderKey,
    scrollActiveTabIntoView,
    syncTabOverflow,
  ]);

  useEffect(() => {
    if (!enabled) return;
    const container = scrollRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      scrollActiveTabIntoView();
      syncTabOverflow();
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [enabled, scrollActiveTabIntoView, syncTabOverflow]);

  const selectRenderedTab = useCallback((item: RenderedRightPaneTab, focus = false): void => {
    if (item.kind === 'changes' || item.kind === 'file' || item.kind === 'launcher') {
      activateCompanionTab(item.key);
    } else if (item.kind === 'terminal') {
      activateTerminalTab(item.session.sessionId);
    } else {
      setRightPaneTab('terminal');
    }
    if (focus) {
      tabRefs.current.get(item.key)?.focus();
    }
  }, [activateCompanionTab, activateTerminalTab, setRightPaneTab]);

  const handleTabKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (tabs.length <= 1) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = (index + 1) % tabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = tabs.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    selectRenderedTab(tabs[nextIndex], true);
  }, [selectRenderedTab, tabs]);

  const handleWheel = useCallback((event: WheelEvent<HTMLDivElement>): void => {
    const container = scrollRef.current;
    if (!container || container.scrollWidth <= container.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      container.scrollLeft += event.deltaY;
      syncTabOverflow();
    }
  }, [syncTabOverflow]);

  const requestCloseWithDirtyGuard = useCallback((
    affectedFileTabs: readonly AgentWorkspaceCompanionFileTab[],
    executeClose: () => void,
  ): void => {
    const documents = useCodeEditorDocumentStore.getState().documents;
    const allAffectedDocKeys = affectedFileTabs.map((tab) => buildLocalDocumentKey(tab.path));
    const dirtyTabs = affectedFileTabs.filter(
      (tab) => Boolean(documents[buildLocalDocumentKey(tab.path)]?.dirty),
    );
    if (dirtyTabs.length === 0) {
      executeClose();
      useCodeEditorDocumentStore.getState().closeDocuments(allAffectedDocKeys);
      return;
    }
    setPendingClose({ dirtyTabs, allAffectedDocKeys, executeClose });
  }, []);

  const handleCloseRenderedTab = useCallback((item: RenderedRightPaneTab): void => {
    if (item.kind === 'file') {
      requestCloseWithDirtyGuard([item.tab], () => closeCompanionTab(item.key));
      return;
    }
    if (item.kind === 'changes' || item.kind === 'launcher') {
      closeCompanionTab(item.key);
      return;
    }
    if (item.kind === 'terminal') {
      document.dispatchEvent(new CustomEvent('shellspan:close-terminal-tab', {
        detail: { sessionId: item.session.sessionId },
      }));
    }
  }, [closeCompanionTab, requestCloseWithDirtyGuard]);

  useEffect(() => {
    if (!enabled) return undefined;
    const handleShortcutCloseFileTab = (event: Event): void => {
      const tabId = (event as CustomEvent<{ tabId?: string }>).detail?.tabId;
      if (!tabId) return;
      const target = tabs.find((item) => item.kind === 'file' && item.key === tabId);
      if (!target) return;
      event.preventDefault();
      handleCloseRenderedTab(target);
    };
    document.addEventListener('shellspan:close-agent-workspace-file-tab', handleShortcutCloseFileTab);
    return () => document.removeEventListener('shellspan:close-agent-workspace-file-tab', handleShortcutCloseFileTab);
  }, [enabled, handleCloseRenderedTab, tabs]);

  useEffect(() => {
    if (!hasTabOverflow && overflowMenuOpen) {
      setOverflowMenuOpen(false);
    }
  }, [hasTabOverflow, overflowMenuOpen]);

  useEffect(() => {
    if (openContextMenuKey !== null && !tabs.some((tab) => tab.key === openContextMenuKey)) {
      setOpenContextMenuKey(null);
    }
  }, [openContextMenuKey, tabs]);

  const handleCloseOtherTabs = useCallback((keepKey: string): void => {
    const affected = companionTabs.filter(
      (tab): tab is AgentWorkspaceCompanionFileTab => tab.kind === 'file' && tab.id !== keepKey,
    );
    requestCloseWithDirtyGuard(affected, () => closeOtherCompanionTabs(keepKey));
  }, [closeOtherCompanionTabs, companionTabs, requestCloseWithDirtyGuard]);

  const handleCloseTabsToRight = useCallback((anchorKey: string): void => {
    const anchorIndex = tabs.findIndex((item) => item.key === anchorKey);
    const affected = anchorIndex >= 0
      ? tabs
          .slice(anchorIndex + 1)
          .filter((item): item is Extract<RenderedRightPaneTab, { kind: 'file' }> => item.kind === 'file')
          .map((item) => item.tab)
      : [];
    requestCloseWithDirtyGuard(affected, () => closeCompanionTabsToRight(anchorKey));
  }, [closeCompanionTabsToRight, requestCloseWithDirtyGuard, tabs]);

  const handleCloseAllFileTabs = useCallback((): void => {
    const affected = companionTabs.filter(
      (tab): tab is AgentWorkspaceCompanionFileTab => tab.kind === 'file',
    );
    requestCloseWithDirtyGuard(affected, closeAllFileTabs);
  }, [closeAllFileTabs, companionTabs, requestCloseWithDirtyGuard]);

  const handleConfirmSaveAndClose = useCallback(async () => {
    if (!pendingClose || savingBeforeClose) return;
    setSavingBeforeClose(true);
    try {
      const store = useCodeEditorDocumentStore.getState();
      for (const tab of pendingClose.dirtyTabs) {
        const docKey = buildLocalDocumentKey(tab.path);
        const doc = store.documents[docKey];
        if (!doc || !doc.dirty) continue;
        const response = await invokeWriteLocalFile({
          path: tab.path,
          content: doc.draftContent,
          expectedSha256: doc.baseSha256,
          force: false,
          lineEnding: doc.lineEnding,
          hasBom: doc.hasBom,
        });
        if (response.status === 'conflict') {
          useCodeEditorDocumentStore.getState().setExternalConflict(docKey, {
            currentSha256: response.sha256,
            currentModifiedMs: response.modifiedMs,
          });
          activateCompanionTab(tab.id);
          setPendingClose(null);
          return;
        }
        useCodeEditorDocumentStore.getState().markSaved(docKey, doc.draftContent, response);
      }
      const { executeClose, allAffectedDocKeys } = pendingClose;
      setPendingClose(null);
      executeClose();
      useCodeEditorDocumentStore.getState().closeDocuments(allAffectedDocKeys);
    } catch (reason: unknown) {
      const message = reason instanceof Error ? reason.message : String(reason);
      toast.error(t('editor.saveFailed', { error: message }));
    } finally {
      setSavingBeforeClose(false);
    }
  }, [activateCompanionTab, pendingClose, savingBeforeClose, t]);

  const handleConfirmDiscardAndClose = useCallback(() => {
    if (!pendingClose) return;
    const { executeClose, allAffectedDocKeys } = pendingClose;
    setPendingClose(null);
    executeClose();
    useCodeEditorDocumentStore.getState().closeDocuments(allAffectedDocKeys);
  }, [pendingClose]);

  if (!enabled) return null;

  return (
    <header
      data-slot="agent-workspace-terminal-header"
      data-right-tab={rightPaneTab}
      className="flex h-10 min-h-10 min-w-0 shrink-0 items-center gap-1 border-b border-app-border/50 bg-card px-2"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1">
        {rightPaneMaximized && (
          <AgentWorkspaceControls
            variant="sidebar"
            className="text-muted-foreground hover:text-foreground"
          />
        )}
        <div
          data-slot="agent-workspace-right-tabs-wrap"
          data-fade-left={tabOverflow.left ? 'true' : undefined}
          data-fade-right={tabOverflow.right ? 'true' : undefined}
          className="relative min-w-0 flex-initial overflow-hidden"
        >
        <div
          ref={scrollRef}
          role="tablist"
          aria-label={t('agentWorkspace.rightPane.tabsLabel')}
          data-slot="agent-workspace-right-tabs"
          onScroll={syncTabOverflow}
          onWheel={handleWheel}
          className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {tabs.map((item, index) => {
            const closable = item.kind !== 'terminal-empty';
            const isPreviewFile = item.kind === 'file' && item.tab.preview === true;
            const isDirtyFile = item.kind === 'file'
              && Boolean(editorDocuments[buildLocalDocumentKey(item.tab.path)]?.dirty);
            const hasOtherCompanionTabs = companionTabs.some((tab) => tab.id !== item.key);
            const hasCompanionTabsToRight = tabs
              .slice(index + 1)
              .some((candidate) => candidate.kind === 'changes' || candidate.kind === 'file' || candidate.kind === 'launcher');
            const hasAnyFileTabs = companionTabs.some((tab) => tab.kind === 'file');
            let slotName: string;
            let icon: ReactNode;
            let label: string;
            let badge: ReactNode = null;
            let tooltipText: string | null = null;
            let closeLabel = '';

            if (item.kind === 'changes') {
              slotName = 'agent-workspace-right-tab-changes';
              icon = <FileDiffIcon aria-hidden="true" className="size-3.5 shrink-0" />;
              label = t('agentWorkspace.rightPane.changesTab');
              if (changedFileCount > 0) {
                badge = (
                  <span
                    data-slot="agent-workspace-changes-count"
                    className={cn(
                      'inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] leading-none font-medium tabular-nums',
                      item.active
                        ? 'bg-background/80 text-foreground'
                        : 'bg-foreground/8 text-muted-foreground',
                    )}
                  >
                    <span className="agent-workspace-launcher-text-trim">{changedFileCount}</span>
                  </span>
                );
              }
              closeLabel = t('agentWorkspace.rightPane.closeTab', { title: label });
            } else if (item.kind === 'launcher') {
              slotName = 'agent-workspace-right-tab-launcher';
              icon = <SearchIcon aria-hidden="true" className="size-3.5 shrink-0" />;
              label = t('agentWorkspace.rightPane.launcherTab');
              closeLabel = t('agentWorkspace.rightPane.closeTab', { title: label });
            } else if (item.kind === 'file') {
              slotName = 'agent-workspace-right-tab-file';
              icon = <AgentWorkspaceFileIcon path={item.tab.path} />;
              label = item.tab.title;
              tooltipText = item.tab.path;
              closeLabel = t('agentWorkspace.rightPane.closeTab', { title: item.tab.title });
            } else if (item.kind === 'terminal') {
              slotName = 'agent-workspace-right-tab-terminal';
              icon = <TerminalTabIcon session={item.session} active={item.active} />;
              label = item.session.title;
              closeLabel = t('sessionTab.close', { title: item.session.title });
            } else {
              slotName = 'agent-workspace-right-tab-terminal';
              icon = <SquareTerminalIcon aria-hidden="true" className="size-3.5 shrink-0" />;
              label = t('agentWorkspace.rightPane.terminalTab');
            }

            const tabButton = (
              <button
                ref={(node) => {
                  if (node) tabRefs.current.set(item.key, node);
                  else tabRefs.current.delete(item.key);
                }}
                type="button"
                role="tab"
                aria-selected={item.active}
                tabIndex={item.active || (activeTabKey === null && index === 0) ? 0 : -1}
                data-slot={slotName}
                data-active={item.active || undefined}
                data-preview={isPreviewFile || undefined}
                data-terminal-session-id={item.kind === 'terminal' ? item.session.sessionId : undefined}
                data-file-path={item.kind === 'file' ? item.tab.path : undefined}
                className={cn(
                  'flex h-full min-w-0 flex-1 items-center gap-1 rounded-lg pl-2.5 text-xs font-medium whitespace-nowrap outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  closable ? 'pr-6' : 'pr-2.5',
                )}
                onClick={() => selectRenderedTab(item)}
                onDoubleClick={() => {
                  if (isPreviewFile) {
                    const tabKey = item.key;
                    pinFileTab(tabKey);
                    requestAnimationFrame(() => {
                      tabRefs.current.get(tabKey)?.focus();
                    });
                  }
                }}
                onMouseDown={(event) => {
                  if (event.button === 1 && closable) {
                    event.preventDefault();
                    handleCloseRenderedTab(item);
                  }
                }}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
              >
                {icon}
                <span className={cn('min-w-0 truncate', isPreviewFile && 'pr-0.5 italic')}>{label}</span>
                {badge}
              </button>
            );

            const tabElement = (
              <div
                data-slot="agent-workspace-right-tab-item"
                data-tab-kind={item.kind}
                data-active={item.active || undefined}
                data-preview={isPreviewFile || undefined}
                data-dirty={isDirtyFile || undefined}
                className={cn(
                  'group/tab relative flex h-7 max-w-[180px] min-w-0 shrink-0 items-center rounded-lg',
                  item.active
                    ? 'bg-app-tab-active text-app-tab-accent'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                {tooltipText ? (
                  <Tooltip disabled={openContextMenuKey !== null}>
                    <TooltipTrigger render={tabButton} />
                    <TooltipContent side="bottom">{tooltipText}</TooltipContent>
                  </Tooltip>
                ) : tabButton}
                {closable && (
                  <>
                    {isDirtyFile && (
                      <span
                        data-slot="agent-workspace-right-tab-dirty"
                        data-shortcut-action={item.active ? 'closeTerminalTab' : undefined}
                        aria-label={t('editor.unsavedIndicator')}
                        className="pointer-events-none absolute top-1/2 right-2 size-1.5 -translate-y-1/2 rounded-full bg-primary transition-opacity group-focus-within/tab:opacity-0 group-hover/tab:opacity-0"
                      />
                    )}
                    <button
                      type="button"
                      data-slot="agent-workspace-right-tab-close"
                      data-shortcut-action={item.active ? 'closeTerminalTab' : undefined}
                      aria-label={closeLabel}
                      tabIndex={-1}
                      onClick={(event) => {
                        event.stopPropagation();
                        handleCloseRenderedTab(item);
                      }}
                      className={cn(
                        'absolute top-1/2 right-1 flex size-4 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-opacity hover:bg-foreground/10 hover:text-foreground',
                        isDirtyFile
                          ? 'opacity-0 group-focus-within/tab:opacity-100 group-hover/tab:opacity-100'
                          : item.active
                            ? 'opacity-65 hover:opacity-100'
                            : 'opacity-0 group-focus-within/tab:opacity-100 group-hover/tab:opacity-100',
                      )}
                    >
                      <XIcon aria-hidden="true" className="size-3" />
                    </button>
                  </>
                )}
              </div>
            );

            if (!closable) {
              return <div key={item.key} className="shrink-0">{tabElement}</div>;
            }

            const reactKey = isPreviewFile ? 'agent-workspace-preview-file-tab' : item.key;

            return (
              <ContextMenu
                key={reactKey}
                open={openContextMenuKey === item.key}
                onOpenChange={(open) => {
                  setOpenContextMenuKey((prev) => (open ? item.key : prev === item.key ? null : prev));
                }}
              >
                <ContextMenuTrigger render={tabElement} />
                <ContextMenuContent className="min-w-44">
                  {isPreviewFile && (
                    <>
                      <ContextMenuItem
                        className="whitespace-nowrap"
                        onClick={() => pinFileTab(item.key)}
                      >
                        {t('agentWorkspace.rightPane.menu.keepOpen')}
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                    </>
                  )}
                  {item.kind === 'terminal' && (item.session.status === 'disconnected' || item.session.status === 'error') && (
                    <>
                      <ContextMenuItem
                        className="whitespace-nowrap"
                        disabled={Boolean(item.session.reconnecting)}
                        onClick={() => {
                          void reconnectSession(item.session.sessionId);
                        }}
                      >
                        {t('ai.workspace.status.reconnect')}
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                    </>
                  )}
                  <ContextMenuItem
                    className="whitespace-nowrap"
                    onClick={() => handleCloseRenderedTab(item)}
                  >
                    {t('agentWorkspace.rightPane.menu.close')}
                  </ContextMenuItem>
                  <ContextMenuItem
                    className="whitespace-nowrap"
                    disabled={!hasOtherCompanionTabs}
                    onClick={() => handleCloseOtherTabs(item.key)}
                  >
                    {t('agentWorkspace.rightPane.menu.closeOthers')}
                  </ContextMenuItem>
                  <ContextMenuItem
                    className="whitespace-nowrap"
                    disabled={!hasCompanionTabsToRight}
                    onClick={() => handleCloseTabsToRight(item.key)}
                  >
                    {t('agentWorkspace.rightPane.menu.closeToRight')}
                  </ContextMenuItem>
                  {hasAnyFileTabs && (
                    <ContextMenuItem
                      className="whitespace-nowrap"
                      onClick={handleCloseAllFileTabs}
                    >
                      {t('agentWorkspace.rightPane.menu.closeAllFiles')}
                    </ContextMenuItem>
                  )}
                  {item.kind === 'file' && (
                    <>
                      <ContextMenuSeparator />
                      <ContextMenuItem
                        className="whitespace-nowrap"
                        onClick={() => {
                          void writeClipboardText(item.tab.path)
                            .then(() => toast.success(t('agentWorkspace.filePreview.copyPathDone')))
                            .catch(() => undefined);
                        }}
                      >
                        {t('agentWorkspace.filePreview.copyPath')}
                      </ContextMenuItem>
                      {canRevealLocally && (
                        <ContextMenuItem
                          className="whitespace-nowrap"
                          onClick={() => {
                            void invokeRevealPath(item.tab.path).catch((reason: unknown) => {
                              toast.error(reason instanceof Error ? reason.message : String(reason));
                            });
                          }}
                        >
                          {t('agentWorkspace.filePreview.reveal')}
                        </ContextMenuItem>
                      )}
                    </>
                  )}
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
        </div>
        </div>

        {hasTabOverflow && (
          <DropdownMenu open={overflowMenuOpen} onOpenChange={setOverflowMenuOpen}>
            <Tooltip disabled={overflowMenuOpen}>
              <TooltipTrigger
                render={(
                  <DropdownMenuTrigger
                    render={(
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        data-slot="agent-workspace-right-tabs-overflow"
                        aria-label={t('agentWorkspace.rightPane.allTabs')}
                        className="shrink-0 text-muted-foreground hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground"
                      />
                    )}
                  />
                )}
              >
                <ChevronDownIcon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('agentWorkspace.rightPane.allTabs')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" sideOffset={6} className="w-max min-w-44 max-w-64">
              <DropdownMenuGroup>
                <DropdownMenuRadioGroup
                  value={activeTabKey ?? ''}
                  onValueChange={(value) => {
                    const target = tabs.find((candidate) => candidate.key === value);
                    if (target) selectRenderedTab(target);
                  }}
                >
                  {tabs.map((item) => {
                    const itemLabel = item.kind === 'changes'
                      ? t('agentWorkspace.rightPane.changesTab')
                      : item.kind === 'launcher'
                        ? t('agentWorkspace.rightPane.launcherTab')
                        : item.kind === 'file'
                          ? item.tab.title
                          : item.kind === 'terminal'
                            ? item.session.title
                            : t('agentWorkspace.rightPane.terminalTab');
                    const itemDirty = item.kind === 'file'
                      && Boolean(editorDocuments[buildLocalDocumentKey(item.tab.path)]?.dirty);
                    return (
                      <DropdownMenuRadioItem
                        key={item.key}
                        value={item.key}
                        closeOnClick
                        onClick={() => {
                          if (item.key === activeTabKey) {
                            scrollActiveTabIntoView();
                          }
                        }}
                        className="py-1.5 pr-8 pl-2 text-xs leading-4"
                      >
                        <span className="min-w-0 truncate">{itemLabel}</span>
                        {itemDirty && (
                          <span
                            aria-label={t('editor.unsavedIndicator')}
                            className="ml-1 size-1.5 shrink-0 rounded-full bg-primary"
                          />
                        )}
                      </DropdownMenuRadioItem>
                    );
                  })}
                </DropdownMenuRadioGroup>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        <Tooltip>
          <TooltipTrigger
            render={(
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-slot="agent-workspace-right-tab-add"
                data-shortcut-action="openAgentWorkspaceLauncher"
                aria-label={t('agentWorkspace.rightPane.addTab')}
                className="shrink-0 text-muted-foreground hover:text-foreground"
                onClick={openLauncherTab}
              />
            )}
          >
            <PlusIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span>{t('agentWorkspace.rightPane.addTab')}</span>
            {launcherShortcut && (
              <Kbd className="in-data-[slot=tooltip-content]:bg-muted in-data-[slot=tooltip-content]:text-muted-foreground">
                {launcherShortcut}
              </Kbd>
            )}
          </TooltipContent>
        </Tooltip>
      </div>

      <AgentWorkspaceControls />

      <UnsavedChangesDialog
        open={pendingClose !== null}
        fileNames={lastPendingClose?.dirtyTabs.map((tab) => tab.title) ?? []}
        saving={savingBeforeClose}
        onSaveAndClose={() => void handleConfirmSaveAndClose()}
        onDiscard={handleConfirmDiscardAndClose}
        onCancel={() => setPendingClose(null)}
      />
    </header>
  );
}
