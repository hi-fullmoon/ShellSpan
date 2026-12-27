import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { AiSidebarBridge } from '@/components/ai/workspace/ai-workspace-controller';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { useAgentWorkspaceStore, type AgentWorkspaceCompanionFileTab } from '@/stores/agentWorkspaceStore';
import { useAppStore } from '@/stores/appStore';
import { useCodeEditorDocumentStore } from '@/stores/codeEditorDocumentStore';
import { useWorkbenchWorkspaceStore } from '@/stores/workbenchWorkspaceStore';
import { cn } from '@/lib/utils';
import { SurfaceVisibilityProvider } from '@/components/ui/surface-visibility';
import { AgentWorkspaceAgent, AgentWorkspaceDivider, AgentWorkspaceSidebarDivider } from './agent-workspace';
import { AgentWorkspaceChangesPanel, type AiAgentWorkspaceChangesBridge } from './agent-workspace-changes-panel';
import { AgentWorkspaceNewTabPanel } from './agent-workspace-new-tab-panel';
import { AgentWorkspaceSidebar } from './agent-workspace-sidebar';
import { AgentWorkspaceTerminalHeader } from './agent-workspace-terminal-header';
import './agent-workspace.css';

const AgentWorkspaceFilePreviewPanel = lazy(() =>
  import('./agent-workspace-file-preview-panel').then((module) => ({
    default: module.AgentWorkspaceFilePreviewPanel,
  })),
);

const PANE_OPEN_TRANSITION_MS = 200;
const PANE_CLOSE_TRANSITION_MS = 180;
const PANE_TRANSITION_FALLBACK_BUFFER_MS = 80;

type TerminalTransitionLockStyle = CSSProperties & {
  '--agent-workspace-terminal-lock-width'?: string;
  '--agent-workspace-terminal-lock-height'?: string;
};

function computeTerminalTransitionLockStyle(
  frameNode: HTMLElement | null,
  split: number,
  maximized: boolean,
): TerminalTransitionLockStyle | undefined {
  if (!frameNode) return undefined;
  const rect = frameNode.getBoundingClientRect();
  const stacked = window.getComputedStyle(frameNode).flexDirection === 'column';
  if (stacked) {
    const lockHeight = Math.round(maximized ? rect.height : rect.height * 0.4);
    return lockHeight > 0
      ? { '--agent-workspace-terminal-lock-height': `${lockHeight}px` }
      : undefined;
  }
  if (maximized) {
    const lockWidth = Math.round(rect.width);
    return lockWidth > 0
      ? { '--agent-workspace-terminal-lock-width': `${lockWidth}px` }
      : undefined;
  }
  const rawWidth = Math.round((1 - split) * rect.width - 1);
  const maxWidth = Math.max(0, Math.round(rect.width - 321));
  const minWidth = Math.min(260, maxWidth);
  const lockWidth = Math.min(maxWidth, Math.max(minWidth, rawWidth));
  return lockWidth > 0
    ? { '--agent-workspace-terminal-lock-width': `${lockWidth}px` }
    : undefined;
}

type AgentWorkspacePaneTransitionPhase =
  | 'closed'
  | 'opening-start'
  | 'opening'
  | 'open'
  | 'closing';

