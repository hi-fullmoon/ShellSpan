import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Drawer, DrawerContent, DrawerTitle } from '@/components/ui/drawer';
import { SurfaceVisibilityProvider } from '@/components/ui/surface-visibility';
import { TooltipProvider } from '@/components/ui/tooltip';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { useI18n } from '@/hooks/useI18n';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAppStore } from '@/stores/appStore';
import type { AppSection } from '@/types';
import {
  TerminalAgentController,
  WorkbenchAskController,
} from './workspace/ai-workspace-controller';
import './styles/styles.css';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { readLocalState, saveLocalState } from '@/lib/preferences/local-state';

const AI_PANEL_DEFAULT_WIDTH = 400;
const AI_PANEL_MIN_WIDTH = 320;
const AI_PANEL_MAX_WIDTH = 720;
const MAIN_CONTENT_MIN_WIDTH = 480;
const AI_PANEL_KEYBOARD_RESIZE_STEP = 24;
const AI_PANEL_WIDTH_STORAGE_KEY = 'shellspan.aiPanelWidth';
const AI_PANEL_OPEN_TRANSITION_MS = 200;
const AI_PANEL_CLOSE_TRANSITION_MS = 180;
const AI_PANEL_TRANSITION_FALLBACK_BUFFER_MS = 80;

type AiPanelTransitionPhase =
  | 'closed'
  | 'opening-start'
  | 'opening'
  | 'open'
  | 'closing';

