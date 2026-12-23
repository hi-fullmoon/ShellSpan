import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { AiSidebarBridge } from '@/components/ai/workspace/ai-workspace-controller';
import type { AiAgentWorkspaceChangesBridge } from './agent-workspace-changes-panel';
import {
  AGENT_WORKSPACE_SIDEBAR_MAX_WIDTH,
  AGENT_WORKSPACE_SIDEBAR_MIN_WIDTH,
  useAgentWorkspaceStore,
} from '@/stores/agentWorkspaceStore';
import { useI18n } from '@/hooks/useI18n';
import '@/components/ai/styles/styles.css';
import { RESIZABLE_HANDLE_CLASS_NAME } from '@/components/ui/resizable';
import { Skeleton } from '@/components/ui/skeleton';
import { splitPaneDividerClassName } from '@/components/ui/split-pane';
import { SurfaceVisibilityProvider } from '@/components/ui/surface-visibility';
import { cn } from '@/lib/utils';

let aiWorkspaceControllerPromise: Promise<{ default: typeof import('@/components/ai/workspace/ai-workspace-controller').AiWorkspaceController }> | null = null;

function loadAiWorkspaceController() {
  if (!aiWorkspaceControllerPromise) {
    aiWorkspaceControllerPromise = import('@/components/ai/workspace/ai-workspace-controller').then((m) => ({
      default: m.AiWorkspaceController,
    }));
  }
  return aiWorkspaceControllerPromise;
}

export function preloadAiWorkspaceController(): void {
  void loadAiWorkspaceController().catch(() => {
    aiWorkspaceControllerPromise = null;
  });
}

const AiWorkspaceController = lazy(loadAiWorkspaceController);

function AgentWorkspaceAgentLoading({ label }: { readonly label: string }): React.ReactNode {
  const skeletonFill = 'bg-foreground/[0.08] dark:bg-foreground/[0.12]';
  return (
    <div
      data-slot="agent-workspace-agent-loading"
      role="status"
      aria-label={label}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-card"
    >
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-app-border/50 px-3">
        <Skeleton className={cn('size-5 rounded-md', skeletonFill)} />
        <Skeleton className={cn('h-3.5 w-32 rounded', skeletonFill)} />
      </div>
      <div className="flex min-h-0 flex-1 flex-col justify-end px-4 pb-5">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 rounded-2xl border border-app-border/50 bg-muted/25 p-3.5">
          <Skeleton className={cn('h-3.5 w-40 rounded', skeletonFill)} />
          <div className="flex items-center justify-between pt-4">
            <div className="flex items-center gap-2">
              <Skeleton className={cn('h-5 w-16 rounded-md', skeletonFill)} />
              <Skeleton className={cn('h-5 w-20 rounded-md', skeletonFill)} />
            </div>
            <Skeleton className={cn('size-7 rounded-full', skeletonFill)} />
          </div>
        </div>
      </div>
    </div>
  );
}

export interface AgentWorkspaceAgentProps {
  readonly onProjectBridge?: (bridge: AiSidebarBridge) => void;
  readonly onTerminalBridge?: (bridge: AiSidebarBridge) => void;
  readonly onProjectChangesBridge?: (bridge: AiAgentWorkspaceChangesBridge) => void;
  readonly onTerminalChangesBridge?: (bridge: AiAgentWorkspaceChangesBridge) => void;
}

