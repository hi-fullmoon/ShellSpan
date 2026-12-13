import type { IBufferCell, IDisposable, Terminal } from '@xterm/xterm';
import { createLogger } from '@/lib/logger';

const logger = createLogger('terminal');
let warnedIncompatibleTheme = false;

interface TerminalColors {
  background: { css: string };
  foreground: { css: string };
  ansi: ReadonlyArray<{ css: string }>;
}

// xterm 6 exposes cell attributes publicly, but not the effective palette (including
// OSC changes). Keep this read-only compatibility boundary here; never parse OSC
// independently or mutate the renderer. package.json pins the tested xterm version.
interface ThemeAccess {
  _core?: {
    _themeService?: {
      colors: TerminalColors;
      onChangeColors: (listener: () => void) => IDisposable;
    };
  };
}

function background(cell: IBufferCell | undefined, colors: TerminalColors): string {
  if (!cell) return colors.background.css;
  const inverse = !!cell.isInverse();
  const value = inverse ? cell.getFgColor() : cell.getBgColor();
  if (inverse ? cell.isFgRGB() : cell.isBgRGB()) {
    return `#${value.toString(16).padStart(6, '0')}`;
  }
  if (inverse ? cell.isFgPalette() : cell.isBgPalette()) {
    return colors.ansi[value]?.css ?? colors.background.css;
  }
  return inverse ? colors.foreground.css : colors.background.css;
}

const MIN_EDGE_RUN = 3;

function filterIsolatedEdgeHighlights(
  edge: string[],
  defaultBg: string,
  inwardBg: (index: number, depth: number) => string | undefined,
  maxInwardDepth: number,
  preferInwardFallback: boolean,
): string[] {
  const length = edge.length;
  const minAlongRun = Math.min(MIN_EDGE_RUN, length);
  const minInwardRun = Math.min(MIN_EDGE_RUN, maxInwardDepth);
  let filtered: string[] | null = null;

  for (let start = 0; start < length; ) {
    const bg = edge[start];
    let end = start + 1;
    while (end < length && edge[end] === bg) end++;

    if (bg !== defaultBg && end - start < minAlongRun) {
      const before = start > 0 ? edge[start - 1] : undefined;
      const beforePrev = start > 1 ? edge[start - 2] : undefined;
      const after = end < length ? edge[end] : undefined;
      const afterNext = end + 1 < length ? edge[end + 1] : undefined;

      for (let index = start; index < end; index++) {
        let inwardMatches = 1;
        while (inwardMatches < minInwardRun && inwardBg(index, inwardMatches) === bg) {
          inwardMatches++;
        }
        if (inwardMatches >= minInwardRun) continue;

        const inward = inwardBg(index, inwardMatches);
        const inwardNext = inwardBg(index, inwardMatches + 1);
        const inwardContinuous = inward !== undefined && inward === inwardNext;
        const beforeContinuous = before !== undefined && (before === after || before === beforePrev);
        const afterContinuous = after !== undefined && after === afterNext;

        let fallback: string;
        if (preferInwardFallback) {
          if (inwardContinuous) {
            fallback = inward;
          } else if (beforeContinuous) {
            fallback = before;
          } else if (afterContinuous) {
            fallback = after;
          } else {
            fallback = inward ?? before ?? after ?? defaultBg;
          }
        } else if (beforeContinuous) {
          fallback = before;
        } else if (afterContinuous) {
          fallback = after;
        } else if (before !== undefined && before === inward) {
          fallback = before;
        } else if (after !== undefined && after === inward) {
          fallback = after;
        } else if (inwardContinuous) {
          fallback = inward;
        } else {
          fallback = before ?? after ?? inward ?? defaultBg;
        }

        filtered ??= edge.slice();
        filtered[index] = fallback;
      }
    }

    start = end;
  }

  return filtered ?? edge;
}

function gradient(colors: string[], length: number, direction: string, offset = 0): string {
  const stops: string[] = [];
  let start = 0;
  for (let index = 1; index <= colors.length; index++) {
    if (colors[index] === colors[start]) continue;
    stops.push(`${colors[start]} ${start === 0 ? 0 : offset + start * length / colors.length}px ${offset + index * length / colors.length}px`);
    start = index;
  }
  return stops.length === 1 ? colors[0] : `linear-gradient(to ${direction}, ${stops.join(',')})`;
}