function canAnimateAgentWorkspacePane(): boolean {
  if (typeof window === 'undefined' || typeof HTMLElement === 'undefined') return false;
  if (typeof HTMLElement.prototype.getAnimations !== 'function') return false;
  return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

function useAgentWorkspacePaneTransition(
  open: boolean,
  enabled: boolean,
  elementRef: React.RefObject<HTMLElement | null>,
  instantKey?: string,
): AgentWorkspacePaneTransitionPhase {
  const visible = enabled && open;
  const [phase, setPhase] = useState<AgentWorkspacePaneTransitionPhase>(() => (visible ? 'open' : 'closed'));
  const [prev, setPrev] = useState({ open, enabled, instantKey });

  if (prev.open !== open || prev.enabled !== enabled || prev.instantKey !== instantKey) {
    const skipAnimation = prev.enabled !== enabled || prev.instantKey !== instantKey;
    setPrev({ open, enabled, instantKey });

    if (skipAnimation) {
      setPhase(visible ? 'open' : 'closed');
    } else if (open) {
      if (enabled && canAnimateAgentWorkspacePane()) {
        setPhase((current) => (current === 'closing' ? 'opening' : 'opening-start'));
      } else {
        setPhase(visible ? 'open' : 'closed');
      }
    } else if (enabled && canAnimateAgentWorkspacePane()) {
      setPhase((current) => (current === 'closed' || current === 'opening-start' ? 'closed' : 'closing'));
    } else {
      setPhase('closed');
    }
  }

  useEffect(() => {
    if (phase !== 'opening-start') return;
    const node = elementRef.current;
    if (!node) {
      setPhase('open');
      return;
    }
    let innerFrameId: number | null = null;
    const outerFrameId = window.requestAnimationFrame(() => {
      void node.getBoundingClientRect();
      innerFrameId = window.requestAnimationFrame(() => {
        setPhase((current) => (current === 'opening-start' ? 'opening' : current));
      });
    });
    return () => {
      window.cancelAnimationFrame(outerFrameId);
      if (innerFrameId !== null) window.cancelAnimationFrame(innerFrameId);
    };
  }, [elementRef, phase]);

  useEffect(() => {
    if (phase !== 'opening' && phase !== 'closing') return;
    const expected = phase;
    const settled: AgentWorkspacePaneTransitionPhase = expected === 'opening' ? 'open' : 'closed';
    const node = elementRef.current;
    const finish = (): void => {
      setPhase((current) => (current === expected ? settled : current));
    };
    const handleEnd = (event: TransitionEvent): void => {
      if (event.target !== node) return;
      if (event.propertyName !== 'width' && event.propertyName !== 'height') return;
      finish();
    };
    const duration = expected === 'opening' ? PANE_OPEN_TRANSITION_MS : PANE_CLOSE_TRANSITION_MS;
    const timer = window.setTimeout(finish, duration + PANE_TRANSITION_FALLBACK_BUFFER_MS);
    node?.addEventListener('transitionend', handleEnd);
    node?.addEventListener('transitioncancel', handleEnd);
    return () => {
      window.clearTimeout(timer);
      node?.removeEventListener('transitionend', handleEnd);
      node?.removeEventListener('transitioncancel', handleEnd);
    };
  }, [elementRef, phase]);

  return phase;
}

export function AgentWorkspaceLayout({ children }: { children: ReactNode }): ReactNode {
  const enabled = useAgentWorkspaceStore((s) => s.enabled);
  const hasOpened = useAgentWorkspaceStore((s) => s.hasOpened);
  const activeLane = useAgentWorkspaceStore((s) => s.activeLane);
  const conversationSessionId = useAgentWorkspaceStore((s) => s.conversationSessionId);
  const terminalOpen = useAgentWorkspaceStore((s) => s.terminalOpen);
  const rightPaneMaximized = useAgentWorkspaceStore((s) => s.rightPaneMaximized);
  const rightPaneTab = useAgentWorkspaceStore((s) => s.rightPaneTab);
  const companionTabs = useAgentWorkspaceStore((s) => s.companionTabs);
  const activeCompanionTabId = useAgentWorkspaceStore((s) => s.activeCompanionTabId);
  const sidebarOpen = useAgentWorkspaceStore((s) => s.sidebarOpen);
  const section = useAppStore((s) => s.activeSection);
  const selectedRoot = useWorkbenchWorkspaceStore((s) => s.selectedRoot);
  const [projectBridge, setProjectBridge] = useState<AiSidebarBridge | null>(null);
  const [terminalBridge, setTerminalBridge] = useState<AiSidebarBridge | null>(null);
  const [projectChangesBridge, setProjectChangesBridge] = useState<AiAgentWorkspaceChangesBridge | null>(null);
  const [terminalChangesBridge, setTerminalChangesBridge] = useState<AiAgentWorkspaceChangesBridge | null>(null);

  const sidebarRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<HTMLDivElement>(null);

  const sidebarRendered = enabled && hasOpened;

  useLayoutEffect(() => {
    const syncSidebarWidth = (width: number): void => {
      sidebarRef.current?.style.setProperty('--agent-workspace-sidebar-width', `${width}px`);
    };
    const syncSplit = (nextSplit: number): void => {
      terminalRef.current?.style.setProperty('--agent-workspace-split', String(nextSplit));
    };
    const initial = useAgentWorkspaceStore.getState();
    syncSidebarWidth(initial.sidebarWidth);
    syncSplit(initial.split);
    return useAgentWorkspaceStore.subscribe((state, prev) => {
      if (state.sidebarWidth !== prev.sidebarWidth) syncSidebarWidth(state.sidebarWidth);
      if (state.split !== prev.split) syncSplit(state.split);
    });
  }, [sidebarRendered]);

  const sidebarPhase = useAgentWorkspacePaneTransition(sidebarOpen, enabled && hasOpened, sidebarRef);
  const terminalPhase = useAgentWorkspacePaneTransition(
    terminalOpen,
    enabled,
    terminalRef,
    `${activeLane}:${conversationSessionId ?? ''}`,
  );

  const isSidebarTransitioning = sidebarPhase === 'opening-start'
    || sidebarPhase === 'opening'
    || sidebarPhase === 'closing';
  const isTerminalTransitioning = terminalPhase === 'opening-start'
    || terminalPhase === 'opening'
    || terminalPhase === 'closing';
  const isAnyTransitioning = isSidebarTransitioning || isTerminalTransitioning;

  const prevRightPaneMaximizedRef = useRef(rightPaneMaximized);
  const terminalLockStyleRef = useRef<TerminalTransitionLockStyle | undefined>(undefined);
  if (!isTerminalTransitioning) {
    terminalLockStyleRef.current = undefined;
  } else if (terminalLockStyleRef.current === undefined) {
    const lockMaximized = terminalPhase === 'closing'
      ? prevRightPaneMaximizedRef.current
      : rightPaneMaximized;
    terminalLockStyleRef.current = computeTerminalTransitionLockStyle(
      frameRef.current,
      useAgentWorkspaceStore.getState().split,
      lockMaximized,
    );
  }
  prevRightPaneMaximizedRef.current = rightPaneMaximized;
  const terminalTransitionStyle = terminalLockStyleRef.current;

  useLayoutEffect(() => {
    if (!isAnyTransitioning) return;
    return terminalRegistry.suspendResize();
  }, [isAnyTransitioning]);

  const sidebarDragDeferRef = useRef<(() => void) | null>(null);
  const splitDragDeferRef = useRef<(() => void) | null>(null);

  const handleSidebarResizingChange = useCallback((resizing: boolean) => {
    if (resizing) {
      if (!sidebarDragDeferRef.current) {
        sidebarDragDeferRef.current = terminalRegistry.deferPtyResize();
      }
    } else {
      sidebarDragDeferRef.current?.();
      sidebarDragDeferRef.current = null;
    }
  }, []);

  const handleSplitResizingChange = useCallback((resizing: boolean) => {
    if (resizing) {
      if (!splitDragDeferRef.current) {
        splitDragDeferRef.current = terminalRegistry.deferPtyResize();
      }
    } else {
      splitDragDeferRef.current?.();
      splitDragDeferRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    sidebarDragDeferRef.current?.();
    sidebarDragDeferRef.current = null;
    splitDragDeferRef.current?.();
    splitDragDeferRef.current = null;
  }, []);

  const handleProjectBridge = useCallback((bridge: AiSidebarBridge) => {
    setProjectBridge(bridge);
  }, []);
  const handleTerminalBridge = useCallback((bridge: AiSidebarBridge) => {
    setTerminalBridge(bridge);
  }, []);
  const handleProjectChangesBridge = useCallback((bridge: AiAgentWorkspaceChangesBridge) => {
    setProjectChangesBridge(bridge);
  }, []);
  const handleTerminalChangesBridge = useCallback((bridge: AiAgentWorkspaceChangesBridge) => {
    setTerminalChangesBridge(bridge);
  }, []);

  const activeChangesBridge = activeLane === 'project' ? projectChangesBridge : terminalChangesBridge;
  const isRemoteBridgeTarget = Boolean(activeChangesBridge?.isRemoteTarget);
  const workspaceRoot = isRemoteBridgeTarget
    ? null
    : (activeChangesBridge?.workspaceRoot
      ?? (activeLane === 'project' ? selectedRoot : null));
  const sidebarHidden = sidebarPhase === 'closed';
  const terminalHidden = enabled && terminalPhase === 'closed';
  const gutterHidden = !enabled || terminalPhase === 'closed';
  const showingChangesTab = enabled && rightPaneTab === 'changes';
  const showingLauncherTab = enabled && !terminalHidden && rightPaneTab === 'launcher';
  const activeFileTab: AgentWorkspaceCompanionFileTab | null = enabled && rightPaneTab === 'file'
    ? (companionTabs.find((tab): tab is AgentWorkspaceCompanionFileTab => tab.kind === 'file' && tab.id === activeCompanionTabId)
      ?? companionTabs.find((tab): tab is AgentWorkspaceCompanionFileTab => tab.kind === 'file')
      ?? null)
    : null;
  const hidingTerminalContent = showingChangesTab || showingLauncherTab || Boolean(activeFileTab);
  const isRightMaximized = enabled && terminalOpen && rightPaneMaximized;

  useEffect(() => {
    if (section !== 'terminal' && useAgentWorkspaceStore.getState().enabled) {
      useAgentWorkspaceStore.getState().leave();
    }
  }, [section]);

  // Warn before window unload if any Agent Workspace editor document has unsaved edits,
  // even when the user has switched to Terminal, Changes, or Launcher tabs.
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      const docs = useCodeEditorDocumentStore.getState().documents;
      const hasDirty = Object.values(docs).some((doc) => doc.dirty);
      if (!hasDirty) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  return (
    <div className="agent-workspace-layout min-h-0 min-w-0 flex-1">
      <div className="flex h-full min-h-0 min-w-0">
        {sidebarRendered && (
          <>
            <div
              ref={sidebarRef}
              data-slot="agent-workspace-sidebar-pane"
              data-pane-transition={isSidebarTransitioning ? sidebarPhase : undefined}
              aria-hidden={sidebarHidden || sidebarPhase === 'closing' || undefined}
              inert={sidebarHidden || sidebarPhase === 'closing'}
              hidden={sidebarHidden}
              className={cn(
                'agent-workspace-sidebar-pane h-full min-h-0 shrink-0 overflow-hidden',
                sidebarHidden && 'hidden',
              )}
            >
              <div className="agent-workspace-sidebar-inner h-full min-h-0">
                <SurfaceVisibilityProvider visible={!sidebarHidden && sidebarPhase !== 'closing'}>
                  <AgentWorkspaceSidebar
                    projectBridge={projectBridge}
                    terminalBridge={terminalBridge}
                  />
                </SurfaceVisibilityProvider>
              </div>
            </div>
            <div
              data-slot="agent-workspace-sidebar-gutter"
              data-pane-transition={isSidebarTransitioning ? sidebarPhase : undefined}
              data-right-maximized={isRightMaximized || undefined}
              hidden={sidebarHidden}
              className={cn('agent-workspace-sidebar-gutter flex min-h-0 shrink-0', sidebarHidden && 'hidden')}
            >
              <AgentWorkspaceSidebarDivider onResizingChange={handleSidebarResizingChange} />
            </div>
          </>
        )}
        <div
          ref={frameRef}
          data-slot="agent-workspace-layout"
          data-agent-workspace={enabled || undefined}
          data-terminal-open={terminalOpen}
          data-right-maximized={isRightMaximized || undefined}
          data-sidebar-open={sidebarOpen}
          className="agent-workspace-frame relative flex h-full min-h-0 min-w-0 flex-1"
        >
          <div
            data-slot="agent-workspace-agent"
            hidden={!enabled || isRightMaximized}
            aria-hidden={(!enabled || isRightMaximized) || undefined}
            inert={!enabled || isRightMaximized}
            className={cn(
              'ai-panel-shell flex min-h-0 min-w-0 flex-1 overflow-hidden bg-card font-sans text-sm leading-[22px] text-foreground',
              (!enabled || isRightMaximized) && 'hidden',
            )}
          >
            <SurfaceVisibilityProvider visible={enabled && !isRightMaximized}>
              <AgentWorkspaceAgent
                onProjectBridge={handleProjectBridge}
                onTerminalBridge={handleTerminalBridge}
                onProjectChangesBridge={handleProjectChangesBridge}
                onTerminalChangesBridge={handleTerminalChangesBridge}
              />
            </SurfaceVisibilityProvider>
          </div>
          <div
            data-slot="agent-workspace-gutter"
            data-pane-transition={isTerminalTransitioning ? terminalPhase : undefined}
            aria-hidden={(gutterHidden || isRightMaximized) || undefined}
            hidden={gutterHidden || isRightMaximized}
            className={cn('agent-workspace-gutter flex min-h-0 shrink-0', (gutterHidden || isRightMaximized) && 'hidden')}
          >
            <AgentWorkspaceDivider onResizingChange={handleSplitResizingChange} />
          </div>
          <div
            ref={terminalRef}
            style={terminalTransitionStyle}
            data-slot="agent-workspace-terminal"
            data-pane-transition={isTerminalTransitioning ? terminalPhase : undefined}
            aria-hidden={terminalHidden || terminalPhase === 'closing' || undefined}
            inert={terminalHidden || terminalPhase === 'closing'}
            className={cn(
              'agent-workspace-terminal-pane flex min-h-0 min-w-0 flex-col overflow-hidden',
              enabled && 'bg-card',
              !enabled && 'flex-1',
              terminalHidden && 'hidden',
            )}
          >
            <div
              data-slot="agent-workspace-terminal-inner"
              className="agent-workspace-terminal-inner flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <SurfaceVisibilityProvider visible={!terminalHidden && terminalPhase !== 'closing'}>
                <AgentWorkspaceTerminalHeader changesSummary={activeChangesBridge?.changes.all ?? null} />
                <div
                  data-slot="agent-workspace-right-surface"
                  className={cn(
                    'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
                    enabled && 'bg-card',
                  )}
                >
                  {showingChangesTab && (
                    <AgentWorkspaceChangesPanel
                      bridge={activeChangesBridge}
                      workspaceRoot={workspaceRoot}
                      canPreviewFiles={!isRemoteBridgeTarget}
                    />
                  )}
                  {showingLauncherTab && (
                    <AgentWorkspaceNewTabPanel
                      changesSummary={activeChangesBridge?.changes.all ?? null}
                      workspaceRoot={workspaceRoot}
                      canPreviewFiles={!isRemoteBridgeTarget}
                      listFileReferences={activeChangesBridge?.listFileReferences}
                      projectBridge={projectBridge}
                      terminalBridge={terminalBridge}
                    />
                  )}
                  {activeFileTab && (
                    <Suspense fallback={null}>
                      <AgentWorkspaceFilePreviewPanel
                        path={activeFileTab.path}
                        title={activeFileTab.title}
                        workspaceRoot={workspaceRoot}
                        changesSummary={activeChangesBridge?.changes.all ?? null}
                      />
                    </Suspense>
                  )}
                  <div
                    data-slot="agent-workspace-terminal-content"
                    aria-hidden={hidingTerminalContent || undefined}
                    className={cn(
                      'flex min-h-0 min-w-0 flex-1 overflow-hidden',
                      hidingTerminalContent && 'hidden',
                    )}
                  >
                    <SurfaceVisibilityProvider visible={!hidingTerminalContent}>
                      {children}
                    </SurfaceVisibilityProvider>
                  </div>
                </div>
              </SurfaceVisibilityProvider>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
