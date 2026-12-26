import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Terminal } from '@xterm/xterm';
import {
  findTerminalCommandBlockAtRow,
  terminalBufferRowAtClientY,
  terminalCommandBlockRowRange,
  terminalCommandLineRange,
} from '@/lib/terminal/terminal-command-blocks';
import { useAppStore } from '@/stores/appStore';
import { resolveTerminalTheme } from './registry/terminal-registry';
import { subscribeTerminalCommandTrackers, terminalCommandTracker } from './terminal-command-activity';

const noSubscribe = () => () => {};
const emptyRevision = () => 0;

interface RenderServiceDimensions {
  css?: {
    cell?: {
      height?: number;
    };
  };
}

interface TerminalRenderInternals {
  _core?: {
    _renderService?: {
      dimensions?: RenderServiceDimensions;
    };
  };
}

interface RowBox {
  id: number;
  top: number;
  height: number;
}

interface OverlayLayout {
  failedRails: RowBox[];
  hoverBox: RowBox | null;
}

function resolveCellHeight(terminal: Terminal, screen: HTMLElement): number {
  const cssCellHeight = (terminal as unknown as TerminalRenderInternals)
    ._core?._renderService?.dimensions?.css?.cell?.height;
  if (typeof cssCellHeight === 'number' && Number.isFinite(cssCellHeight) && cssCellHeight > 0) {
    return cssCellHeight;
  }
  if (terminal.rows <= 0) return 0;
  const rectHeight = screen.getBoundingClientRect().height;
  if (Number.isFinite(rectHeight) && rectHeight > 0) {
    return rectHeight / terminal.rows;
  }
  return screen.clientHeight / terminal.rows;
}

function measureViewportRange(
  terminal: Terminal,
  overlayRect: DOMRect,
  screenRect: DOMRect,
  rowsEl: HTMLElement | null,
  first: number,
  last: number,
  cellHeight: number,
): { top: number; height: number } | null {
  if (rowsEl && rowsEl.children.length === terminal.rows) {
    const firstRow = rowsEl.children[first] as HTMLElement | undefined;
    const lastRow = rowsEl.children[last] as HTMLElement | undefined;
    if (firstRow && lastRow) {
      const firstRect = firstRow.getBoundingClientRect();
      const lastRect = lastRow.getBoundingClientRect();
      if (firstRect.height > 0 && lastRect.height > 0) {
        const top = firstRect.top - overlayRect.top;
        const height = lastRect.bottom - firstRect.top;
        if (height > 0) return { top, height };
      }
      if (firstRow.offsetHeight > 0 && lastRow.offsetHeight > 0) {
        const offset = screenRect.top - overlayRect.top;
        const top = offset + firstRow.offsetTop;
        const height = lastRow.offsetTop + lastRow.offsetHeight - firstRow.offsetTop;
        if (height > 0) return { top, height };
      }
    }
  }
  if (cellHeight <= 0) return null;
  const offset = screenRect.top - overlayRect.top;
  return {
    top: offset + first * cellHeight,
    height: (last - first + 1) * cellHeight,
  };
}

function sameBox(a: RowBox | null, b: RowBox | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.top === b.top && a.height === b.height;
}

function sameLayout(a: OverlayLayout, b: OverlayLayout): boolean {
  return sameBox(a.hoverBox, b.hoverBox)
    && a.failedRails.length === b.failedRails.length
    && a.failedRails.every((item, index) => sameBox(item, b.failedRails[index]));
}

const EMPTY_LAYOUT: OverlayLayout = { failedRails: [], hoverBox: null };

