import '@xterm/xterm/css/xterm.css';
import { Terminal, type ITerminalOptions } from '@xterm/xterm';
import { FitAddon, type ITerminalDimensions } from '@xterm/addon-fit';

export const TERMINAL_CONTAINER_CLASS = 'h-full w-full [&_.xterm-viewport]:opacity-0 [&>.terminal.xterm]:h-full [&>.terminal.xterm]:p-[4px_0_4px_12px]';

// xterm's DomRenderer derives css.cell.height from Math.round(rows * deviceCellH / dpr) / rows,
// making css.cell.height wobble with rows under fractional DPI (e.g. Windows 125%/150%).
// At exact resonant heights (such as 1056px on a maximized 2560x1440@125% screen), repeated
// FitAddon calls ping-pong rows (e.g. 59 <-> 60), shifting Blink's subpixel line box by 1px
// on every tab switch. Recovering the invariant integer deviceCellH breaks the feedback loop.
export function stabilizeTerminalDimensions(
  proposed: ITerminalDimensions,
  metrics: {
    currentCols: number;
    currentRows: number;
    availableWidth: number;
    availableHeight: number;
    screenWidth: number;
    screenHeight: number;
    devicePixelRatio: number;
  },
): ITerminalDimensions {
  const {
    currentCols,
    currentRows,
    availableWidth,
    availableHeight,
    screenWidth,
    screenHeight,
    devicePixelRatio,
  } = metrics;

  let rows = proposed.rows;
  if (
    Number.isFinite(availableHeight)
    && availableHeight > 0
    && Number.isFinite(screenHeight)
    && screenHeight > 0
    && Number.isFinite(devicePixelRatio)
    && devicePixelRatio > 0
    && currentRows >= Math.max(4, Math.ceil(devicePixelRatio * 2))
  ) {
    const deviceCellHeight = Math.round((screenHeight * devicePixelRatio) / currentRows);
    if (
      deviceCellHeight >= 1
      && Math.abs(Math.round((currentRows * deviceCellHeight) / devicePixelRatio) - screenHeight) <= 1
    ) {
      rows = Math.max(1, Math.floor((availableHeight * devicePixelRatio + 1e-9) / deviceCellHeight));
    }
  }

  let cols = proposed.cols;
  if (
    Number.isFinite(availableWidth)
    && availableWidth > 0
    && Number.isFinite(screenWidth)
    && screenWidth > 0
    && currentCols >= 4
  ) {
    const cellWidth = screenWidth / currentCols;
    if (cellWidth > 0) {
      cols = Math.max(2, Math.floor((availableWidth + 1e-9) / cellWidth));
      if (cols === currentCols - 1 && screenWidth <= availableWidth) {
        cols = currentCols;
      } else if (cols === currentCols + 1 && screenWidth + cellWidth - availableWidth > 0.5) {
        cols = currentCols;
      }
    }
  }

  return { cols, rows };
}

export class StableFitAddon extends FitAddon {
  private boundTerminal: Terminal | undefined;

  override activate(terminal: Terminal): void {
    this.boundTerminal = terminal;
    super.activate(terminal);
  }

  override dispose(): void {
    this.boundTerminal = undefined;
    super.dispose();
  }

