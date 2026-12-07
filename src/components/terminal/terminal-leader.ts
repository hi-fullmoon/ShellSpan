import { eventMatchesShortcut, isLeaderShortcutAction } from '@/lib/shortcuts';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import type { ShortcutAction, ShortcutBindings } from '@/types';
import type { TerminalSplitDirection } from './terminal-split';

// Vim/tmux-style leader key state machine for the terminal input layer.
// Pressing the leader (default Ctrl+B) arms the next keypress: a bound
// sub-key runs its command, any other key is swallowed (tmux semantics).
// The machine disarms after a timeout so a stray leader press does not
// eat future input.

export const TERMINAL_LEADER_TIMEOUT_MS = 3500;
export const TERMINAL_LEADER_HINT_DELAY_MS = 200;
const RESUME_GRACE_MS = 800;

const FOCUS_DIRECTIONS: Partial<Record<ShortcutAction, TerminalSplitDirection>> = {
  terminalFocusLeft: 'left',
  terminalFocusDown: 'bottom',
  terminalFocusUp: 'top',
  terminalFocusRight: 'right',
};

const SPLIT_DIRECTIONS: Partial<Record<ShortcutAction, TerminalSplitDirection>> = {
  terminalSplitRight: 'right',
  terminalSplitDown: 'bottom',
};

let armed = false;
let disarmTimer: number | null = null;
let timeoutPaused = false;
let remainingMs = TERMINAL_LEADER_TIMEOUT_MS;
let timerStartedAt = 0;
const armedListeners = new Set<(armed: boolean) => void>();

function setArmed(next: boolean): void {
  if (armed === next) return;
  armed = next;
  for (const listener of armedListeners) {
    listener(next);
  }
}

export function isTerminalLeaderArmed(): boolean {
  return armed;
}

export function subscribeTerminalLeaderArmed(listener: (armed: boolean) => void): () => void {
  armedListeners.add(listener);
  return () => {
    armedListeners.delete(listener);
  };
}

function clearDisarmTimer(): void {
  if (disarmTimer !== null) {
    window.clearTimeout(disarmTimer);
    disarmTimer = null;
  }
}

function scheduleDisarm(delayMs: number): void {
  clearDisarmTimer();
  remainingMs = delayMs;
  timerStartedAt = Date.now();
  disarmTimer = window.setTimeout(() => {
    disarmTimer = null;
    timeoutPaused = false;
    remainingMs = TERMINAL_LEADER_TIMEOUT_MS;
    setArmed(false);
  }, delayMs);
}

function disarm(): void {
  clearDisarmTimer();
  timeoutPaused = false;
  remainingMs = TERMINAL_LEADER_TIMEOUT_MS;
  setArmed(false);
}

function arm(): void {
  timeoutPaused = false;
  scheduleDisarm(TERMINAL_LEADER_TIMEOUT_MS);
  setArmed(true);
}

export function pauseTerminalLeaderTimeout(): void {
  if (!armed || timeoutPaused) return;
  timeoutPaused = true;
  const elapsed = Math.max(0, Date.now() - timerStartedAt);
  remainingMs = Math.max(RESUME_GRACE_MS, remainingMs - elapsed);
  clearDisarmTimer();
}

export function resumeTerminalLeaderTimeout(): void {
  if (!armed || !timeoutPaused) return;
  timeoutPaused = false;
  scheduleDisarm(remainingMs);
}

export function executeTerminalLeaderAction(action: ShortcutAction): void {
  if (!isLeaderShortcutAction(action)) return;
  disarm();
  dispatchLeaderCommand(action);
}

export function resetTerminalLeader(): void {
  disarm();
}

function effectiveShortcuts(): ShortcutBindings {
  return { ...DEFAULT_SHORTCUTS, ...useAppStore.getState().shortcuts };
}

function dispatchLeaderCommand(action: ShortcutAction): void {
  const focusDirection = FOCUS_DIRECTIONS[action];
  if (focusDirection) {
    document.dispatchEvent(new CustomEvent('shellspan:navigate-terminal-pane', {
      detail: { direction: focusDirection },
    }));
    return;
  }
  const splitDirection = SPLIT_DIRECTIONS[action];
  if (splitDirection) {
    document.dispatchEvent(new CustomEvent('shellspan:split-terminal-pane', {
      detail: { direction: splitDirection },
    }));
    return;
  }
  if (action === 'terminalZoomPane' || action === 'terminalEqualizePanes' || action === 'terminalSwapPane') {
    document.dispatchEvent(new CustomEvent('shellspan:arrange-terminal-panes', { detail: action }));
    return;
  }
  if (action === 'terminalPreviousCommand' || action === 'terminalNextCommand') {
    document.dispatchEvent(new CustomEvent('shellspan:jump-terminal-command', { detail: action === 'terminalPreviousCommand' }));
    return;
  }
  if (action === 'terminalToggleBroadcast') {
    document.dispatchEvent(new Event('shellspan:configure-terminal-broadcast'));
    return;
  }
  if (action === 'terminalScrollToBottom') {
    document.dispatchEvent(new Event('shellspan:scroll-terminal-bottom'));
    return;
  }
  if (action === 'terminalClosePane') {
    document.dispatchEvent(new Event('shellspan:close-terminal-tab'));
  }
}

const BARE_MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph']);

// Returns true when the keypress is consumed by the leader machine and
// must not reach the pty.
export function handleTerminalLeaderKeydown(event: KeyboardEvent): boolean {
  if (event.type !== 'keydown') return false;
  if (event.isComposing || event.keyCode === 229 || event.key === 'Process') return false;
  if (event.repeat) return armed;

  const shortcuts = effectiveShortcuts();

  if (armed) {
    if (BARE_MODIFIER_KEYS.has(event.key)) return false;
    disarm();
    // Pressing the leader key twice forwards a literal leader keystroke
    // to the PTY (tmux send-prefix semantics) instead of triggering a
    // bare sub-key that shares the same letter.
    if (eventMatchesShortcut(event, shortcuts.terminalLeader)) return false;
    // Modifier combos belong to app shortcuts, not the leader namespace.
    if (event.altKey || event.metaKey) return false;
    const key = event.key === ' ' ? 'space' : event.key.toLowerCase();
    const action = (Object.keys(shortcuts) as ShortcutAction[]).find(
      (candidate) => isLeaderShortcutAction(candidate) && shortcuts[candidate] === key,
    );
    // Unknown command keys are swallowed (tmux-style) so an intended
    // command never leaks into the shell as typed input.
    if (!action) return true;
    dispatchLeaderCommand(action);
    return true;
  }

  if (eventMatchesShortcut(event, shortcuts.terminalLeader)) {
    arm();
    return true;
  }
  return false;
}