export function TerminalCommandBlockOverlay({ terminal }: { terminal: Terminal; sessionId?: string }) {
  const colorScheme = useAppStore((state) => state.terminalColorScheme);
  const colorOverrides = useAppStore((state) => state.terminalColorOverrides);
  const terminalTheme = colorScheme === 'app' ? colorOverrides : resolveTerminalTheme(colorScheme, colorOverrides);
  const hoverColor = terminalTheme?.foreground ?? 'var(--app-text)';
  const tracker = useSyncExternalStore(subscribeTerminalCommandTrackers, () => terminalCommandTracker(terminal));
  const revision = useSyncExternalStore(tracker?.subscribe ?? noSubscribe, tracker?.getRevision ?? emptyRevision);
  const boundsRef = useRef<HTMLDivElement>(null);
  const scheduleRef = useRef<(() => void) | null>(null);
  const hoveredBlockIdRef = useRef<number | null>(null);
  const [layout, setLayout] = useState<OverlayLayout>(EMPTY_LAYOUT);

  useEffect(() => {
    let frame: number | undefined;
    let cachedScreen: HTMLElement | null = null;
    let cachedRows: HTMLElement | null = null;
    let selecting = false;
    let pointerInside = false;
    let lastClientX = Number.NaN;
    let lastClientY = Number.NaN;

    const schedule = () => {
      if (frame === undefined) frame = requestAnimationFrame(update);
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;

    const syncObservedElements = (overlay: HTMLElement): { screen: HTMLElement; rows: HTMLElement | null } | null => {
      if (!cachedScreen || !cachedScreen.isConnected) {
        observer?.disconnect();
        observer?.observe(overlay);
        cachedScreen = terminal.element?.querySelector<HTMLElement>('.xterm-screen') ?? null;
        cachedRows = cachedScreen?.querySelector<HTMLElement>('.xterm-rows') ?? null;
        if (cachedScreen) observer?.observe(cachedScreen);
        if (cachedRows) observer?.observe(cachedRows);
      } else if (!cachedRows || !cachedRows.isConnected || !cachedScreen.contains(cachedRows)) {
        const nextRows = cachedScreen.querySelector<HTMLElement>('.xterm-rows') ?? null;
        if (nextRows !== cachedRows) {
          if (cachedRows) observer?.unobserve(cachedRows);
          cachedRows = nextRows;
          if (cachedRows) observer?.observe(cachedRows);
        }
      }
      return cachedScreen ? { screen: cachedScreen, rows: cachedRows } : null;
    };

    const update = () => {
      frame = undefined;
      const overlay = boundsRef.current;
      const buffer = terminal.buffer.active;
      if (!overlay || buffer.type !== 'normal' || !tracker) {
        hoveredBlockIdRef.current = null;
        setLayout((current) => (current.failedRails.length === 0 && current.hoverBox === null ? current : EMPTY_LAYOUT));
        return;
      }
      const elements = syncObservedElements(overlay);
      if (!elements || terminal.rows <= 0) {
        setLayout((current) => (current.failedRails.length === 0 && current.hoverBox === null ? current : EMPTY_LAYOUT));
        return;
      }
      const blocks = tracker.list();
      if (pointerInside && !selecting && Number.isFinite(lastClientY)) {
        const row = terminalBufferRowAtClientY(terminal, lastClientY);
        const hit = row === null ? undefined : findTerminalCommandBlockAtRow(terminal, blocks, row);
        hoveredBlockIdRef.current = hit?.id ?? null;
      }

      const viewportY = buffer.viewportY;
      const hoveredId = selecting ? null : hoveredBlockIdRef.current;
      const visibleFailed: Array<{ id: number; first: number; last: number }> = [];
      let hoveredRange: { id: number; first: number; last: number } | null = null;

      for (const block of blocks) {
        const lifecycle = block.lifecycle;
        if (!lifecycle) continue;
        if (hoveredId !== null && block.id === hoveredId) {
          const range = terminalCommandBlockRowRange(terminal, block);
          if (range) {
            const first = Math.max(0, range.start - viewportY);
            const last = Math.min(terminal.rows - 1, range.end - viewportY);
            if (first <= last) hoveredRange = { id: block.id, first, last };
          }
        }
        if (lifecycle.phase === 'completed' && (lifecycle.exitCode ?? 0) !== 0) {
          const lineRange = terminalCommandLineRange(terminal, block);
          if (!lineRange) continue;
          const first = Math.max(0, lineRange.start - viewportY);
          const last = Math.min(terminal.rows - 1, lineRange.end - viewportY);
          if (first <= last) visibleFailed.push({ id: block.id, first, last });
        }
      }

      if (visibleFailed.length === 0 && hoveredRange === null) {
        setLayout((current) => (current.failedRails.length === 0 && current.hoverBox === null ? current : EMPTY_LAYOUT));
        return;
      }

      const { screen, rows } = elements;
      const cellHeight = resolveCellHeight(terminal, screen);
      const overlayRect = overlay.getBoundingClientRect();
      const screenRect = screen.getBoundingClientRect();

      const failedRails: RowBox[] = [];
      for (const item of visibleFailed) {
        const box = measureViewportRange(terminal, overlayRect, screenRect, rows, item.first, item.last, cellHeight);
        if (box) failedRails.push({ id: item.id, top: box.top, height: box.height });
      }

      let hoverBox: RowBox | null = null;
      if (hoveredRange) {
        const box = measureViewportRange(terminal, overlayRect, screenRect, rows, hoveredRange.first, hoveredRange.last, cellHeight);
        if (box) hoverBox = { id: hoveredRange.id, top: box.top, height: box.height };
      }

      const nextLayout: OverlayLayout = { failedRails, hoverBox };
      setLayout((current) => (sameLayout(current, nextLayout) ? current : nextLayout));
    };

    scheduleRef.current = schedule;
    schedule();

    const host = boundsRef.current?.parentElement ?? null;
    const handlePointerMove = (event: PointerEvent) => {
      if (event.clientX === lastClientX && event.clientY === lastClientY) return;
      pointerInside = true;
      lastClientX = event.clientX;
      lastClientY = event.clientY;
      if (selecting || event.buttons !== 0 || !tracker || terminal.buffer.active.type !== 'normal') {
        if (hoveredBlockIdRef.current !== null) {
          hoveredBlockIdRef.current = null;
          schedule();
        }
        return;
      }
      const row = terminalBufferRowAtClientY(terminal, event.clientY);
      const hit = row === null ? undefined : findTerminalCommandBlockAtRow(terminal, tracker.list(), row);
      const nextId = hit?.id ?? null;
      if (nextId !== hoveredBlockIdRef.current) {
        hoveredBlockIdRef.current = nextId;
        schedule();
      }
    };
    const handlePointerLeave = () => {
      pointerInside = false;
      lastClientX = Number.NaN;
      lastClientY = Number.NaN;
      if (hoveredBlockIdRef.current !== null) {
        hoveredBlockIdRef.current = null;
        schedule();
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      selecting = true;
      if (hoveredBlockIdRef.current !== null) {
        hoveredBlockIdRef.current = null;
        schedule();
      }
    };
    const handlePointerEnd = () => {
      if (!selecting) return;
      selecting = false;
    };

    if (host) {
      host.addEventListener('pointermove', handlePointerMove, { passive: true });
      host.addEventListener('pointerleave', handlePointerLeave);
      host.addEventListener('pointerdown', handlePointerDown, { passive: true });
    }
    window.addEventListener('pointerup', handlePointerEnd, { passive: true });
    window.addEventListener('pointercancel', handlePointerEnd, { passive: true });

    const disposables = [
      terminal.onScroll(schedule),
      terminal.onResize(schedule),
      terminal.onRender(() => {
        if (hoveredBlockIdRef.current !== null) schedule();
      }),
      terminal.buffer.onBufferChange(schedule),
    ];
    if (observer && boundsRef.current) observer.observe(boundsRef.current);

    return () => {
      scheduleRef.current = null;
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer?.disconnect();
      disposables.forEach((disposable) => disposable.dispose());
      if (host) {
        host.removeEventListener('pointermove', handlePointerMove);
        host.removeEventListener('pointerleave', handlePointerLeave);
        host.removeEventListener('pointerdown', handlePointerDown);
      }
      window.removeEventListener('pointerup', handlePointerEnd);
      window.removeEventListener('pointercancel', handlePointerEnd);
    };
  }, [terminal, tracker]);

  useEffect(() => {
    scheduleRef.current?.();
  }, [revision]);

  return (
    <div
      ref={boundsRef}
      className="pointer-events-none absolute inset-0 overflow-hidden"
      data-terminal-command-overlay
      aria-hidden="true"
    >
      {layout.hoverBox && (
        <div
          className="terminal-command-block-hover"
          data-terminal-command-hover={layout.hoverBox.id}
          style={{
            top: `${layout.hoverBox.top}px`,
            height: `${layout.hoverBox.height}px`,
            '--terminal-block-hover-color': hoverColor,
          } as React.CSSProperties}
        />
      )}
      {layout.failedRails.map((rail) => (
        <div
          key={rail.id}
          className="terminal-command-block-failed-rail"
          data-terminal-command-failed={rail.id}
          style={{ top: `${rail.top}px`, height: `${rail.height}px` }}
        />
      ))}
    </div>
  );
}