export function AgentWorkspaceAgent({
  onProjectBridge,
  onTerminalBridge,
  onProjectChangesBridge,
  onTerminalChangesBridge,
}: AgentWorkspaceAgentProps = {}): React.ReactNode {
  const { t } = useI18n();
  const enabled = useAgentWorkspaceStore((state) => state.enabled);
  const hasOpened = useAgentWorkspaceStore((state) => state.hasOpened);
  const activeLane = useAgentWorkspaceStore((state) => state.activeLane);

  if (!hasOpened) return null;

  return (
    <div
      data-slot="agent-workspace-agent-shell"
      data-active-lane={activeLane}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <Suspense fallback={<AgentWorkspaceAgentLoading label={t('common.loading')} />}>
        <div
          data-slot="agent-workspace-lane-project"
          hidden={activeLane !== 'project'}
          aria-hidden={activeLane !== 'project' || undefined}
          inert={activeLane !== 'project'}
          className={cn(
            'flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
            activeLane !== 'project' && 'hidden',
          )}
        >
          <SurfaceVisibilityProvider visible={activeLane === 'project'}>
            <AiWorkspaceController
              scope="workbench"
              agentWorkspaceMode
              active={enabled && activeLane === 'project'}
              onSidebarBridge={onProjectBridge}
              onChangesBridge={onProjectChangesBridge}
            />
          </SurfaceVisibilityProvider>
        </div>
        <div
          data-slot="agent-workspace-lane-terminal"
          hidden={activeLane !== 'terminal'}
          aria-hidden={activeLane !== 'terminal' || undefined}
          inert={activeLane !== 'terminal'}
          className={cn(
            'flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
            activeLane !== 'terminal' && 'hidden',
          )}
        >
          <SurfaceVisibilityProvider visible={activeLane === 'terminal'}>
            <AiWorkspaceController
              scope="terminal"
              agentWorkspaceMode
              active={enabled && activeLane === 'terminal'}
              onSidebarBridge={onTerminalBridge}
              onChangesBridge={onTerminalChangesBridge}
            />
          </SurfaceVisibilityProvider>
        </div>
      </Suspense>
    </div>
  );
}

const DEFAULT_AGENT_WORKSPACE_SPLIT = 0.6;
const AGENT_WORKSPACE_SPLIT_MIN = 0.3;
const AGENT_WORKSPACE_SPLIT_MAX = 0.75;
const DEFAULT_AGENT_WORKSPACE_SIDEBAR_WIDTH = 256;
const AGENT_WORKSPACE_ROW_BREAKPOINT_PX = 640;
const AI_WORKSPACE_COMPACT_GUARD_PX = 421;

/**
 * Pause `@container/ai-workspace` style re-evaluation while dragging panes wide enough
 * that no compact `@max-*` rules are active, locking `--ai-shell-clearance` so there is
 * zero layout shift on pointerdown.
 */
function freezeAgentContainersDuringDrag(scope: HTMLElement): () => void {
  const roots = Array.from(scope.querySelectorAll<HTMLElement>('[data-slot="ai-workspace-root"]'));
  const frozen: Array<{ readonly node: HTMLElement; readonly prevClearance: string }> = [];
  for (const root of roots) {
    if (root.clientWidth <= AI_WORKSPACE_COMPACT_GUARD_PX) continue;
    const prevClearance = root.style.getPropertyValue('--ai-shell-clearance');
    const computedClearance = window.getComputedStyle(root).getPropertyValue('--ai-shell-clearance').trim();
    if (computedClearance) {
      root.style.setProperty('--ai-shell-clearance', computedClearance);
    }
    root.setAttribute('data-drag-freeze-container', 'true');
    frozen.push({ node: root, prevClearance });
  }
  return () => {
    for (const { node, prevClearance } of frozen) {
      node.removeAttribute('data-drag-freeze-container');
      if (prevClearance) node.style.setProperty('--ai-shell-clearance', prevClearance);
      else node.style.removeProperty('--ai-shell-clearance');
    }
  };
}

export interface AgentWorkspaceDividerProps {
  readonly onResizingChange?: (resizing: boolean) => void;
}

