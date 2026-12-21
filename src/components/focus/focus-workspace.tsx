import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { AiSidebarBridge } from '@/components/ai/workspace/ai-workspace-controller';
import type { AiFocusChangesBridge } from './focus-changes-panel';
import {
  FOCUS_SIDEBAR_MAX_WIDTH,
  FOCUS_SIDEBAR_MIN_WIDTH,
  useFocusStore,
} from '@/stores/focusStore';
import { useI18n } from '@/hooks/useI18n';
import '@/components/ai/styles/styles.css';
import { RESIZABLE_HANDLE_CLASS_NAME } from '@/components/ui/resizable';
import { splitPaneDividerClassName } from '@/components/ui/split-pane';
import { cn } from '@/lib/utils';

const AiWorkspaceController = lazy(() =>
  import('@/components/ai/workspace/ai-workspace-controller').then((m) => ({
    default: m.AiWorkspaceController,
  })),
);

export interface FocusAgentProps {
  readonly onProjectBridge?: (bridge: AiSidebarBridge) => void;
  readonly onTerminalBridge?: (bridge: AiSidebarBridge) => void;
  readonly onProjectChangesBridge?: (bridge: AiFocusChangesBridge) => void;
  readonly onTerminalChangesBridge?: (bridge: AiFocusChangesBridge) => void;
}

export function FocusAgent({
  onProjectBridge,
  onTerminalBridge,
  onProjectChangesBridge,
  onTerminalChangesBridge,
}: FocusAgentProps = {}): React.ReactNode {
  const enabled = useFocusStore((state) => state.enabled);
  const hasOpened = useFocusStore((state) => state.hasOpened);
  const activeLane = useFocusStore((state) => state.activeLane);

  if (!hasOpened) return null;

  return (
    <div
      data-slot="focus-agent-shell"
      data-active-lane={activeLane}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <Suspense fallback={null}>
        <div
          data-slot="focus-lane-project"
          hidden={activeLane !== 'project'}
          aria-hidden={activeLane !== 'project' || undefined}
          inert={activeLane !== 'project'}
          className={cn(
            'flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
            activeLane !== 'project' && 'hidden',
          )}
        >
          <AiWorkspaceController
            scope="workbench"
            focusMode
            active={enabled && activeLane === 'project'}
            onSidebarBridge={onProjectBridge}
            onChangesBridge={onProjectChangesBridge}
          />
        </div>
        <div
          data-slot="focus-lane-terminal"
          hidden={activeLane !== 'terminal'}
          aria-hidden={activeLane !== 'terminal' || undefined}
          inert={activeLane !== 'terminal'}
          className={cn(
            'flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
            activeLane !== 'terminal' && 'hidden',
          )}
        >
          <AiWorkspaceController
            scope="terminal"
            focusMode
            active={enabled && activeLane === 'terminal'}
            onSidebarBridge={onTerminalBridge}
            onChangesBridge={onTerminalChangesBridge}
          />
        </div>
      </Suspense>
    </div>
  );
}

const DEFAULT_FOCUS_SPLIT = 0.6;
const DEFAULT_FOCUS_SIDEBAR_WIDTH = 256;

export interface FocusDividerProps {
  readonly onResizingChange?: (resizing: boolean) => void;
}

