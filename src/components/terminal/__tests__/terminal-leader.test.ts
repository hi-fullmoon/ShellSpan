import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  executeTerminalLeaderAction,
  handleTerminalLeaderKeydown,
  pauseTerminalLeaderTimeout,
  resetTerminalLeader,
  resumeTerminalLeaderTimeout,
  TERMINAL_LEADER_TIMEOUT_MS,
} from '../terminal-leader';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';

const keydown = (init: KeyboardEventInit): KeyboardEvent =>
  new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });

const lastDetail = (listener: ReturnType<typeof vi.fn>): { direction: string } =>
  (listener.mock.calls[listener.mock.calls.length - 1][0] as CustomEvent).detail;

describe('terminal-leader', () => {
  beforeEach(() => {
    useAppStore.setState({ shortcuts: { ...DEFAULT_SHORTCUTS } });
    resetTerminalLeader();
  });

  afterEach(() => {
    resetTerminalLeader();
    vi.useRealTimers();
  });

  it('consumes the leader key and dispatches a focus command on the next key', () => {
    const navigate = vi.fn();
    document.addEventListener('shellspan:navigate-terminal-pane', navigate);

    expect(handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }))).toBe(true);
    expect(navigate).not.toHaveBeenCalled();

    expect(handleTerminalLeaderKeydown(keydown({ key: 'h' }))).toBe(true);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(lastDetail(navigate).direction).toBe('left');

    document.removeEventListener('shellspan:navigate-terminal-pane', navigate);
  });

  it('resolves all four focus directions', () => {
    const navigate = vi.fn();
    document.addEventListener('shellspan:navigate-terminal-pane', navigate);

    const cases: Array<[string, string]> = [
      ['h', 'left'],
      ['j', 'bottom'],
      ['k', 'top'],
      ['l', 'right'],
    ];
    for (const [key, direction] of cases) {
      handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
      expect(handleTerminalLeaderKeydown(keydown({ key }))).toBe(true);
      expect(lastDetail(navigate).direction).toBe(direction);
    }
    expect(navigate).toHaveBeenCalledTimes(4);

    document.removeEventListener('shellspan:navigate-terminal-pane', navigate);
  });

  it('matches the command key even while Ctrl is still held', () => {
    const navigate = vi.fn();
    document.addEventListener('shellspan:navigate-terminal-pane', navigate);

    handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
    expect(handleTerminalLeaderKeydown(keydown({ key: 'l', ctrlKey: true }))).toBe(true);
    expect(lastDetail(navigate).direction).toBe('right');

    document.removeEventListener('shellspan:navigate-terminal-pane', navigate);
  });

  it('dispatches split and close commands', () => {
    const split = vi.fn();
    const close = vi.fn();
    document.addEventListener('shellspan:split-terminal-pane', split);
    document.addEventListener('shellspan:close-terminal-tab', close);

    handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
    expect(handleTerminalLeaderKeydown(keydown({ key: 'v' }))).toBe(true);
    expect(lastDetail(split).direction).toBe('right');

    handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
    expect(handleTerminalLeaderKeydown(keydown({ key: 's' }))).toBe(true);
    expect(lastDetail(split).direction).toBe('bottom');

    handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
    expect(handleTerminalLeaderKeydown(keydown({ key: 'x' }))).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);

    document.removeEventListener('shellspan:split-terminal-pane', split);
    document.removeEventListener('shellspan:close-terminal-tab', close);
  });

  it('forwards a literal leader keypress when the leader is pressed twice (tmux send-prefix)', () => {
    const broadcast = vi.fn();
    document.addEventListener('shellspan:configure-terminal-broadcast', broadcast);

    expect(handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }))).toBe(true);
    expect(handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }))).toBe(false);
    expect(broadcast).not.toHaveBeenCalled();

    document.removeEventListener('shellspan:configure-terminal-broadcast', broadcast);
  });

  it('dispatches broadcast and scroll-to-bottom leader commands', () => {
    const broadcast = vi.fn();
    const scrollBottom = vi.fn();
    document.addEventListener('shellspan:configure-terminal-broadcast', broadcast);
    document.addEventListener('shellspan:scroll-terminal-bottom', scrollBottom);

    handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
    expect(handleTerminalLeaderKeydown(keydown({ key: 'b' }))).toBe(true);
    expect(broadcast).toHaveBeenCalledTimes(1);

    handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
    expect(handleTerminalLeaderKeydown(keydown({ key: 'g' }))).toBe(true);
    expect(scrollBottom).toHaveBeenCalledTimes(1);

    document.removeEventListener('shellspan:configure-terminal-broadcast', broadcast);
    document.removeEventListener('shellspan:scroll-terminal-bottom', scrollBottom);
  });

  it('swallows unknown command keys and disarms', () => {
    handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
    expect(handleTerminalLeaderKeydown(keydown({ key: 'q' }))).toBe(true);
    // Disarmed: the next plain key passes through to the pty.
    expect(handleTerminalLeaderKeydown(keydown({ key: 'q' }))).toBe(false);
  });

  it('passes through non-leader keys when not armed', () => {
    expect(handleTerminalLeaderKeydown(keydown({ key: 'h' }))).toBe(false);
    expect(handleTerminalLeaderKeydown(keydown({ key: 'f', metaKey: true }))).toBe(false);
    expect(handleTerminalLeaderKeydown(keydown({ key: 'k', ctrlKey: true }))).toBe(false);
  });

  it('passes alt/meta chords through while armed and disarms', () => {
    handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
    expect(handleTerminalLeaderKeydown(keydown({ key: '1', metaKey: true }))).toBe(false);
    expect(handleTerminalLeaderKeydown(keydown({ key: 'h' }))).toBe(false);
  });

  it('disarms after the timeout', () => {
    vi.useFakeTimers();
    handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
    vi.advanceTimersByTime(TERMINAL_LEADER_TIMEOUT_MS - 100);
    expect(handleTerminalLeaderKeydown(keydown({ key: 'Shift', shiftKey: true }))).toBe(false);
    vi.advanceTimersByTime(200);
    expect(handleTerminalLeaderKeydown(keydown({ key: 'h' }))).toBe(false);
  });

  it('pauses and resumes the timeout when requested and executes clicked actions', () => {
    vi.useFakeTimers();
    const split = vi.fn();
    document.addEventListener('shellspan:split-terminal-pane', split);

    handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
    vi.advanceTimersByTime(1000);
    pauseTerminalLeaderTimeout();
    vi.advanceTimersByTime(10_000);

    // Still armed while paused; clicking an action dispatches and disarms.
    executeTerminalLeaderAction('terminalSplitRight');
    expect(split).toHaveBeenCalledTimes(1);
    expect(handleTerminalLeaderKeydown(keydown({ key: 'h' }))).toBe(false);

    // Resuming after pause eventually disarms.
    handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
    pauseTerminalLeaderTimeout();
    resumeTerminalLeaderTimeout();
    vi.advanceTimersByTime(TERMINAL_LEADER_TIMEOUT_MS + 100);
    expect(handleTerminalLeaderKeydown(keydown({ key: 'h' }))).toBe(false);

    document.removeEventListener('shellspan:split-terminal-pane', split);
  });

  it('keeps the leader armed through key repeats of the leader itself', () => {
    const navigate = vi.fn();
    document.addEventListener('shellspan:navigate-terminal-pane', navigate);

    handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }));
    expect(handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true, repeat: true }))).toBe(true);
    expect(handleTerminalLeaderKeydown(keydown({ key: 'h' }))).toBe(true);
    expect(lastDetail(navigate).direction).toBe('left');

    document.removeEventListener('shellspan:navigate-terminal-pane', navigate);
  });

  it('follows customized leader and sub-key bindings', () => {
    useAppStore.getState().setShortcut('terminalLeader', 'mod+;');
    useAppStore.getState().setShortcut('terminalFocusLeft', 'a');
    const navigate = vi.fn();
    document.addEventListener('shellspan:navigate-terminal-pane', navigate);

    // The old default leader no longer arms.
    expect(handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }))).toBe(false);
    expect(handleTerminalLeaderKeydown(keydown({ key: ';', metaKey: true }))).toBe(true);
    expect(handleTerminalLeaderKeydown(keydown({ key: 'a' }))).toBe(true);
    expect(lastDetail(navigate).direction).toBe('left');

    document.removeEventListener('shellspan:navigate-terminal-pane', navigate);
  });

  it('ignores non-keydown events', () => {
    expect(
      handleTerminalLeaderKeydown(new KeyboardEvent('keyup', { key: 'b', ctrlKey: true })),
    ).toBe(false);
  });

  it('stays armed through bare Shift keydowns so shifted sub-keys like } work and ignores IME composition', () => {
    const arrange = vi.fn();
    document.addEventListener('shellspan:arrange-terminal-panes', arrange);

    expect(handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }))).toBe(true);
    expect(handleTerminalLeaderKeydown(keydown({ key: 'Shift', shiftKey: true }))).toBe(false);
    expect(handleTerminalLeaderKeydown(keydown({ key: '}', shiftKey: true }))).toBe(true);
    expect(arrange).toHaveBeenCalledTimes(1);
    expect((arrange.mock.calls[0][0] as CustomEvent).detail).toBe('terminalSwapPane');

    expect(handleTerminalLeaderKeydown(keydown({ key: 'b', ctrlKey: true }))).toBe(true);
    expect(handleTerminalLeaderKeydown(keydown({ key: 'Process', isComposing: true }))).toBe(false);

    document.removeEventListener('shellspan:arrange-terminal-panes', arrange);
  });
});
