import { getPlatform, type Platform } from '@/lib/platform';
import type { ShortcutAction, ShortcutBindings } from '@/types';

const MODIFIER_KEYS = new Set(['Control', 'Meta', 'Alt', 'Shift']);

function shortcutKey(key: string, shifted: boolean): string {
  // Shift+[ / Shift+] / Shift+. / Shift+, report shifted symbols in browser keyboard events.
  if (shifted && key === '{') return '[';
  if (shifted && key === '}') return ']';
  if (shifted && key === '>') return '.';
  if (shifted && key === '<') return ',';
  return key === ' ' ? 'space' : key.toLowerCase();
}

function overlappingChord(binding: string): string {
  const parts = binding.toLowerCase().split('+');
  const key = shortcutKey(parts.pop() ?? '', parts.includes('shift'));
  // Fold ctrl into mod for conflict detection so persisted bindings stay
  // conflict-free across platforms (on Windows/Linux, mod maps to Control).
  return [...new Set(parts.map((part) => part === 'ctrl' ? 'mod' : part))].sort().concat(key).join('+');
}

export type ShortcutScope = 'global' | 'terminal' | 'sftp';

export const SHORTCUT_SCOPES: Record<ShortcutAction, ShortcutScope> = {
  openWorkbench: 'global',
  openTerminal: 'global',
  openSftp: 'global',
  openSettings: 'global',
  openShortcuts: 'global',
  openCommandPalette: 'global',
  toggleAiPanel: 'global',
  newAiSession: 'global',
  toggleAgentWorkspace: 'global',
  toggleAgentWorkspaceSidebar: 'global',
  openAgentWorkspaceLauncher: 'global',
  toggleAgentWorkspaceRightPaneMaximized: 'global',
  newTerminalTab: 'terminal',
  closeTerminalTab: 'terminal',
  switchTerminalTab: 'terminal',
  nextTerminalTab: 'terminal',
  previousTerminalTab: 'terminal',
  findTerminal: 'terminal',
  terminalInlineAi: 'terminal',
  terminalClearScreen: 'terminal',
  terminalSendToAi: 'terminal',
  newSftpConnection: 'sftp',
  findSftp: 'sftp',
  closeSftpTab: 'sftp',
  switchSftpTab: 'sftp',
  nextSftpTab: 'sftp',
  previousSftpTab: 'sftp',
  sftpRefresh: 'sftp',
  sftpNewFolder: 'sftp',
  sftpToggleHiddenFiles: 'sftp',
  sftpFocusPath: 'sftp',
  sftpParentDirectory: 'sftp',
  sftpOpenTerminalHere: 'sftp',
  terminalLeader: 'terminal',
  terminalFocusLeft: 'terminal',
  terminalFocusDown: 'terminal',
  terminalFocusUp: 'terminal',
  terminalFocusRight: 'terminal',
  terminalSplitRight: 'terminal',
  terminalSplitDown: 'terminal',
  terminalZoomPane: 'terminal',
  terminalEqualizePanes: 'terminal',
  terminalSwapPane: 'terminal',
  terminalPreviousCommand: 'terminal',
  terminalNextCommand: 'terminal',
  terminalToggleBroadcast: 'terminal',
  terminalScrollToBottom: 'terminal',
  terminalClosePane: 'terminal',
};

// Actions resolved as the key after the leader prefix (e.g. Ctrl+B then H).
// Their bindings are bare keys living in the leader namespace, not chords.
export const LEADER_SHORTCUT_ACTIONS: readonly ShortcutAction[] = [
  'terminalFocusLeft',
  'terminalFocusDown',
  'terminalFocusUp',
  'terminalFocusRight',
  'terminalSplitRight',
  'terminalSplitDown',
  'terminalZoomPane',
  'terminalEqualizePanes',
  'terminalSwapPane',
  'terminalPreviousCommand',
  'terminalNextCommand',
  'terminalToggleBroadcast',
  'terminalScrollToBottom',
  'terminalClosePane',
];

export function isLeaderShortcutAction(action: ShortcutAction): boolean {
  return LEADER_SHORTCUT_ACTIONS.includes(action);
}

