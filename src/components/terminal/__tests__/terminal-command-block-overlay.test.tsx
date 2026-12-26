import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { Terminal } from '@xterm/xterm';
import { enableRealCanvas } from '@/tests/real-canvas';
import { createTerminalCommandBlocks, type TerminalCommandBlocks } from '@/lib/terminal/terminal-command-blocks';
import { useAppStore } from '@/stores/appStore';
import { TerminalCommandBlockOverlay } from '../terminal-command-block-overlay';

const trackerMocks = vi.hoisted(() => ({
  tracker: undefined as TerminalCommandBlocks | undefined,
}));

vi.mock('../terminal-command-activity', () => ({
  subscribeTerminalCommandTrackers: () => () => {},
  terminalCommandTracker: () => trackerMocks.tracker,
}));

const originalApp = useAppStore.getState();

function mockRect(top: number, height: number, width = 640): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    width,
    height,
    right: width,
    bottom: top + height,
    toJSON() { return {}; },
  } as DOMRect;
}

describe('TerminalCommandBlockOverlay', () => {
  let host: HTMLDivElement;
  let terminal: Terminal;
  let tracker: TerminalCommandBlocks;

  beforeAll(enableRealCanvas);

  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      terminalColorScheme: 'catppuccinMocha',
      terminalColorOverrides: {},
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    terminal = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    terminal.open(host);
    const screenEl = terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;
    Object.defineProperty(screenEl, 'clientHeight', { configurable: true, value: 480 });
    vi.spyOn(screenEl, 'getBoundingClientRect').mockReturnValue(mockRect(0, 480));
    tracker = createTerminalCommandBlocks(terminal);
    trackerMocks.tracker = tracker;
  });

  afterEach(() => {
    tracker.dispose();
    terminal.dispose();
    host.remove();
    useAppStore.setState(originalApp, true);
    vi.restoreAllMocks();
  });

  it('renders no persistent dots or rails for succeeded or running commands', async () => {
    await new Promise<void>((resolve) => {
      terminal.write('\u001b]133;A\u0007$ echo ok\r\n\u001b]133;C;ShellSpan=1\u0007ok\r\n\u001b]133;D;0;ShellSpan=1\u0007\u001b]133;A\u0007$ sleep 5\r\n\u001b]133;C;ShellSpan=2\u0007', resolve);
    });
    tracker.update({
      sessionId: 's1',
      terminalSessionId: 'ts1',
      terminalGeneration: 1,
      commandId: 1,
      phase: 'completed',
      startedAt: 1,
      exitCode: 0,
      durationMs: 120,
      cwd: '/srv',
    });
    tracker.update({
      sessionId: 's1',
      terminalSessionId: 'ts1',
      terminalGeneration: 1,
      commandId: 2,
      phase: 'running',
      startedAt: 2,
      cwd: '/srv',
    });

    const { container } = render(
      <div className="relative">
        <TerminalCommandBlockOverlay terminal={terminal} sessionId="s1" />
      </div>,
    );

    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });

    const overlay = container.querySelector<HTMLElement>('[data-terminal-command-overlay]')!;
    expect(overlay).toHaveClass('inset-0', 'pointer-events-none');
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('[data-terminal-command-failed]')).toBeNull();
  });

  it('renders a flush left-edge red rail only on failed command input rows', async () => {
    await new Promise<void>((resolve) => {
      terminal.write(
        '\u001b]133;A\u0007$ echo ok\r\n\u001b]133;C;ShellSpan=1\u0007ok\r\n\u001b]133;D;0;ShellSpan=1\u0007'
        + '\u001b]133;A\u0007$ nginx -t\r\n\u001b]133;C;ShellSpan=2\u0007emerg: bad directive\r\ntest failed\r\n\u001b]133;D;1;ShellSpan=2\u0007',
        resolve,
      );
    });
    tracker.update({
      sessionId: 's1',
      terminalSessionId: 'ts1',
      terminalGeneration: 1,
      commandId: 1,
      phase: 'completed',
      startedAt: 1,
      exitCode: 0,
      durationMs: 100,
      cwd: '/srv',
    });
    tracker.update({
      sessionId: 's1',
      terminalSessionId: 'ts1',
      terminalGeneration: 1,
      commandId: 2,
      phase: 'completed',
      startedAt: 2,
      exitCode: 1,
      durationMs: 250,
      cwd: '/srv',
    });

    const { container } = render(
      <div className="relative">
        <TerminalCommandBlockOverlay terminal={terminal} sessionId="s1" />
      </div>,
    );

    const overlay = container.querySelector<HTMLElement>('[data-terminal-command-overlay]')!;
    vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue(mockRect(0, 480));

    await waitFor(() => {
      expect(container.querySelectorAll('[data-terminal-command-failed]')).toHaveLength(1);
    });

    const rail = container.querySelector<HTMLElement>('[data-terminal-command-failed="2"]')!;
    expect(rail).toHaveClass('terminal-command-block-failed-rail');
    // Command 2 prompt is on row 2 (rows 0-1 belong to command 1); rail spans only the 1 command row (20px).
    expect(rail.style.top).toBe('40px');
    expect(rail.style.height).toBe('20px');
  });

  it('shows full-width command block hover across command and output rows and suppresses it on drag, leave, or alt screen', async () => {
    await new Promise<void>((resolve) => {
      terminal.write(
        '\u001b]133;A\u0007$ cat missing\r\n\u001b]133;C;ShellSpan=7\u0007No such file\r\nsecond line\r\n\u001b]133;D;2;ShellSpan=7\u0007',
        resolve,
      );
    });
    tracker.update({
      sessionId: 's1',
      terminalSessionId: 'ts1',
      terminalGeneration: 1,
      commandId: 7,
      phase: 'completed',
      startedAt: 1,
      exitCode: 2,
      durationMs: 200,
      cwd: '/srv',
    });

    const { container } = render(
      <div data-testid="pane" className="relative">
        <TerminalCommandBlockOverlay terminal={terminal} sessionId="s1" />
      </div>,
    );

    const pane = container.querySelector<HTMLElement>('[data-testid="pane"]')!;
    const overlay = container.querySelector<HTMLElement>('[data-terminal-command-overlay]')!;
    vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue(mockRect(0, 480));

    // Hover on row 2 ("second line" output) -> full 3-row block (rows 0..2 = 60px) highlights.
    fireEvent.pointerMove(pane, { clientX: 120, clientY: 45, buttons: 0 });
    await waitFor(() => {
      expect(container.querySelector('[data-terminal-command-hover="7"]')).toBeInTheDocument();
    });
    const hoverEl = container.querySelector<HTMLElement>('[data-terminal-command-hover="7"]')!;
    expect(hoverEl).toHaveClass('terminal-command-block-hover');
    expect(hoverEl.style.top).toBe('0px');
    expect(hoverEl.style.height).toBe('60px');
    expect(hoverEl.style.getPropertyValue('--terminal-block-hover-color')).toBeTruthy();

    // Primary-button drag clears hover immediately so selection stays distraction-free.
    fireEvent.pointerDown(pane, { button: 0, clientX: 120, clientY: 45 });
    await waitFor(() => {
      expect(container.querySelector('[data-terminal-command-hover]')).toBeNull();
    });
    fireEvent.pointerUp(window);

    // Re-hover, then leave clears hover.
    fireEvent.pointerMove(pane, { clientX: 80, clientY: 10, buttons: 0 });
    await waitFor(() => {
      expect(container.querySelector('[data-terminal-command-hover="7"]')).toBeInTheDocument();
    });
    fireEvent.pointerLeave(pane);
    await waitFor(() => {
      expect(container.querySelector('[data-terminal-command-hover]')).toBeNull();
    });

    // Hovering then entering alternate screen hides both hover and failed rail.
    fireEvent.pointerMove(pane, { clientX: 80, clientY: 10, buttons: 0 });
    await waitFor(() => {
      expect(container.querySelector('[data-terminal-command-hover="7"]')).toBeInTheDocument();
    });
    await new Promise<void>((resolve) => {
      terminal.write('\u001b[?1049h', resolve);
    });
    await waitFor(() => {
      expect(container.querySelector('[data-terminal-command-hover]')).toBeNull();
      expect(container.querySelector('[data-terminal-command-failed]')).toBeNull();
    });
  });
});