/** Extend only the outermost cells into padding, without changing the grid/theme. */
export function installTerminalEdgeBackground(terminal: Terminal): IDisposable {
  const element = terminal.element;
  const screen = element?.querySelector<HTMLElement>('.xterm-screen');
  const theme = (terminal as unknown as ThemeAccess)._core?._themeService;
  if (!element || !screen) return { dispose() {} };
  if (
    !theme || typeof theme.onChangeColors !== 'function' ||
    typeof theme.colors?.background?.css !== 'string' ||
    typeof theme.colors?.foreground?.css !== 'string' ||
    !Array.isArray(theme.colors?.ansi)
  ) {
    if (!warnedIncompatibleTheme) {
      warnedIncompatibleTheme = true;
      logger.warn('xterm theme internals changed; terminal edge background is unavailable');
    }
    return { dispose() {} };
  }

  const mount = screen.parentElement ?? element;
  const edges = ['top', 'bottom', 'left', 'right'].map((side) => {
    const edge = document.createElement('div');
    edge.dataset.terminalEdge = side;
    edge.setAttribute('aria-hidden', 'true');
    Object.assign(edge.style, { position: 'absolute', pointerEvents: 'none', display: 'none' });
    mount.insertBefore(edge, screen);
    return edge;
  });
  let frame: number | undefined;
  let lastVisible: boolean | undefined;
  let layoutDirty = true;
  let cachedLayout: {
    outerLeft: number;
    outerTop: number;
    outerWidth: number;
    outerHeight: number;
    left: number;
    top: number;
    innerWidth: number;
    innerHeight: number;
  } | null = null;
  const lastPainted = ['', '', '', ''];
  const invalidateLayout = () => {
    layoutDirty = true;
    schedule();
  };
  const update = () => {
    frame = undefined;
    const active = terminal.buffer.active;
    const visible = active.type === 'alternate' && element.isConnected && element.clientWidth > 0;
    if (visible !== lastVisible) {
      lastVisible = visible;
      for (const edge of edges) edge.style.display = visible ? 'block' : 'none';
      if (visible) layoutDirty = true;
    }
    if (!visible) return;

    if (layoutDirty || !cachedLayout) {
      const outer = element.getBoundingClientRect();
      const inner = screen.getBoundingClientRect();
      const origin = mount === element ? outer : mount.getBoundingClientRect();
      if (!inner.width || !inner.height) return;
      cachedLayout = {
        outerLeft: outer.left - origin.left,
        outerTop: outer.top - origin.top,
        outerWidth: outer.width,
        outerHeight: outer.height,
        left: inner.left - origin.left,
        top: inner.top - origin.top,
        innerWidth: inner.width,
        innerHeight: inner.height,
      };
      layoutDirty = false;
    }

    const { outerLeft, outerTop, outerWidth, outerHeight, left, top, innerWidth, innerHeight } = cachedLayout;
    const outerRight = outerLeft + outerWidth;
    const outerBottom = outerTop + outerHeight;
    const right = left + innerWidth;
    const bottom = top + innerHeight;
    const { cols, rows } = terminal;
    const bleedX = cols > 0 ? Math.min(2, innerWidth / cols / 2) : 0;
    const bleedY = rows > 0 ? Math.min(2, innerHeight / rows / 2) : 0;
    const colors = theme.colors;
    const defaultBg = colors.background.css;
    const reusableCell = active.getNullCell();
    const cellBg = (x: number, y: number): string | undefined => {
      if (x < 0 || x >= cols || y < 0 || y >= rows) return undefined;
      return background(active.getLine(active.viewportY + y)?.getCell(x, reusableCell), colors);
    };
    const topLine = active.getLine(active.viewportY);
    const bottomLine = active.getLine(active.viewportY + rows - 1);
    const topRaw = Array.from({ length: cols }, (_, x) => background(topLine?.getCell(x, reusableCell), colors));
    const bottomRaw = Array.from({ length: cols }, (_, x) => background(bottomLine?.getCell(x, reusableCell), colors));
    const leftRaw = new Array<string>(rows);
    const rightRaw = new Array<string>(rows);
    for (let y = 0; y < rows; y++) {
      const line = active.getLine(active.viewportY + y);
      leftRaw[y] = background(line?.getCell(0, reusableCell), colors);
      rightRaw[y] = background(line?.getCell(cols - 1, reusableCell), colors);
    }
    const horizontal = [
      filterIsolatedEdgeHighlights(topRaw, defaultBg, (x, depth) => cellBg(x, depth), rows, false),
      filterIsolatedEdgeHighlights(bottomRaw, defaultBg, (x, depth) => cellBg(x, rows - 1 - depth), rows, false),
    ];
    const vertical = [
      filterIsolatedEdgeHighlights(leftRaw, defaultBg, (y, depth) => cellBg(depth, y), cols, true),
      filterIsolatedEdgeHighlights(rightRaw, defaultBg, (y, depth) => cellBg(cols - 1 - depth, y), cols, true),
    ];
    const paint = (index: number, x: number, y: number, width: number, height: number, fill: string) => {
      const w = Math.max(0, width);
      const h = Math.max(0, height);
      const key = `${x}|${y}|${w}|${h}|${fill}`;
      if (lastPainted[index] === key) return;
      lastPainted[index] = key;
      Object.assign(edges[index].style, {
        left: `${x}px`, top: `${y}px`, width: `${w}px`,
        height: `${h}px`, background: fill,
      });
    };
    // Side strips cover corners as well, extending their first/last color.
    // Overlap slightly underneath .xterm-screen so subpixel shortfalls between
    // row spans and the rounded screen box reveal the edge color, not the base bg.
    paint(0, left, outerTop, innerWidth, top - outerTop + bleedY, gradient(horizontal[0], innerWidth, 'right'));
    paint(1, left, bottom - bleedY, innerWidth, outerBottom - bottom + bleedY, gradient(horizontal[1], innerWidth, 'right'));
    const verticalOffset = top - outerTop;
    for (let side = 0; side < 2; side++) {
      const x = side ? right - bleedX : outerLeft;
      const width = side ? outerRight - right + bleedX : left - outerLeft + bleedX;
      paint(side + 2, x, outerTop, width, outerHeight,
        gradient(vertical[side], innerHeight, 'bottom', verticalOffset));
    }
  };
  const schedule = () => {
    if ((!element.isConnected || terminal.buffer.active.type !== 'alternate') && !lastVisible) return;
    if (frame === undefined) frame = requestAnimationFrame(update);
  };
  const subscriptions = [
    terminal.onRender(schedule),
    terminal.onResize(invalidateLayout),
    terminal.buffer.onBufferChange(schedule),
    theme.onChangeColors(schedule),
  ];
  const observer = new ResizeObserver(invalidateLayout);
  observer.observe(element);
  observer.observe(screen);
  if (mount !== element) observer.observe(mount);
  schedule();
  return {
    dispose() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
      for (const subscription of subscriptions) subscription.dispose();
      for (const edge of edges) edge.remove();
    },
  };
}