  override proposeDimensions(): ITerminalDimensions | undefined {
    const terminal = this.boundTerminal;
    const element = terminal?.element;
    const parent = element?.parentElement;
    let parentWidth = Number.NaN;
    let parentHeight = Number.NaN;
    let availableWidth = Number.NaN;
    let availableHeight = Number.NaN;
    if (terminal && element && parent) {
      if (!parent.isConnected) return undefined;
      const parentStyle = window.getComputedStyle(parent);
      if (parentStyle.display === 'none') return undefined;
      const rawParentHeight = parentStyle.getPropertyValue('height');
      const rawParentWidth = parentStyle.getPropertyValue('width');
      // When an ancestor has display:none, computed width/height for `w-full h-full`
      // returns the unresolved percentage "100%", which parseInt() parses as 100px
      // (~10 cols x 5 rows). Only pixel-resolved layout boxes are measurable.
      if (!rawParentWidth.endsWith('px') || !rawParentHeight.endsWith('px')) {
        return undefined;
      }
      parentHeight = parseInt(rawParentHeight, 10);
      parentWidth = parseInt(rawParentWidth, 10);
      const elementStyle = window.getComputedStyle(element);
      const paddingY = (parseInt(elementStyle.getPropertyValue('padding-top'), 10) || 0)
        + (parseInt(elementStyle.getPropertyValue('padding-bottom'), 10) || 0);
      const paddingX = (parseInt(elementStyle.getPropertyValue('padding-right'), 10) || 0)
        + (parseInt(elementStyle.getPropertyValue('padding-left'), 10) || 0);
      const overviewRulerWidth = terminal.options.scrollback === 0
        ? 0
        : terminal.options.overviewRuler?.width || 14;
      availableWidth = parentWidth - paddingX - overviewRulerWidth;
      availableHeight = parentHeight - paddingY;
      // FitAddon clamps zero/negative available space to cols=2, rows=1.
      // Treat collapsed containers as unmeasurable so transient transitions
      // never shrink the terminal or send a 2-column SIGWINCH to the PTY.
      if (
        (Number.isFinite(parentWidth) && availableWidth <= 0)
        || (Number.isFinite(parentHeight) && availableHeight <= 0)
      ) {
        return undefined;
      }
    }

    const proposed = super.proposeDimensions();
    const screen = element?.querySelector<HTMLElement>('.xterm-screen');
    if (!proposed || !terminal || !element || !parent || !screen) return proposed;

    const dpr = window.devicePixelRatio || 1;
    const renderDims = (terminal as unknown as {
      _core?: {
        _renderService?: {
          dimensions?: {
            css?: {
              canvas?: { width?: number; height?: number };
              cell?: { width?: number; height?: number };
            };
            device?: {
              cell?: { width?: number; height?: number };
            };
          };
        };
      };
    })._core?._renderService?.dimensions;

    const screenWidth = parseFloat(screen.style.width);
    const screenHeight = parseFloat(screen.style.height);
    const cssCanvasW = renderDims?.css?.canvas?.width;
    const cssCanvasH = renderDims?.css?.canvas?.height;
    const cssCellW = renderDims?.css?.cell?.width;
    const cssCellH = renderDims?.css?.cell?.height;
    const deviceCellW = renderDims?.device?.cell?.width;
    const deviceCellH = renderDims?.device?.cell?.height;

    const hasLiveRenderDims =
      typeof cssCanvasW === 'number' && cssCanvasW > 0
      && typeof cssCanvasH === 'number' && cssCanvasH > 0
      && typeof cssCellW === 'number' && cssCellW > 0
      && typeof cssCellH === 'number' && cssCellH > 0
      && typeof deviceCellW === 'number' && deviceCellW > 0
      && typeof deviceCellH === 'number' && deviceCellH > 0
      && (!Number.isFinite(screenWidth) || screenWidth <= 0 || Math.abs(screenWidth - cssCanvasW) <= 1)
      && (!Number.isFinite(screenHeight) || screenHeight <= 0 || Math.abs(screenHeight - cssCanvasH) <= 1);

    // When xterm's RenderService is paused (for example right after detach/re-attach
    // or tab switches before IntersectionObserver resumes), terminal.resize() updates
    // terminal.cols/rows immediately without updating screen.style.width/height.
    // Dividing stale screenWidth by the newer terminal.cols creates an exponential
    // feedback loop (shrinking cols down to ~10 or blowing them up). Prefer the
    // renderer's invariant device cell metrics, which do not depend on cols/rows.
    if (hasLiveRenderDims && Number.isFinite(availableWidth) && Number.isFinite(availableHeight)) {
      const effectiveDpr = deviceCellH / cssCellH;
      const dprForDeviceCells =
        Number.isFinite(effectiveDpr) && effectiveDpr > 0 && Math.abs(effectiveDpr - dpr) <= 0.1
          ? dpr
          : effectiveDpr;
      if (Number.isFinite(dprForDeviceCells) && dprForDeviceCells > 0) {
        const cellWidthCss = deviceCellW / dprForDeviceCells;
        if (availableWidth < cellWidthCss * 2) {
          return undefined;
        }
        return {
          cols: Math.max(2, Math.floor((availableWidth * dprForDeviceCells + 1e-9) / deviceCellW)),
          rows: Math.max(1, Math.floor((availableHeight * dprForDeviceCells + 1e-9) / deviceCellH)),
        };
      }
    }

    if (!Number.isFinite(screenWidth) || screenWidth <= 0 || !Number.isFinite(screenHeight) || screenHeight <= 0) {
      return proposed;
    }

    if (
      typeof cssCellW === 'number' && cssCellW > 0
      && typeof cssCellH === 'number' && cssCellH > 0
      && typeof cssCanvasW === 'number' && Math.abs(screenWidth - cssCanvasW) <= 1
      && (
        Math.abs(screenWidth - terminal.cols * cssCellW) > Math.max(1.5, cssCellW * 0.5)
        || Math.abs(screenHeight - terminal.rows * cssCellH) > Math.max(1.5, cssCellH * 0.5)
      )
    ) {
      if (Number.isFinite(availableWidth) && availableWidth < cssCellW * 2) {
        return undefined;
      }
      return proposed;
    }

    if (
      Number.isFinite(availableWidth)
      && terminal.cols >= 4
      && availableWidth < (screenWidth / terminal.cols) * 2
    ) {
      return undefined;
    }

    return stabilizeTerminalDimensions(proposed, {
      currentCols: terminal.cols,
      currentRows: terminal.rows,
      availableWidth: Math.max(0, availableWidth),
      availableHeight,
      screenWidth,
      screenHeight,
      devicePixelRatio: dpr,
    });
  }
}