function canAnimateAiPanel(): boolean {
  if (typeof window === 'undefined' || typeof HTMLElement === 'undefined') return false;
  if (typeof HTMLElement.prototype.getAnimations !== 'function') return false;
  return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

function aiPanelWidthStorageKey(scope: AppSection): string {
  return `${AI_PANEL_WIDTH_STORAGE_KEY}.${scope === 'terminal' ? 'terminal' : 'workbench'}`;
}

export function getAiPanelWidthBounds(containerWidth: number): { min: number; max: number } {
  if (containerWidth < MAIN_CONTENT_MIN_WIDTH) {
    const max = Math.max(0, Math.min(AI_PANEL_MAX_WIDTH, containerWidth));
    return { min: Math.min(AI_PANEL_MIN_WIDTH, max), max };
  }
  const max = Math.max(0, Math.min(AI_PANEL_MAX_WIDTH, containerWidth - MAIN_CONTENT_MIN_WIDTH));
  return { min: Math.min(AI_PANEL_MIN_WIDTH, max), max };
}

export function clampAiPanelWidth(width: number, containerWidth: number): number {
  const bounds = getAiPanelWidthBounds(containerWidth);
  return Math.round(Math.min(Math.max(width, bounds.min), bounds.max));
}

function initialAiPanelWidth(scope: AppSection): number {
  if (typeof window === 'undefined') return AI_PANEL_DEFAULT_WIDTH;
  const storedWidth = Number(
    readLocalState(aiPanelWidthStorageKey(scope)),
  );
  return Number.isFinite(storedWidth) && storedWidth > 0
    ? storedWidth
    : AI_PANEL_DEFAULT_WIDTH;
}

function useCompactAiPanelViewport(): boolean {
  const [compact, setCompact] = useState(() => window.innerWidth <= 479);

  useEffect(() => {
    const query = window.matchMedia?.('(max-width: 479px)');
    const update = (): void => setCompact(query ? query.matches : window.innerWidth <= 479);
    update();
    query?.addEventListener('change', update);
    window.addEventListener('resize', update);
    return () => {
      query?.removeEventListener('change', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  return compact;
}

interface AiPanelResizeHandleProps {
  bounds: { min: number; max: number };
  resizing: boolean;
  width: number;
  onKeyDown: React.KeyboardEventHandler<HTMLDivElement>;
  onLostPointerCapture: React.PointerEventHandler<HTMLDivElement>;
  onPointerCancel: React.PointerEventHandler<HTMLDivElement>;
  onPointerDown: React.PointerEventHandler<HTMLDivElement>;
  onPointerMove: React.PointerEventHandler<HTMLDivElement>;
  onPointerUp: React.PointerEventHandler<HTMLDivElement>;
}

export const AiPanelResizeHandle: React.FC<AiPanelResizeHandleProps> = ({
  bounds,
  resizing,
  width,
  onKeyDown,
  onLostPointerCapture,
  onPointerCancel,
  onPointerDown,
  onPointerMove,
  onPointerUp,
}) => {
  const { t } = useI18n();

  return (
    <div
      data-slot="ai-panel-resize-handle"
      role="separator"
      aria-label={t('ai.resize')}
      aria-orientation="vertical"
      aria-valuemin={bounds.min}
      aria-valuemax={bounds.max}
      aria-valuenow={width}
      tabIndex={0}
      data-resizing={resizing || undefined}
      className="ai-panel-resize-handle"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onLostPointerCapture}
      onKeyDown={onKeyDown}
    />
  );
};

export interface AiPanelShellProps {
  children: React.ReactNode;
  open: boolean;
  visible?: boolean;
  animateOnMount?: boolean;
  panelTitle: string;
  scope: AppSection;
  onOpenChange: (open: boolean) => void;
}

export const AiPanelShell: React.FC<AiPanelShellProps> = ({
  children,
  open,
  visible = open,
  animateOnMount = false,
  panelTitle,
  scope,
  onOpenChange,
}) => {
  const [hasOpened, setHasOpened] = useState(open);
  if (open && !hasOpened) setHasOpened(true);
  const panelVisible = open && visible;
  const [panelWidth, setPanelWidth] = useState(() => initialAiPanelWidth(scope));
  const [containerWidth, setContainerWidth] = useState(() => window.innerWidth);
  const [resizing, setResizing] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const resizeStartRef = useRef<{
    pointerId: number;
    clientX: number;
    width: number;
    containerWidth: number;
  } | null>(null);
  const resizeFrameRef = useRef<number | null>(null);
  const pendingPanelWidthRef = useRef<number | null>(null);
  const compactViewport = useCompactAiPanelViewport();
  const [transitionPhase, setTransitionPhase] = useState<AiPanelTransitionPhase>(() => {
    if (!panelVisible) return 'closed';
    if (!compactViewport && animateOnMount && panelWidth > 0 && canAnimateAiPanel()) {
      return 'opening-start';
    }
    return 'open';
  });
  const [prevVisibility, setPrevVisibility] = useState({ open, visible, compactViewport });

  if (
    prevVisibility.open !== open
    || prevVisibility.visible !== visible
    || prevVisibility.compactViewport !== compactViewport
  ) {
    const sectionSwitched = prevVisibility.visible !== visible;
    const viewportSwitched = prevVisibility.compactViewport !== compactViewport;
    setPrevVisibility({ open, visible, compactViewport });

    if (sectionSwitched || viewportSwitched) {
      setTransitionPhase(panelVisible ? 'open' : 'closed');
    } else if (open) {
      if (!visible) {
        setTransitionPhase('closed');
      } else if (!compactViewport && panelWidth > 0 && canAnimateAiPanel()) {
        setTransitionPhase((current) => (
          current === 'closing' ? 'opening' : 'opening-start'
        ));
      } else {
        setTransitionPhase('open');
      }
    } else if (visible && canAnimateAiPanel() && (compactViewport || panelWidth > 0)) {
      setTransitionPhase((current) => (
        current === 'closed' || current === 'opening-start' ? 'closed' : 'closing'
      ));
    } else {
      setTransitionPhase('closed');
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(() => {
      saveLocalState(aiPanelWidthStorageKey(scope), String(panelWidth));
    }, 150);
    return () => window.clearTimeout(timer);
  }, [panelWidth, scope]);

  const measureContainerWidth = useCallback((): number => {
    if (compactViewport) return window.innerWidth;
    const width = panelRef.current?.parentElement?.getBoundingClientRect().width ?? 0;
    return width > 0 ? width : window.innerWidth;
  }, [compactViewport]);

  const applyPendingPanelWidth = useCallback(() => {
    resizeFrameRef.current = null;
    if (pendingPanelWidthRef.current === null) return;
    setPanelWidth(pendingPanelWidthRef.current);
    pendingPanelWidthRef.current = null;
  }, []);

  const finishPanelResize = useCallback(() => {
    if (resizeFrameRef.current !== null) {
      window.cancelAnimationFrame(resizeFrameRef.current);
      applyPendingPanelWidth();
    }
    resizeStartRef.current = null;
    setResizing(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, [applyPendingPanelWidth]);

  useEffect(() => {
    if (!panelVisible) return;
    const applyContainerWidth = (nextWidth: number): void => {
      const width = nextWidth > 0 ? nextWidth : window.innerWidth;
      setContainerWidth((current) => Math.abs(current - width) < 1 ? current : width);
      setPanelWidth((current) => clampAiPanelWidth(current, width));
    };
    const handleWindowResize = (): void => applyContainerWidth(measureContainerWidth());
    const container = compactViewport ? null : panelRef.current?.parentElement;

    applyContainerWidth(measureContainerWidth());
    if (container && typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width;
        if (width !== undefined) applyContainerWidth(width);
      });
      observer.observe(container);
      return () => observer.disconnect();
    }

    window.addEventListener('resize', handleWindowResize);
    return () => window.removeEventListener('resize', handleWindowResize);
  }, [compactViewport, measureContainerWidth, panelVisible]);

  useEffect(() => () => {
    if (resizeFrameRef.current !== null) {
      window.cancelAnimationFrame(resizeFrameRef.current);
    }
    resizeFrameRef.current = null;
    pendingPanelWidthRef.current = null;
    resizeStartRef.current = null;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, []);

  useEffect(() => {
    if ((!open || !visible) && resizeStartRef.current) finishPanelResize();
  }, [finishPanelResize, open, visible]);

  useEffect(() => {
    if (transitionPhase !== 'opening-start') return;
    const panel = panelRef.current;
    if (!panel) {
      setTransitionPhase('open');
      return;
    }
    let innerFrameId: number | null = null;
    const outerFrameId = window.requestAnimationFrame(() => {
      void panel.getBoundingClientRect();
      innerFrameId = window.requestAnimationFrame(() => {
        setTransitionPhase((current) => (current === 'opening-start' ? 'opening' : current));
      });
    });
    return () => {
      window.cancelAnimationFrame(outerFrameId);
      if (innerFrameId !== null) window.cancelAnimationFrame(innerFrameId);
    };
  }, [transitionPhase]);

  useEffect(() => {
    if (transitionPhase !== 'opening' && transitionPhase !== 'closing') return;
    if (compactViewport) {
      if (transitionPhase !== 'closing') return;
      const timer = window.setTimeout(() => {
        setTransitionPhase((current) => (current === 'closing' ? 'closed' : current));
      }, AI_PANEL_OPEN_TRANSITION_MS + AI_PANEL_TRANSITION_FALLBACK_BUFFER_MS);
      return () => window.clearTimeout(timer);
    }

    const expectedPhase = transitionPhase;
    const settledPhase: AiPanelTransitionPhase = expectedPhase === 'opening' ? 'open' : 'closed';
    const panel = panelRef.current;
    const finish = (): void => {
      setTransitionPhase((current) => (current === expectedPhase ? settledPhase : current));
    };
    const handleTransitionEnd = (event: TransitionEvent): void => {
      if (event.target !== panel || event.propertyName !== 'width') return;
      finish();
    };
    const handleTransitionCancel = (event: TransitionEvent): void => {
      if (event.target !== panel || event.propertyName !== 'width') return;
      finish();
    };
    const duration = expectedPhase === 'opening'
      ? AI_PANEL_OPEN_TRANSITION_MS
      : AI_PANEL_CLOSE_TRANSITION_MS;
    const fallbackTimer = window.setTimeout(
      finish,
      duration + AI_PANEL_TRANSITION_FALLBACK_BUFFER_MS,
    );

    panel?.addEventListener('transitionend', handleTransitionEnd);
    panel?.addEventListener('transitioncancel', handleTransitionCancel);
    return () => {
      window.clearTimeout(fallbackTimer);
      panel?.removeEventListener('transitionend', handleTransitionEnd);
      panel?.removeEventListener('transitioncancel', handleTransitionCancel);
    };
  }, [compactViewport, transitionPhase]);

  const isClosing = transitionPhase === 'closing';
  const isDesktopTransitioning = !compactViewport && (
    transitionPhase === 'opening-start'
    || transitionPhase === 'opening'
    || transitionPhase === 'closing'
  );

  useLayoutEffect(() => {
    if (!isDesktopTransitioning) return;
    return terminalRegistry.suspendResize();
  }, [isDesktopTransitioning]);

  useLayoutEffect(() => {
    if (!resizing) return;
    return terminalRegistry.deferPtyResize();
  }, [resizing]);

  // Preserve loaded sessions across closes, without eagerly
  // mounting a controller before the user first opens the panel.
  if (!open && !isClosing && !hasOpened) return null;
  const asideWidth = compactViewport
    ? '100%'
    : (transitionPhase === 'opening-start' || transitionPhase === 'closing')
      ? 0
      : panelWidth;
  const lockedContentWidth = isDesktopTransitioning ? panelWidth : undefined;
  const panelWidthBounds = getAiPanelWidthBounds(containerWidth);
  const panelContent = (
    <aside
      ref={panelRef}
      data-slot="ai-panel"
      data-ai-scope={scope}
      data-compact={compactViewport || undefined}
      data-panel-transition={isDesktopTransitioning ? transitionPhase : undefined}
      className="ai-panel-shell relative flex h-full min-w-0 max-w-full shrink-0 flex-col overflow-hidden border-l-0 bg-card font-sans text-sm leading-[22px] text-foreground"
      style={{ width: asideWidth }}
      aria-label={panelTitle}
      aria-hidden={isClosing || undefined}
      inert={isClosing}
      hidden={!panelVisible && !isClosing}
    >
      {!compactViewport && (
        <AiPanelResizeHandle
          bounds={panelWidthBounds}
          resizing={resizing}
          width={panelWidth}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            if (transitionPhase !== 'open') setTransitionPhase('open');
            event.currentTarget.setPointerCapture(event.pointerId);
            resizeStartRef.current = {
              pointerId: event.pointerId,
              clientX: event.clientX,
              width: panelWidth,
              containerWidth: measureContainerWidth(),
            };
            setResizing(true);
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
          }}
          onPointerMove={(event) => {
            const start = resizeStartRef.current;
            if (!start || start.pointerId !== event.pointerId) return;
            pendingPanelWidthRef.current = clampAiPanelWidth(
              start.width + start.clientX - event.clientX,
              start.containerWidth,
            );
            if (resizeFrameRef.current === null) {
              resizeFrameRef.current = window.requestAnimationFrame(applyPendingPanelWidth);
            }
          }}
          onPointerUp={(event) => {
            if (resizeStartRef.current?.pointerId !== event.pointerId) return;
            finishPanelResize();
            event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onPointerCancel={finishPanelResize}
          onLostPointerCapture={finishPanelResize}
          onKeyDown={(event) => {
            let nextWidth: number | undefined;
            if (event.key === 'ArrowLeft') {
              nextWidth = panelWidth + AI_PANEL_KEYBOARD_RESIZE_STEP;
            } else if (event.key === 'ArrowRight') {
              nextWidth = panelWidth - AI_PANEL_KEYBOARD_RESIZE_STEP;
            } else if (event.key === 'Home') {
              nextWidth = panelWidthBounds.min;
            } else if (event.key === 'End') {
              nextWidth = panelWidthBounds.max;
            }
            if (nextWidth === undefined) return;
            event.preventDefault();
            if (transitionPhase !== 'open') setTransitionPhase('open');
            setPanelWidth(clampAiPanelWidth(nextWidth, measureContainerWidth()));
          }}
        />
      )}
      <div
        data-slot="ai-panel-content"
        className="flex min-h-0 w-full min-w-0 flex-1 flex-col"
        style={lockedContentWidth !== undefined ? { width: lockedContentWidth } : undefined}
      >
        <SurfaceVisibilityProvider visible={panelVisible}>
          {children}
        </SurfaceVisibilityProvider>
      </div>
    </aside>
  );

  return (
    <TooltipProvider>
      {compactViewport ? (
        <Drawer
          open={panelVisible}
          onOpenChange={onOpenChange}
          onOpenChangeComplete={(nextOpen) => {
            if (!nextOpen) {
              setTransitionPhase((current) => (current === 'closing' ? 'closed' : current));
            }
          }}
        >
          <DrawerContent
            keepMounted
            showCloseButton={false}
            className="ai-panel-drawer max-w-none gap-0 overflow-hidden rounded-none border-l-0 bg-transparent p-0 shadow-[var(--shadow-dialog)]"
            style={{ width: `min(100vw, ${Math.max(panelWidth, AI_PANEL_MIN_WIDTH)}px)` }}
          >
            <DrawerTitle className="sr-only">{panelTitle}</DrawerTitle>
            {panelContent}
          </DrawerContent>
        </Drawer>
      ) : panelContent}
    </TooltipProvider>
  );
};

export const AiPanel: React.FC = () => {
  const { t } = useI18n();
  const activeSection = useAppStore((state) => state.activeSection);
  const workbenchOpen = useAiPanelStore((state) => state.panelOpenBySection.workbench);
  const terminalOpen = useAiPanelStore((state) => state.panelOpenBySection.terminal);
  const setOpen = useAiPanelStore((state) => state.setOpen);
  const agentWorkspaceEnabled = useAgentWorkspaceStore(state => state.enabled);
  const workbenchVisible = !agentWorkspaceEnabled && activeSection === 'workbench';
  const terminalVisible = !agentWorkspaceEnabled && activeSection === 'terminal';
  return (
    <>
      <AiPanelShell
        open={workbenchOpen}
        visible={workbenchVisible}
        animateOnMount
        panelTitle={t('ai.workbench.title')}
        scope="workbench"
        onOpenChange={(nextOpen) => setOpen(nextOpen, 'workbench')}
      >
        <WorkbenchAskController active={workbenchOpen && workbenchVisible} />
      </AiPanelShell>
      <AiPanelShell
        open={terminalOpen}
        visible={terminalVisible}
        animateOnMount
        panelTitle={t('ai.terminal.title')}
        scope="terminal"
        onOpenChange={(nextOpen) => setOpen(nextOpen, 'terminal')}
      >
        <TerminalAgentController active={terminalOpen && terminalVisible} />
      </AiPanelShell>
    </>
  );
};
