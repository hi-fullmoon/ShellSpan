import { describe, expect, it, beforeAll, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { enableRealCanvas } from '@/tests/real-canvas';
import { StableFitAddon, stabilizeTerminalDimensions, TERMINAL_CONTAINER_CLASS } from '../registry/terminal-geometry';

describe('stabilizeTerminalDimensions', () => {
  it('eliminates Windows 125% DPI DomRenderer row oscillation at resonant heights (including 1056px maximized 2560x1440)', () => {
    const dpr = 1.25;
    const deviceCellHeight = 22;

    for (const availableHeight of [440, 458, 528, 792, 880, 898, 968, 1056, 1074, 1109]) {
      const step = (currentRows: number): number => {
        const screenHeight = Math.round((currentRows * deviceCellHeight) / dpr);
        const domCellHeight = screenHeight / currentRows;
        const rawRows = Math.max(1, Math.floor(availableHeight / domCellHeight));
        return stabilizeTerminalDimensions(
          { cols: 140, rows: rawRows },
          {
            currentCols: 140,
            currentRows,
            availableWidth: 1200,
            availableHeight,
            screenWidth: 1078,
            screenHeight,
            devicePixelRatio: dpr,
          },
        ).rows;
      };

      const settled = step(step(24));
      expect(step(settled)).toBe(settled);
      expect(step(settled - 1)).toBe(settled);
      expect(step(settled + 1)).toBe(settled);
      expect(Math.round((settled * deviceCellHeight) / dpr)).toBeLessThanOrEqual(availableHeight);
    }
  });

  it('converges without oscillation across 150%/175% DPI and custom lineHeight', () => {
    for (const { dpr, deviceCellHeight, availableHeight } of [
      { dpr: 1.5, deviceCellHeight: 26, availableHeight: 1075 },
      { dpr: 1.75, deviceCellHeight: 30, availableHeight: 909 },
      { dpr: 1.25, deviceCellHeight: 26, availableHeight: 936 },
    ]) {
      const step = (currentRows: number): number => {
        const screenHeight = Math.round((currentRows * deviceCellHeight) / dpr);
        const rawRows = Math.max(1, Math.floor(availableHeight / (screenHeight / currentRows)));
        return stabilizeTerminalDimensions(
          { cols: 120, rows: rawRows },
          {
            currentCols: 120,
            currentRows,
            availableWidth: 1000,
            availableHeight,
            screenWidth: 960,
            screenHeight,
            devicePixelRatio: dpr,
          },
        ).rows;
      };

      const settled = step(step(24));
      expect(step(settled)).toBe(settled);
      expect(Math.round((settled * deviceCellHeight) / dpr)).toBeLessThanOrEqual(availableHeight);
    }
  });

  it('prevents horizontal cols ping-pong while still resizing when the container actually grows or shrinks', () => {
    const exactCellWidth = 8.2;
    for (let availableWidth = 400; availableWidth <= 1400; availableWidth++) {
      let cols = 80;
      for (let i = 0; i < 5; i++) {
        const screenWidth = Math.round(cols * exactCellWidth);
        const rawCols = Math.max(2, Math.floor(availableWidth / (screenWidth / cols)));
        cols = stabilizeTerminalDimensions(
          { cols: rawCols, rows: 40 },
          {
            currentCols: cols,
            currentRows: 40,
            availableWidth,
            availableHeight: 704,
            screenWidth,
            screenHeight: 704,
            devicePixelRatio: 1.25,
          },
        ).cols;
      }
      const nextScreenWidth = Math.round(cols * exactCellWidth);
      const nextRawCols = Math.max(2, Math.floor(availableWidth / (nextScreenWidth / cols)));
      const nextCols = stabilizeTerminalDimensions(
        { cols: nextRawCols, rows: 40 },
        {
          currentCols: cols,
          currentRows: 40,
          availableWidth,
          availableHeight: 704,
          screenWidth: nextScreenWidth,
          screenHeight: 704,
          devicePixelRatio: 1.25,
        },
      ).cols;
      expect(nextCols).toBe(cols);
    }

    // Real shrink (screenWidth > availableWidth) must still shrink cols.
    expect(
      stabilizeTerminalDimensions(
        { cols: 99, rows: 40 },
        {
          currentCols: 100,
          currentRows: 40,
          availableWidth: 830,
          availableHeight: 704,
          screenWidth: 840,
          screenHeight: 704,
          devicePixelRatio: 1.25,
        },
      ).cols,
    ).toBe(98);
  });
});

describe('StableFitAddon', () => {
  beforeAll(enableRealCanvas);

  it('stabilizes FitAddon.proposeDimensions() against DomRenderer 59<->60 row oscillation at 125% DPI', () => {
    const originalDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1.25 });
    const host = document.createElement('div');
    host.style.width = '1092px';
    host.style.height = '1064px';
    document.body.appendChild(host);
    const terminal = new Terminal({ rows: 60, cols: 140, overviewRuler: { width: 10 } });
    const fitAddon = new StableFitAddon();
    terminal.loadAddon(fitAddon);

    const superProposeSpy = vi.spyOn(FitAddon.prototype, 'proposeDimensions');
    try {
      terminal.open(host);
      terminal.element!.style.padding = '4px 0 4px 4px';
      const screen = terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;

      // Simulate DomRenderer at rows=60 (1056px) where raw FitAddon floors 1056/17.6 to 59.
      screen.style.width = '1078px';
      screen.style.height = '1056px';
      superProposeSpy.mockReturnValue({ cols: 140, rows: 59 });
      expect(fitAddon.proposeDimensions()).toEqual({ cols: 140, rows: 60 });

      // Simulate DomRenderer at rows=59 (1038px) where raw FitAddon proposes 60.
      terminal.resize(140, 59);
      screen.style.height = '1038px';
      superProposeSpy.mockReturnValue({ cols: 140, rows: 60 });
      expect(fitAddon.proposeDimensions()).toEqual({ cols: 140, rows: 60 });
    } finally {
      superProposeSpy.mockRestore();
      terminal.dispose();
      host.remove();
      if (originalDpr) Object.defineProperty(window, 'devicePixelRatio', originalDpr);
    }
  });

  it('returns undefined instead of clamping to 2 columns when host is collapsed or narrower than two cells', () => {
    const host = document.createElement('div');
    host.style.width = '400px';
    host.style.height = '300px';
    document.body.appendChild(host);
    const terminal = new Terminal({ rows: 24, cols: 80, overviewRuler: { width: 14 } });
    const fitAddon = new StableFitAddon();
    terminal.loadAddon(fitAddon);

    const superProposeSpy = vi.spyOn(FitAddon.prototype, 'proposeDimensions');
    try {
      terminal.open(host);
      terminal.element!.style.padding = '4px 0 4px 12px';
      const screen = terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;
      screen.style.width = '640px';
      screen.style.height = '384px';
      superProposeSpy.mockReturnValue({ cols: 2, rows: 18 });

      // Collapsed width (e.g. opening-start width: 0) must not emit cols=2.
      host.style.width = '0px';
      expect(fitAddon.proposeDimensions()).toBeUndefined();

      // Barely positive width with less than 2 character cells (26px chrome + 10px < 2 * 8px) must not emit cols=2.
      host.style.width = '36px';
      expect(fitAddon.proposeDimensions()).toBeUndefined();

      // Collapsed height (stacked opening-start height: 0) must not emit rows=1.
      host.style.width = '400px';
      host.style.height = '0px';
      expect(fitAddon.proposeDimensions()).toBeUndefined();

      // Restored measurable host returns stabilized dimensions.
      host.style.width = '400px';
      host.style.height = '300px';
      superProposeSpy.mockReturnValue({ cols: 46, rows: 18 });
      expect(fitAddon.proposeDimensions()).toEqual({ cols: 46, rows: 18 });
    } finally {
      superProposeSpy.mockRestore();
      terminal.dispose();
      host.remove();
    }
  });

  it('returns undefined when host is hidden or has unresolved percentage dimensions instead of parsing 100% as 100px', () => {
    const host = document.createElement('div');
    host.style.width = '100%';
    host.style.height = '100%';
    document.body.appendChild(host);
    const terminal = new Terminal({ rows: 24, cols: 80, overviewRuler: { width: 10 } });
    const fitAddon = new StableFitAddon();
    terminal.loadAddon(fitAddon);

    const superProposeSpy = vi.spyOn(FitAddon.prototype, 'proposeDimensions');
    try {
      terminal.open(host);
      terminal.element!.style.padding = '4px 0 4px 12px';
      superProposeSpy.mockReturnValue({ cols: 10, rows: 5 });

      // An ancestor with display:none leaves computed width/height at "100%".
      expect(fitAddon.proposeDimensions()).toBeUndefined();

      // Explicit display:none on the container must also be unmeasurable.
      host.style.width = '472px';
      host.style.height = '860px';
      host.style.display = 'none';
      expect(fitAddon.proposeDimensions()).toBeUndefined();
    } finally {
      superProposeSpy.mockRestore();
      terminal.dispose();
      host.remove();
    }
  });

  it('does not decay or explode cols/rows when screen.style is stale during paused renderers', () => {
    const originalDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1.25 });
    const host = document.createElement('div');
    host.style.width = '472px';
    host.style.height = '860px';
    document.body.appendChild(host);
    const terminal = new Terminal({ rows: 50, cols: 140, overviewRuler: { width: 10 } });
    const fitAddon = new StableFitAddon();
    terminal.loadAddon(fitAddon);

    const superProposeSpy = vi.spyOn(FitAddon.prototype, 'proposeDimensions');
    try {
      terminal.open(host);
      terminal.element!.style.padding = '4px 0 4px 12px';
      const screen = terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;
      const renderService = (terminal as unknown as {
        _core: {
          _renderService: {
            _isPaused?: boolean;
            readonly dimensions: {
              css: { canvas: { width: number; height: number }; cell: { width: number; height: number } };
              device: { cell: { width: number; height: number } };
            };
          };
        };
      })._core._renderService;

      // Simulate DomRenderer having last rendered at 140x50 (1154px x 920px at 125% DPI,
      // deviceCellW=10.30, deviceCellH=23), then paused on detach/re-attach into a 472px pane.
      renderService._isPaused = true;
      screen.style.width = '1154px';
      screen.style.height = '920px';
      let mockedDimensions = {
        css: {
          canvas: { width: 1154, height: 920 },
          cell: { width: 1154 / 140, height: 920 / 50 },
        },
        device: {
          cell: { width: 10.303571428571429, height: 23 },
        },
      };
      const dimensionsSpy = vi.spyOn(renderService, 'dimensions', 'get').mockImplementation(() => mockedDimensions);
      try {
        superProposeSpy.mockReturnValue({ cols: 54, rows: 46 });

        // Repeated fit() calls before screen.style flushes must stay pinned at 54x46,
        // never decaying (140 -> 54 -> 21 -> 10) or growing (44 -> 54 -> 66 -> 188).
        for (let i = 0; i < 6; i++) {
          const next = fitAddon.proposeDimensions();
          expect(next).toEqual({ cols: 54, rows: 46 });
          terminal.resize(next!.cols, next!.rows);
          // Screen stays stale while RenderService is paused.
          expect(screen.style.width).toBe('1154px');
        }

        // Also verify growing direction from a narrow stale screen (44 cols -> 363px).
        terminal.resize(44, 44);
        screen.style.width = '363px';
        screen.style.height = '810px';
        mockedDimensions = {
          css: {
            canvas: { width: 363, height: 810 },
            cell: { width: 363 / 44, height: 810 / 44 },
          },
          device: {
            cell: { width: 10.303571428571429, height: 23 },
          },
        };
        for (let i = 0; i < 6; i++) {
          const next = fitAddon.proposeDimensions();
          expect(next).toEqual({ cols: 54, rows: 46 });
          terminal.resize(next!.cols, next!.rows);
        }
      } finally {
        dimensionsSpy.mockRestore();
      }
    } finally {
      superProposeSpy.mockRestore();
      terminal.dispose();
      host.remove();
      if (originalDpr) Object.defineProperty(window, 'devicePixelRatio', originalDpr);
    }
  });

  it('keeps the full 12px left gutter inside .terminal.xterm so alternate-screen edge fills cover it', () => {
    expect(TERMINAL_CONTAINER_CLASS).toContain('[&>.terminal.xterm]:p-[4px_0_4px_12px]');
  });
});
