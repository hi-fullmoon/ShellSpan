import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { enableRealCanvas } from '@/tests/real-canvas';
import { installTerminalEdgeBackground } from '../registry/terminal-edge-background';

function mockRect(el: HTMLElement, rect: { left: number; top: number; width: number; height: number }) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
    toJSON: () => ({}),
  });
}

describe('installTerminalEdgeBackground', () => {
  beforeAll(enableRealCanvas);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function mountTerminal(cols = 40, rows = 20) {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const host = document.createElement('div');
    document.body.appendChild(host);
    const terminal = new Terminal({
      cols,
      rows,
      theme: {
        background: '#ffffff',
        foreground: '#112233',
        cyan: '#00aacc',
        red: '#884422',
      },
    });
    terminal.open(host);

    const element = terminal.element!;
    const screen = element.querySelector<HTMLElement>('.xterm-screen')!;
    Object.defineProperty(element, 'clientWidth', { configurable: true, value: 412 });
    mockRect(element, { left: 0, top: 0, width: 412, height: 328 });
    mockRect(screen, { left: 12, top: 4, width: 400, height: 320 });

    const edgeBg = installTerminalEdgeBackground(terminal);
    const flush = () => {
      while (rafCallbacks.length > 0) {
        const next = rafCallbacks.shift()!;
        next(performance.now());
      }
    };
    const write = async (data: string) => {
      await new Promise<void>((resolve) => terminal.write(data, resolve));
      // Trigger update even if jsdom renderer batches onRender differently.
      flush();
    };
    const edge = (side: 'top' | 'bottom' | 'left' | 'right') =>
      host.querySelector<HTMLElement>(`[data-terminal-edge="${side}"]`)!;

    return {
      terminal,
      edge,
      write,
      flush,
      dispose() {
        edgeBg.dispose();
        terminal.dispose();
        host.remove();
      },
    };
  }

  it('does not bleed isolated Vim MatchParen highlights on column 0 or row 0 into terminal padding', async () => {
    const ctx = await mountTerminal(40, 20);
    try {
      // Enter alternate screen with default white background and highlight `{` at (0,0) and `}` at (0,14) in cyan.
      await ctx.write(
        '\x1b[?1049h\x1b[2J'
        + '\x1b[1;1H\x1b[46m{\x1b[0m'
        + '\x1b[2;1H  "name": "todo-api",'
        + '\x1b[15;1H\x1b[46m}\x1b[0m',
      );
      expect(ctx.edge('left').style.background).toBe('rgb(255, 255, 255)');
      expect(ctx.edge('top').style.background).toBe('rgb(255, 255, 255)');

      // Also guard against adjacent 2-cell `{}` on row 0 col 0..1 and `{\n}` on col 0 row 0..1.
      await ctx.write('\x1b[0m\x1b[2J\x1b[1;1H\x1b[46m{}\x1b[0m');
      expect(ctx.edge('left').style.background).toBe('rgb(255, 255, 255)');
      expect(ctx.edge('top').style.background).toBe('rgb(255, 255, 255)');

      await ctx.write('\x1b[0m\x1b[2J\x1b[1;1H\x1b[46m{\x1b[0m\x1b[2;1H\x1b[46m}\x1b[0m');
      expect(ctx.edge('left').style.background).toBe('rgb(255, 255, 255)');
      expect(ctx.edge('top').style.background).toBe('rgb(255, 255, 255)');

      // Isolated highlights in the middle of the top row or on the right edge stay inside their cells.
      await ctx.write('\x1b[0m\x1b[2J\x1b[1;12H\x1b[46m{\x1b[0m\x1b[6;40H\x1b[46m}\x1b[0m');
      expect(ctx.edge('top').style.background).toBe('rgb(255, 255, 255)');
      expect(ctx.edge('right').style.background).toBe('rgb(255, 255, 255)');
    } finally {
      ctx.dispose();
    }
  });

  it('falls back to the surrounding dark TUI or cursorline surface instead of default terminal background', async () => {
    const ctx = await mountTerminal(40, 20);
    try {
      // Dark Vim colorscheme (#1e1e2e) on a light (#ffffff) terminal, with cyan MatchParen on (0,0) and (0,14).
      await ctx.write(
        '\x1b[?1049h\x1b[48;2;30;30;46m\x1b[2J'
        + '\x1b[1;1H\x1b[46m{\x1b[48;2;30;30;46m'
        + '\x1b[15;1H\x1b[46m}\x1b[48;2;30;30;46m',
      );
      expect(ctx.edge('left').style.background).toBe('rgb(30, 30, 46)');
      expect(ctx.edge('top').style.background).toBe('rgb(30, 30, 46)');

      // Vim cursorline on row 15 (#2a2a3c) with cyan `}` at col 0 keeps the row's cursorline color on the left edge.
      await ctx.write('\x1b[15;1H\x1b[48;2;42;42;60m\x1b[2K\x1b[15;1H\x1b[46m}\x1b[48;2;42;42;60m');
      expect(ctx.edge('left').style.background).toContain('rgb(42, 42, 60)');
      expect(ctx.edge('left').style.background).not.toContain('rgb(0, 170, 204)');
    } finally {
      ctx.dispose();
    }
  });

  it('still extends continuous status bars, split headers, and multi-row vertical gutters into padding', async () => {
    const ctx = await mountTerminal(40, 20);
    try {
      await ctx.write('\x1b[?1049h\x1b[48;2;30;30;46m\x1b[2J');
      // Full bottom status bar in palette red (#884422).
      await ctx.write('\x1b[20;1H\x1b[41m\x1b[2K');
      expect(ctx.edge('bottom').style.background).toBe('rgb(136, 68, 34)');
      expect(ctx.edge('left').style.background).toContain('rgb(136, 68, 34)');
      expect(ctx.edge('right').style.background).toContain('rgb(136, 68, 34)');

      // 1-column vertical gutter spanning 5 rows on col 0 stays extended into left padding.
      await ctx.write(
        '\x1b[48;2;30;30;46m\x1b[2J'
        + '\x1b[1;1H\x1b[48;2;50;60;70m '
        + '\x1b[2;1H\x1b[48;2;50;60;70m '
        + '\x1b[3;1H\x1b[48;2;50;60;70m '
        + '\x1b[4;1H\x1b[48;2;50;60;70m '
        + '\x1b[5;1H\x1b[48;2;50;60;70m ',
      );
      expect(ctx.edge('left').style.background).toContain('rgb(50, 60, 70)');
    } finally {
      ctx.dispose();
    }
  });
});