/** The existing terminal stays at the same React position while this gutter resizes its columns. */
export function FocusDivider({ onResizingChange }: FocusDividerProps = {}): React.ReactNode {
  const split = useFocusStore((s) => s.split);
  const drag = useRef<{ pointer: number; element: HTMLElement } | null>(null);
  const [separatorState, setSeparatorState] = useState<'hover' | 'active'>();
  const { t } = useI18n();
  const endDrag = (hovered = false): void => {
    drag.current = null;
    setSeparatorState(hovered ? 'hover' : undefined);
    onResizingChange?.(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };
  useEffect(() => () => {
    drag.current = null;
    onResizingChange?.(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, [onResizingChange]);
  return <div data-slot="focus-divider" role="separator" tabIndex={0} aria-label={t('focus.resize')}
    aria-orientation="vertical" aria-valuemin={30} aria-valuemax={75} aria-valuenow={Math.round(split * 100)}
    data-separator={separatorState}
    className={cn(RESIZABLE_HANDLE_CLASS_NAME, splitPaneDividerClassName('horizontal', 'default'), 'cursor-col-resize touch-none before:absolute before:inset-y-0 before:left-1/2 before:w-1.5 before:-translate-x-1/2')}
    onPointerEnter={() => { if (!drag.current) setSeparatorState('hover'); }}
    onPointerLeave={() => { if (!drag.current) setSeparatorState(undefined); }}
    onDoubleClick={() => useFocusStore.getState().setSplit(DEFAULT_FOCUS_SPLIT)}
    onPointerDown={(e) => {
      if (e.button !== 0) return;
      const element = e.currentTarget.closest<HTMLElement>('[data-slot="focus-layout"]');
      if (!element) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { pointer: e.pointerId, element };
      setSeparatorState('active');
      onResizingChange?.(true);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    }}
    onPointerMove={(e) => { if (drag.current?.pointer !== e.pointerId) return; const rect = drag.current.element.getBoundingClientRect(); if (rect.width) useFocusStore.getState().setSplit((e.clientX - rect.left) / rect.width); }}
    onPointerUp={(e) => {
      endDrag(e.currentTarget.matches(':hover'));
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    }}
    onLostPointerCapture={() => { if (drag.current) endDrag(false); }}
    onPointerCancel={() => endDrag(false)}
    onKeyDown={(e) => { const next = e.key === 'ArrowLeft' ? split - 0.03 : e.key === 'ArrowRight' ? split + 0.03 : e.key === 'Home' ? 0.3 : e.key === 'End' ? 0.75 : null; if (next !== null) { e.preventDefault(); useFocusStore.getState().setSplit(next); } }} />;
}

export interface FocusSidebarDividerProps {
  readonly onResizingChange?: (resizing: boolean) => void;
}

export function FocusSidebarDivider({ onResizingChange }: FocusSidebarDividerProps = {}): React.ReactNode {
  const sidebarWidth = useFocusStore((s) => s.sidebarWidth);
  const drag = useRef<{ pointer: number; element: HTMLElement } | null>(null);
  const [separatorState, setSeparatorState] = useState<'hover' | 'active'>();
  const { t } = useI18n();
  const endDrag = (hovered = false): void => {
    drag.current = null;
    setSeparatorState(hovered ? 'hover' : undefined);
    onResizingChange?.(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };
  useEffect(() => () => {
    drag.current = null;
    onResizingChange?.(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, [onResizingChange]);
  return (
    <div
      data-slot="focus-sidebar-divider"
      role="separator"
      tabIndex={0}
      aria-label={t('focus.sidebar.resize')}
      aria-orientation="vertical"
      aria-valuemin={FOCUS_SIDEBAR_MIN_WIDTH}
      aria-valuemax={FOCUS_SIDEBAR_MAX_WIDTH}
      aria-valuenow={sidebarWidth}
      data-separator={separatorState}
      className={cn(
        RESIZABLE_HANDLE_CLASS_NAME,
        splitPaneDividerClassName('horizontal', 'default'),
        'cursor-col-resize touch-none before:absolute before:inset-y-0 before:left-1/2 before:w-1.5 before:-translate-x-1/2',
      )}
      onPointerEnter={() => { if (!drag.current) setSeparatorState('hover'); }}
      onPointerLeave={() => { if (!drag.current) setSeparatorState(undefined); }}
      onDoubleClick={() => useFocusStore.getState().setSidebarWidth(DEFAULT_FOCUS_SIDEBAR_WIDTH)}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const element = e.currentTarget.closest<HTMLElement>('.focus-layout');
        if (!element) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { pointer: e.pointerId, element };
        setSeparatorState('active');
        onResizingChange?.(true);
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
      }}
      onPointerMove={(e) => {
        if (drag.current?.pointer !== e.pointerId) return;
        const rect = drag.current.element.getBoundingClientRect();
        if (!rect.width) return;
        const maxAvailable = Math.max(FOCUS_SIDEBAR_MIN_WIDTH, rect.width - 360);
        useFocusStore.getState().setSidebarWidth(Math.min(e.clientX - rect.left, maxAvailable));
      }}
      onPointerUp={(e) => {
        endDrag(e.currentTarget.matches(':hover'));
        if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
      }}
      onLostPointerCapture={() => {
        if (drag.current) endDrag(false);
      }}
      onPointerCancel={() => endDrag(false)}
      onKeyDown={(e) => {
        const next = e.key === 'ArrowLeft'
          ? sidebarWidth - 16
          : e.key === 'ArrowRight'
            ? sidebarWidth + 16
            : e.key === 'Home'
              ? FOCUS_SIDEBAR_MIN_WIDTH
              : e.key === 'End'
                ? FOCUS_SIDEBAR_MAX_WIDTH
                : null;
        if (next !== null) {
          e.preventDefault();
          const containerWidth = e.currentTarget.closest<HTMLElement>('.focus-layout')?.getBoundingClientRect().width ?? 0;
          const clamped = containerWidth > 0
            ? Math.min(next, Math.max(FOCUS_SIDEBAR_MIN_WIDTH, containerWidth - 360))
            : next;
          useFocusStore.getState().setSidebarWidth(clamped);
        }
      }}
    />
  );
}
