import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { AiSidebarBridge } from '@/components/ai/workspace/ai-workspace-controller';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { useFocusStore, type FocusCompanionFileTab } from '@/stores/focusStore';
import { useAppStore } from '@/stores/appStore';
import { useWorkbenchWorkspaceStore } from '@/stores/workbenchWorkspaceStore';
import { cn } from '@/lib/utils';
import { FocusAgent, FocusDivider, FocusSidebarDivider } from './focus-workspace';
import { FocusChangesPanel, type AiFocusChangesBridge } from './focus-changes-panel';
import { FocusNewTabPanel } from './focus-new-tab-panel';
import { FocusSidebar } from './focus-sidebar';
import { FocusTerminalHeader } from './focus-terminal-header';
import './focus.css';

const FocusFilePreviewPanel = lazy(() =>
  import('./focus-file-preview-panel').then((module) => ({
    default: module.FocusFilePreviewPanel,
  })),
);

const PANE_OPEN_TRANSITION_MS = 200;
const PANE_CLOSE_TRANSITION_MS = 180;
const PANE_TRANSITION_FALLBACK_BUFFER_MS = 80;

type FocusPaneTransitionPhase =
  | 'closed'
  | 'opening-start'
  | 'opening'
  | 'open'
  | 'closing';

function canAnimateFocusPane(): boolean {
  if (typeof window === 'undefined' || typeof HTMLElement === 'undefined') return false;
  if (typeof HTMLElement.prototype.getAnimations !== 'function') return false;
  return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

function useFocusPaneTransition(
  open: boolean,
  enabled: boolean,
  elementRef: React.RefObject<HTMLElement | null>,
  instantKey?: string,
): FocusPaneTransitionPhase {
  const visible = enabled && open;
  const [phase, setPhase] = useState<FocusPaneTransitionPhase>(() => (visible ? 'open' : 'closed'));
  const [prev, setPrev] = useState({ open, enabled, instantKey });

  if (prev.open !== open || prev.enabled !== enabled || prev.instantKey !== instantKey) {
    const skipAnimation = prev.enabled !== enabled || prev.instantKey !== instantKey;
    setPrev({ open, enabled, instantKey });

    if (skipAnimation) {
      setPhase(visible ? 'open' : 'closed');
    } else if (open) {
      if (enabled && canAnimateFocusPane()) {
        setPhase((current) => (current === 'closing' ? 'opening' : 'opening-start'));
      } else {
        setPhase(visible ? 'open' : 'closed');
      }
    } else if (enabled && canAnimateFocusPane()) {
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
    const settled: FocusPaneTransitionPhase = expected === 'opening' ? 'open' : 'closed';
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

export function FocusLayout({ children }: { children: ReactNode }): ReactNode {
  const {
    enabled,
    hasOpened,
    activeLane,
    conversationSessionId,
    terminalOpen,
    rightPaneMaximized,
    rightPaneTab,
    companionTabs,
    activeCompanionTabId,
    sidebarOpen,
    sidebarWidth,
    split,
  } = useFocusStore();
  const section = useAppStore((s) => s.activeSection);
  const selectedRoot = useWorkbenchWorkspaceStore((s) => s.selectedRoot);
  const [projectBridge, setProjectBridge] = useState<AiSidebarBridge | null>(null);
  const [terminalBridge, setTerminalBridge] = useState<AiSidebarBridge | null>(null);
  const [projectChangesBridge, setProjectChangesBridge] = useState<AiFocusChangesBridge | null>(null);
  const [terminalChangesBridge, setTerminalChangesBridge] = useState<AiFocusChangesBridge | null>(null);
  const [resizing, setResizing] = useState(false);
  const [sidebarResizing, setSidebarResizing] = useState(false);

  const sidebarRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<HTMLDivElement>(null);

  const sidebarPhase = useFocusPaneTransition(sidebarOpen, enabled && hasOpened, sidebarRef);
  const terminalPhase = useFocusPaneTransition(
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

  useLayoutEffect(() => {
    const terminalNode = terminalRef.current;
    if (!terminalNode) return;
    if (!isTerminalTransitioning) {
      terminalNode.style.removeProperty('--focus-terminal-lock-width');
      terminalNode.style.removeProperty('--focus-terminal-lock-height');
      return;
    }
    const frameNode = frameRef.current;
    if (!frameNode) return;
    const rect = frameNode.getBoundingClientRect();
    const stacked = window.getComputedStyle(frameNode).flexDirection === 'column';
    if (stacked) {
      terminalNode.style.removeProperty('--focus-terminal-lock-width');
      const lockHeight = Math.round(rect.height * 0.4);
      if (lockHeight > 0) {
        terminalNode.style.setProperty('--focus-terminal-lock-height', `${lockHeight}px`);
      }
    } else {
      terminalNode.style.removeProperty('--focus-terminal-lock-height');
      const lockWidth = Math.round((1 - split) * rect.width - 1);
      if (lockWidth > 0) {
        terminalNode.style.setProperty('--focus-terminal-lock-width', `${lockWidth}px`);
      }
    }
  }, [isTerminalTransitioning, split]);

  useLayoutEffect(() => {
    if (!isAnyTransitioning) return;
    return terminalRegistry.suspendResize();
  }, [isAnyTransitioning]);

  const handleProjectBridge = useCallback((bridge: AiSidebarBridge) => {
    setProjectBridge(bridge);
  }, []);
  const handleTerminalBridge = useCallback((bridge: AiSidebarBridge) => {
    setTerminalBridge(bridge);
  }, []);
  const handleProjectChangesBridge = useCallback((bridge: AiFocusChangesBridge) => {
    setProjectChangesBridge(bridge);
  }, []);
  const handleTerminalChangesBridge = useCallback((bridge: AiFocusChangesBridge) => {
    setTerminalChangesBridge(bridge);
  }, []);

  const activeChangesBridge = activeLane === 'project' ? projectChangesBridge : terminalChangesBridge;
  const isRemoteBridgeTarget = Boolean(activeChangesBridge?.isRemoteTarget);
  const workspaceRoot = isRemoteBridgeTarget
    ? null
    : (activeChangesBridge?.workspaceRoot
      ?? (activeLane === 'project' ? selectedRoot : null));
  const sidebarRendered = enabled && hasOpened;
  const sidebarHidden = sidebarPhase === 'closed';
  const terminalHidden = enabled && terminalPhase === 'closed';
  const gutterHidden = !enabled || terminalPhase === 'closed';
  const showingChangesTab = enabled && rightPaneTab === 'changes';
  const showingLauncherTab = enabled && !terminalHidden && rightPaneTab === 'launcher';
  const activeFileTab: FocusCompanionFileTab | null = enabled && rightPaneTab === 'file'
    ? (companionTabs.find((tab): tab is FocusCompanionFileTab => tab.kind === 'file' && tab.id === activeCompanionTabId)
      ?? companionTabs.find((tab): tab is FocusCompanionFileTab => tab.kind === 'file')
      ?? null)
    : null;
  const hidingTerminalContent = showingChangesTab || showingLauncherTab || Boolean(activeFileTab);
  const isRightMaximized = enabled && terminalOpen && rightPaneMaximized;

  useEffect(() => {
    if (section !== 'terminal' && useFocusStore.getState().enabled) {
      useFocusStore.getState().leave();
    }
  }, [section]);

  return (
    <div
      className="focus-layout min-h-0 min-w-0 flex-1"
      data-sidebar-resizing={sidebarResizing || undefined}
      style={{ '--focus-sidebar-width': `${sidebarWidth}px` } as CSSProperties}
    >
      <div className="flex h-full min-h-0 min-w-0">
        {sidebarRendered && (
          <>
            <div
              ref={sidebarRef}
              data-slot="focus-sidebar-pane"
              data-pane-transition={isSidebarTransitioning ? sidebarPhase : undefined}
              aria-hidden={sidebarHidden || sidebarPhase === 'closing' || undefined}
              inert={sidebarHidden || sidebarPhase === 'closing'}
              hidden={sidebarHidden}
              className={cn(
                'focus-sidebar-pane h-full min-h-0 shrink-0 overflow-hidden',
                sidebarHidden && 'hidden',
              )}
            >
              <div className="focus-sidebar-inner h-full min-h-0">
                <FocusSidebar
                  projectBridge={projectBridge}
                  terminalBridge={terminalBridge}
                />
              </div>
            </div>
            <div
              data-slot="focus-sidebar-gutter"
              data-pane-transition={isSidebarTransitioning ? sidebarPhase : undefined}
              data-right-maximized={isRightMaximized || undefined}
              hidden={sidebarHidden}
              className={cn('focus-sidebar-gutter flex min-h-0 shrink-0', sidebarHidden && 'hidden')}
            >
              <FocusSidebarDivider onResizingChange={setSidebarResizing} />
            </div>
          </>
        )}
        <div
          ref={frameRef}
          data-slot="focus-layout"
          data-focus={enabled || undefined}
          data-terminal-open={terminalOpen}
          data-right-maximized={isRightMaximized || undefined}
          data-sidebar-open={sidebarOpen}
          data-resizing={resizing || undefined}
          className="focus-frame relative flex h-full min-h-0 min-w-0 flex-1"
          style={{
            '--focus-agent-width': `${split * 100}%`,
            '--focus-split': String(split),
          } as CSSProperties}
        >
          <div
            data-slot="focus-agent"
            hidden={!enabled || isRightMaximized}
            aria-hidden={(!enabled || isRightMaximized) || undefined}
            inert={!enabled || isRightMaximized}
            className={cn(
              'ai-panel-shell flex min-h-0 min-w-0 flex-1 overflow-hidden bg-card font-sans text-sm leading-[22px] text-foreground',
              (!enabled || isRightMaximized) && 'hidden',
            )}
          >
            <FocusAgent
              onProjectBridge={handleProjectBridge}
              onTerminalBridge={handleTerminalBridge}
              onProjectChangesBridge={handleProjectChangesBridge}
              onTerminalChangesBridge={handleTerminalChangesBridge}
            />
          </div>
          <div
            data-slot="focus-gutter"
            data-pane-transition={isTerminalTransitioning ? terminalPhase : undefined}
            aria-hidden={(gutterHidden || isRightMaximized) || undefined}
            hidden={gutterHidden || isRightMaximized}
            className={cn('focus-gutter flex min-h-0 shrink-0', (gutterHidden || isRightMaximized) && 'hidden')}
          >
            <FocusDivider onResizingChange={setResizing} />
          </div>
          <div
            ref={terminalRef}
            data-slot="focus-terminal"
            data-pane-transition={isTerminalTransitioning ? terminalPhase : undefined}
            aria-hidden={terminalHidden || terminalPhase === 'closing' || undefined}
            inert={terminalHidden || terminalPhase === 'closing'}
            className={cn(
              'focus-terminal-pane flex min-h-0 min-w-0 flex-col overflow-hidden',
              enabled && 'bg-card',
              !enabled && 'flex-1',
              terminalHidden && 'hidden',
            )}
          >
            <div
              data-slot="focus-terminal-inner"
              className="focus-terminal-inner flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <FocusTerminalHeader changesSummary={activeChangesBridge?.changes.all ?? null} />
              <div
                data-slot="focus-right-surface"
                className={cn(
                  'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
                  enabled && 'bg-card',
                )}
              >
                {showingChangesTab && (
                  <FocusChangesPanel
                    bridge={activeChangesBridge}
                    workspaceRoot={workspaceRoot}
                    canPreviewFiles={!isRemoteBridgeTarget}
                  />
                )}
                {showingLauncherTab && (
                  <FocusNewTabPanel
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
                    <FocusFilePreviewPanel
                      path={activeFileTab.path}
                      title={activeFileTab.title}
                      workspaceRoot={workspaceRoot}
                      changesSummary={activeChangesBridge?.changes.all ?? null}
                    />
                  </Suspense>
                )}
                <div
                  data-slot="focus-terminal-content"
                  aria-hidden={hidingTerminalContent || undefined}
                  className={cn(
                    'flex min-h-0 min-w-0 flex-1 overflow-hidden',
                    hidingTerminalContent && 'hidden',
                  )}
                >
                  {children}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