export function findShortcutConflict(
  bindings: ShortcutBindings,
  action: ShortcutAction,
  candidate: string,
): ShortcutAction | null {
  if (!candidate) return null;
  const candidateIsLeaderKey = isLeaderShortcutAction(action);
  for (const other of Object.keys(bindings) as ShortcutAction[]) {
    if (other === action || !bindings[other]) continue;
    const otherIsLeaderKey = isLeaderShortcutAction(other);
    // Leader sub-keys share one namespace; a chord never collides with them.
    if (candidateIsLeaderKey || otherIsLeaderKey) {
      if (candidateIsLeaderKey && otherIsLeaderKey && bindings[other] === candidate) return other;
      continue;
    }
    if (overlappingChord(bindings[other]) !== overlappingChord(candidate)) continue;
    // Chords collide only within the same scope, or against a global one.
    if (
      SHORTCUT_SCOPES[action] === 'global'
      || SHORTCUT_SCOPES[other] === 'global'
      || SHORTCUT_SCOPES[action] === SHORTCUT_SCOPES[other]
    ) {
      return other;
    }
  }
  return null;
}

export function shortcutFromKeyboardEvent(
  event: KeyboardEvent,
  preserveCtrl = false,
  platform: Platform = getPlatform(),
): string | null {
  if (!event.key || MODIFIER_KEYS.has(event.key)) return null;
  // The binding format cannot express Control + Meta simultaneously, and
  // Windows/Linux do not bind standalone Meta (Win/Super) chords.
  if (event.ctrlKey && event.metaKey) return null;
  if ((platform === 'windows' || platform === 'linux') && event.metaKey) return null;

  const key = shortcutKey(event.key, event.shiftKey);
  const parts: string[] = [];
  // 'mod' folds Cmd (macOS) and Ctrl (Windows/Linux) into one portable token.
  // On macOS, a literal Control press (without Cmd) stays in the 'ctrl'
  // namespace so recorded bindings match what actually triggers, and callers
  // needing literal Control on any platform (e.g. terminalLeader) pass preserveCtrl.
  if (event.metaKey || event.ctrlKey) {
    parts.push((preserveCtrl || platform === 'macos') && !event.metaKey ? 'ctrl' : 'mod');
  }
  if (event.altKey) parts.push('alt');
  if (event.shiftKey) parts.push('shift');

  if (parts.length === 0 || key === 'escape') return null;
  return [...parts, key].join('+');
}

// Captures a leader sub-key binding: a single printable key without
// ctrl/alt/meta (shift folds into the key itself, e.g. Shift+H records "h").
export function shortcutFromBareKeyEvent(event: KeyboardEvent): string | null {
  if (!event.key || MODIFIER_KEYS.has(event.key)) return null;
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  if (event.key.length !== 1) return null;
  return event.key === ' ' ? 'space' : event.key.toLowerCase();
}

export function eventMatchesShortcut(
  event: KeyboardEvent,
  shortcut?: string,
  platform: Platform = getPlatform(),
): boolean {
  if (!shortcut || !event.key) return false;
  const parts = shortcut.split('+');
  const key = shortcutKey(parts[parts.length - 1], parts.includes('shift'));
  const eventKey = shortcutKey(event.key, event.shiftKey);

  // 'ctrl' always requires literal Control (never Cmd).
  // 'mod' maps to Cmd on macOS and Ctrl on Windows/Linux so macOS Control
  // chords (e.g. Ctrl+W / Ctrl+K / Ctrl+F in a shell) are never hijacked.
  const modifierMatch = parts.includes('ctrl')
    ? event.ctrlKey && !event.metaKey
    : parts.includes('mod')
      ? platform === 'macos'
        ? event.metaKey && !event.ctrlKey
        : platform === 'windows' || platform === 'linux'
          ? event.ctrlKey && !event.metaKey
          : event.metaKey || event.ctrlKey
      : !event.metaKey && !event.ctrlKey;

  return (
    key === eventKey &&
    modifierMatch &&
    parts.includes('alt') === event.altKey &&
    parts.includes('shift') === event.shiftKey
  );
}

export function getShortcutKeys(shortcut: string | undefined, platform: Platform): string[] {
  if (!shortcut) return [];
  const labels: Record<string, string> = {
    mod: platform === 'macos' ? '⌘' : 'Ctrl',
    ctrl: 'Ctrl',
    alt: platform === 'macos' ? '⌥' : 'Alt',
    shift: platform === 'macos' ? '⇧' : 'Shift',
    space: 'Space',
    arrowup: '↑',
    arrowdown: '↓',
    arrowleft: '←',
    arrowright: '→',
    ',': ',',
  };

  return shortcut.split('+').map((part) => labels[part] ?? part.toUpperCase());
}