/** The existing terminal stays at the same React position while this gutter resizes its columns. */
export function AgentWorkspaceDivider({ onResizingChange }: AgentWorkspaceDividerProps = {}): React.ReactNode {
  const split = useAgentWorkspaceStore((s) => s.split);
  const drag = useRef<{
    pointer: number;
    element: HTMLElement;
    terminalPane: HTMLElement | null;
    handle: HTMLElement;
    left: number;
    width: number;
    frame: number | null;
    pendingSplit: number | null;
    lastAppliedSplit: number | null;
    restoreContainers: () => void;
  } | null>(null);
  const [separatorState, setSeparatorState] = useState<'hover' | 'active'>();
  const { t } = useI18n();
  const flushDrag = (state: NonNullable<typeof drag.current>): void => {
    if (state.frame !== null) {
      window.cancelAnimationFrame(state.frame);
      state.frame = null;
    }
    if (state.pendingSplit === null) return;
    const nextSplit = state.pendingSplit;
    state.pendingSplit = null;
    if (state.lastAppliedSplit === nextSplit) return;
    state.lastAppliedSplit = nextSplit;
    if (state.terminalPane) {
      state.terminalPane.style.width = `${Math.max(0, Math.round((1 - nextSplit) * state.width - 1))}px`;
    }
    state.handle.setAttribute('aria-valuenow', String(Math.round(nextSplit * 100)));
  };
  const endDrag = (hovered = false): void => {
    const state = drag.current;
    drag.current = null;
    if (state) {
      flushDrag(state);
      if (state.terminalPane) {
        if (state.lastAppliedSplit !== null) {
          state.terminalPane.style.setProperty('--agent-workspace-split', String(state.lastAppliedSplit));
        }
        state.terminalPane.style.width = '';
      }
      state.element.removeAttribute('data-resizing');
      state.restoreContainers();
      if (state.lastAppliedSplit !== null) {
        useAgentWorkspaceStore.getState().setSplit(state.lastAppliedSplit);
      }
    }
    setSeparatorState(hovered ? 'hover' : undefined);
    onResizingChange?.(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };
  useEffect(() => () => {
    const state = drag.current;
    drag.current = null;
    if (state) {
      if (state.frame !== null) window.cancelAnimationFrame(state.frame);
      if (state.terminalPane) state.terminalPane.style.width = '';
      state.element.removeAttribute('data-resizing');
      state.restoreContainers();
    }
    onResizingChange?.(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, [onResizingChange]);
  return <div data-slot="agent-workspace-divider" role="separator" tabIndex={0} aria-label={t('agentWorkspace.resize')}
    aria-orientation="vertical" aria-valuemin={30} aria-valuemax={75} aria-valuenow={Math.round(split * 100)}
    data-separator={separatorState}
    className={cn(RESIZABLE_HANDLE_CLASS_NAME, splitPaneDividerClassName('horizontal', 'default'), 'cursor-col-resize touch-none before:absolute before:inset-y-0 before:left-1/2 before:w-1.5 before:-translate-x-1/2')}
    onPointerEnter={() => { if (!drag.current) setSeparatorState('hover'); }}
    onPointerLeave={() => { if (!drag.current) setSeparatorState(undefined); }}
    onDoubleClick={() => useAgentWorkspaceStore.getState().setSplit(DEFAULT_AGENT_WORKSPACE_SPLIT)}
    onPointerDown={(e) => {
      if (e.button !== 0) return;
      const element = e.currentTarget.closest<HTMLElement>('[data-slot="agent-workspace-layout"]');
      if (!element) return;
      const rect = element.getBoundingClientRect();
      if (!rect.width) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      const terminalPane = element.querySelector<HTMLElement>('[data-slot="agent-workspace-terminal"]');
      const restoreContainers = freezeAgentContainersDuringDrag(element);
      element.setAttribute('data-resizing', 'true');
      drag.current = {
        pointer: e.pointerId,
        element,
        terminalPane,
        handle: e.currentTarget,
        left: rect.left,
        width: rect.width,
        frame: null,
        pendingSplit: null,
        lastAppliedSplit: null,
        restoreContainers,
      };
      setSeparatorState('active');
      onResizingChange?.(true);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    }}
    onPointerMove={(e) => {
      const state = drag.current;
      if (state?.pointer !== e.pointerId) return;
      const clamped = Math.max(
        AGENT_WORKSPACE_SPLIT_MIN,
        Math.min(AGENT_WORKSPACE_SPLIT_MAX, (e.clientX - state.left) / state.width),
      );
      if (clamped === state.pendingSplit || (state.pendingSplit === null && clamped === state.lastAppliedSplit)) {
        return;
      }
      state.pendingSplit = clamped;
      if (state.frame === null) {
        state.frame = window.requestAnimationFrame(() => {
          if (drag.current !== state) return;
          state.frame = null;
          flushDrag(state);
        });
      }
    }}
    onPointerUp={(e) => {
      if (drag.current?.pointer === e.pointerId) {
        endDrag(e.currentTarget.matches(':hover'));
      }
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    }}
    onLostPointerCapture={() => { if (drag.current) endDrag(false); }}
    onPointerCancel={() => { if (drag.current) endDrag(false); }}
    onKeyDown={(e) => { const next = e.key === 'ArrowLeft' ? split - 0.03 : e.key === 'ArrowRight' ? split + 0.03 : e.key === 'Home' ? AGENT_WORKSPACE_SPLIT_MIN : e.key === 'End' ? AGENT_WORKSPACE_SPLIT_MAX : null; if (next !== null) { e.preventDefault(); useAgentWorkspaceStore.getState().setSplit(next); } }} />;
}

export interface AgentWorkspaceSidebarDividerProps {
  readonly onResizingChange?: (resizing: boolean) => void;
}

export function AgentWorkspaceSidebarDivider({ onResizingChange }: AgentWorkspaceSidebarDividerProps = {}): React.ReactNode {
  const sidebarWidth = useAgentWorkspaceStore((s) => s.sidebarWidth);
  const drag = useRef<{
    pointer: number;
    element: HTMLElement;
    sidebarPane: HTMLElement | null;
    handle: HTMLElement;
    left: number;
    maxAvailable: number;
    frame: number | null;
    pendingWidth: number | null;
    lastAppliedWidth: number | null;
    restoreContainers: () => void;
  } | null>(null);
  const [separatorState, setSeparatorState] = useState<'hover' | 'active'>();
  const { t } = useI18n();
  const flushDrag = (state: NonNullable<typeof drag.current>): void => {
    if (state.frame !== null) {
      window.cancelAnimationFrame(state.frame);
      state.frame = null;
    }
    if (state.pendingWidth === null) return;
    const nextWidth = state.pendingWidth;
    state.pendingWidth = null;
    if (state.lastAppliedWidth === nextWidth) return;
    state.lastAppliedWidth = nextWidth;
    if (state.sidebarPane) {
      state.sidebarPane.style.width = `${nextWidth}px`;
    }
    state.handle.setAttribute('aria-valuenow', String(nextWidth));
  };
  const endDrag = (hovered = false): void => {
    const state = drag.current;
    drag.current = null;
    if (state) {
      flushDrag(state);
      if (state.sidebarPane) {
        if (state.lastAppliedWidth !== null) {
          state.sidebarPane.style.setProperty('--agent-workspace-sidebar-width', `${state.lastAppliedWidth}px`);
        }
        state.sidebarPane.style.width = '';
      }
      state.element.removeAttribute('data-sidebar-resizing');
      state.restoreContainers();
      if (state.lastAppliedWidth !== null) {
        useAgentWorkspaceStore.getState().setSidebarWidth(state.lastAppliedWidth);
      }
    }
    setSeparatorState(hovered ? 'hover' : undefined);
    onResizingChange?.(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };
  useEffect(() => () => {
    const state = drag.current;
    drag.current = null;
    if (state) {
      if (state.frame !== null) window.cancelAnimationFrame(state.frame);
      if (state.sidebarPane) state.sidebarPane.style.width = '';
      state.element.removeAttribute('data-sidebar-resizing');
      state.restoreContainers();
    }
    onResizingChange?.(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, [onResizingChange]);
  return (
    <div
      data-slot="agent-workspace-sidebar-divider"
      role="separator"
      tabIndex={0}
      aria-label={t('agentWorkspace.sidebar.resize')}
      aria-orientation="vertical"
      aria-valuemin={AGENT_WORKSPACE_SIDEBAR_MIN_WIDTH}
      aria-valuemax={AGENT_WORKSPACE_SIDEBAR_MAX_WIDTH}
      aria-valuenow={sidebarWidth}
      data-separator={separatorState}
      className={cn(
        RESIZABLE_HANDLE_CLASS_NAME,
        splitPaneDividerClassName('horizontal', 'default'),
        'cursor-col-resize touch-none before:absolute before:inset-y-0 before:left-1/2 before:w-1.5 before:-translate-x-1/2',
      )}
      onPointerEnter={() => { if (!drag.current) setSeparatorState('hover'); }}
      onPointerLeave={() => { if (!drag.current) setSeparatorState(undefined); }}
      onDoubleClick={() => useAgentWorkspaceStore.getState().setSidebarWidth(DEFAULT_AGENT_WORKSPACE_SIDEBAR_WIDTH)}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const element = e.currentTarget.closest<HTMLElement>('.agent-workspace-layout');
        if (!element) return;
        const rect = element.getBoundingClientRect();
        if (!rect.width) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        const sidebarPane = element.querySelector<HTMLElement>('[data-slot="agent-workspace-sidebar-pane"]');
        const workspaceFrame = element.querySelector<HTMLElement>('[data-slot="agent-workspace-layout"]');
        const isRowFrame = (workspaceFrame?.getBoundingClientRect().width ?? 0) > AGENT_WORKSPACE_ROW_BREAKPOINT_PX;
        const restoreContainers = freezeAgentContainersDuringDrag(element);
        element.setAttribute('data-sidebar-resizing', isRowFrame ? 'row' : 'true');
        const responsiveCap = rect.width <= 700
          ? 200
          : rect.width <= 960
            ? 240
            : AGENT_WORKSPACE_SIDEBAR_MAX_WIDTH;
        const maxAvailable = Math.min(
          responsiveCap,
          Math.max(AGENT_WORKSPACE_SIDEBAR_MIN_WIDTH, rect.width - 360),
        );
        drag.current = {
          pointer: e.pointerId,
          element,
          sidebarPane,
          handle: e.currentTarget,
          left: rect.left,
          maxAvailable,
          frame: null,
          pendingWidth: null,
          lastAppliedWidth: null,
          restoreContainers,
        };
        setSeparatorState('active');
        onResizingChange?.(true);
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
      }}
      onPointerMove={(e) => {
        const state = drag.current;
        if (state?.pointer !== e.pointerId) return;
        const clamped = Math.round(
          Math.max(AGENT_WORKSPACE_SIDEBAR_MIN_WIDTH, Math.min(state.maxAvailable, e.clientX - state.left)),
        );
        if (clamped === state.pendingWidth || (state.pendingWidth === null && clamped === state.lastAppliedWidth)) {
          return;
        }
        state.pendingWidth = clamped;
        if (state.frame === null) {
          state.frame = window.requestAnimationFrame(() => {
            if (drag.current !== state) return;
            state.frame = null;
            flushDrag(state);
          });
        }
      }}
      onPointerUp={(e) => {
        if (drag.current?.pointer === e.pointerId) {
          endDrag(e.currentTarget.matches(':hover'));
        }
        if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
      }}
      onLostPointerCapture={() => {
        if (drag.current) endDrag(false);
      }}
      onPointerCancel={() => {
        if (drag.current) endDrag(false);
      }}
      onKeyDown={(e) => {
        const next = e.key === 'ArrowLeft'
          ? sidebarWidth - 16
          : e.key === 'ArrowRight'
            ? sidebarWidth + 16
            : e.key === 'Home'
              ? AGENT_WORKSPACE_SIDEBAR_MIN_WIDTH
              : e.key === 'End'
                ? AGENT_WORKSPACE_SIDEBAR_MAX_WIDTH
                : null;
        if (next !== null) {
          e.preventDefault();
          const containerWidth = e.currentTarget.closest<HTMLElement>('.agent-workspace-layout')?.getBoundingClientRect().width ?? 0;
          const clamped = containerWidth > 0
            ? Math.min(next, Math.max(AGENT_WORKSPACE_SIDEBAR_MIN_WIDTH, containerWidth - 360))
            : next;
          useAgentWorkspaceStore.getState().setSidebarWidth(clamped);
        }
      }}
    />
  );
}