export function installTerminalScrollbarVisibility(terminal: Terminal) {
  // xterm's pixel-based scrollbar dimensions can lag behind a resize or clear.
  // The active buffer is authoritative about whether there is history to scroll.
  let frame: number | undefined;
  let lastNoScrollback: boolean | undefined;
  const apply = () => {
    frame = undefined;
    const noScrollback = terminal.buffer.active.baseY === 0;
    if (noScrollback === lastNoScrollback) return;
    lastNoScrollback = noScrollback;
    terminal.element?.toggleAttribute('data-no-scrollback', noScrollback);
  };
  const schedule = () => {
    if ((terminal.buffer.active.baseY === 0) === lastNoScrollback) return;
    if (frame !== undefined) return;
    if (typeof requestAnimationFrame === 'function') {
      frame = requestAnimationFrame(apply);
    } else {
      apply();
    }
  };
  const listeners = [
    terminal.onRender(schedule),
    terminal.onResize(schedule),
    terminal.onScroll(schedule),
    terminal.onWriteParsed(schedule),
    terminal.buffer.onBufferChange(schedule),
  ];
  apply();
  return {
    dispose() {
      if (frame !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
        frame = undefined;
      }
      listeners.forEach((listener) => listener.dispose());
      terminal.element?.removeAttribute('data-no-scrollback');
    },
  };
}

export function createTerminalResizeHandler(
  terminal: Terminal,
  fit: FitAddon,
  container: HTMLElement,
  onResize: (cols: number, rows: number) => void,
  isSuspended?: () => boolean,
  onBeforeResize?: () => (() => void) | void,
) {
  let frame: number | undefined;
  const cancel = () => {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
  };
  const measure = () => {
    if (container.offsetParent === null) return undefined;
    return fit.proposeDimensions();
  };
  const schedule = () => {
    if (isSuspended?.()) {
      cancel();
      return;
    }
    const dimensions = measure();
    // A return to the current grid (or a hidden pane) invalidates any older resize.
    if (!dimensions || (dimensions.cols === terminal.cols && dimensions.rows === terminal.rows)) {
      cancel();
      return;
    }
    // Keep resizing during a drag, with at most one xterm reflow per frame.
    if (frame !== undefined) return;
    frame = window.requestAnimationFrame(() => {
      frame = undefined;
      if (isSuspended?.()) return;
      // Layout may have changed before ResizeObserver delivers its next callback.
      const latest = measure();
      if (!latest || (latest.cols === terminal.cols && latest.rows === terminal.rows)) return;
      const previousCols = terminal.cols;
      const previousRows = terminal.rows;
      const commitBeforeResize = onBeforeResize?.();
      try {
        terminal.resize(latest.cols, latest.rows);
      } catch {
        return;
      }
      if (terminal.cols !== previousCols || terminal.rows !== previousRows) {
        commitBeforeResize?.();
      }
      onResize(terminal.cols, terminal.rows);
    });
  };
  return { schedule, cancel };
}

export function measureTerminalGeometry(host: HTMLElement, options: ITerminalOptions): { cols: number; rows: number } | undefined {
  if (!host.clientWidth || !host.clientHeight) return undefined;
  const container = document.createElement('div');
  container.className = TERMINAL_CONTAINER_CLASS;
  container.style.visibility = 'hidden';
  const terminal = new Terminal(options);
  const fit = new StableFitAddon();
  terminal.loadAddon(fit);
  host.appendChild(container);
  try {
    terminal.open(container);
    return fit.proposeDimensions();
  } finally {
    terminal.dispose();
    container.remove();
  }
}
