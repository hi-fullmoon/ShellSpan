import { describe, expect, it } from 'vitest';
import {
  eventMatchesShortcut,
  findShortcutConflict,
  getShortcutKeys,
  shortcutFromBareKeyEvent,
  shortcutFromKeyboardEvent,
} from '../shortcuts';
import { DEFAULT_SHORTCUTS } from '@/stores/appStore';

describe('shortcuts', () => {
  it('records and matches shifted brackets and punctuation consistently', () => {
    for (const [key, base] of [['{', '['], ['}', ']'], ['>', '.'], ['<', ',']]) {
      const event = new KeyboardEvent('keydown', { key, metaKey: true, shiftKey: true });
      expect(shortcutFromKeyboardEvent(event)).toBe(`mod+shift+${base}`);
      expect(eventMatchesShortcut(event, `mod+shift+${base}`)).toBe(true);
    }
  });
  it('keeps legacy brace bindings working and detects equivalent chords', () => {
    const event = new KeyboardEvent('keydown', { key: '}', ctrlKey: true, shiftKey: true });
    expect(eventMatchesShortcut(event, 'mod+shift+}')).toBe(true);
    expect(findShortcutConflict({ ...DEFAULT_SHORTCUTS, closeSftpTab: 'ctrl+shift+}' }, 'findSftp', 'mod+shift+]')).toBe('closeSftpTab');
  });
  it('normalizes Command on macOS and Control on Windows/Linux to a portable modifier', () => {
    expect(shortcutFromKeyboardEvent(new KeyboardEvent('keydown', { key: '2', metaKey: true }), false, 'macos')).toBe('mod+2');
    expect(shortcutFromKeyboardEvent(new KeyboardEvent('keydown', { key: '2', ctrlKey: true }), false, 'windows')).toBe('mod+2');
    expect(shortcutFromKeyboardEvent(new KeyboardEvent('keydown', { key: '2', ctrlKey: true }), false, 'linux')).toBe('mod+2');
  });

  it('requires a modifier and ignores modifier-only presses', () => {
    expect(shortcutFromKeyboardEvent(new KeyboardEvent('keydown', { key: 'a' }))).toBeNull();
    expect(shortcutFromKeyboardEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }))).toBeNull();
  });

  it('matches all modifiers exactly', () => {
    expect(eventMatchesShortcut(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, shiftKey: true }), 'mod+shift+k')).toBe(true);
    expect(eventMatchesShortcut(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, shiftKey: true }), 'mod+k')).toBe(false);
  });

  it('treats the ctrl token as literal Control, distinct from mod', () => {
    const ctrlB = new KeyboardEvent('keydown', { key: 'b', ctrlKey: true });
    const metaB = new KeyboardEvent('keydown', { key: 'b', metaKey: true });
    expect(eventMatchesShortcut(ctrlB, 'ctrl+b', 'macos')).toBe(true);
    expect(eventMatchesShortcut(metaB, 'ctrl+b', 'macos')).toBe(false);
    expect(eventMatchesShortcut(ctrlB, 'ctrl+b', 'windows')).toBe(true);
    expect(eventMatchesShortcut(metaB, 'ctrl+b', 'windows')).toBe(false);
    // On unknown ('other') platforms, mod falls back to accepting either modifier.
    expect(eventMatchesShortcut(ctrlB, 'mod+b', 'other')).toBe(true);
    expect(eventMatchesShortcut(metaB, 'mod+b', 'other')).toBe(true);
  });

  it('keeps mod and ctrl distinct per platform so macOS Control shell keys are never hijacked', () => {
    const ctrlK = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true });
    const metaK = new KeyboardEvent('keydown', { key: 'k', metaKey: true });
    const ctrlW = new KeyboardEvent('keydown', { key: 'w', ctrlKey: true });
    const metaW = new KeyboardEvent('keydown', { key: 'w', metaKey: true });
    const ctrlF = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true });
    const ctrlSlash = new KeyboardEvent('keydown', { key: '/', ctrlKey: true });

    expect(eventMatchesShortcut(metaK, 'mod+k', 'macos')).toBe(true);
    expect(eventMatchesShortcut(ctrlK, 'mod+k', 'macos')).toBe(false);
    expect(eventMatchesShortcut(metaW, 'mod+w', 'macos')).toBe(true);
    expect(eventMatchesShortcut(ctrlW, 'mod+w', 'macos')).toBe(false);
    expect(eventMatchesShortcut(ctrlF, 'mod+f', 'macos')).toBe(false);
    expect(eventMatchesShortcut(ctrlSlash, 'mod+/', 'macos')).toBe(false);
    expect(eventMatchesShortcut(ctrlK, 'ctrl+k', 'macos')).toBe(true);
    expect(eventMatchesShortcut(metaK, 'ctrl+k', 'macos')).toBe(false);

    expect(eventMatchesShortcut(ctrlK, 'mod+k', 'windows')).toBe(true);
    expect(eventMatchesShortcut(metaK, 'mod+k', 'windows')).toBe(false);
    expect(eventMatchesShortcut(ctrlK, 'mod+k', 'linux')).toBe(true);
    expect(eventMatchesShortcut(metaK, 'mod+k', 'linux')).toBe(false);

    expect(shortcutFromKeyboardEvent(metaK, false, 'macos')).toBe('mod+k');
    expect(shortcutFromKeyboardEvent(ctrlK, false, 'macos')).toBe('ctrl+k');
    expect(shortcutFromKeyboardEvent(ctrlK, false, 'windows')).toBe('mod+k');
    expect(shortcutFromKeyboardEvent(ctrlK, false, 'linux')).toBe('mod+k');

    // Reject Meta-only chords on Windows/Linux and simultaneous Ctrl+Meta chords
    // so every recorded binding matches what actually triggers.
    const ctrlMetaK = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, metaKey: true });
    expect(shortcutFromKeyboardEvent(metaK, false, 'windows')).toBeNull();
    expect(shortcutFromKeyboardEvent(metaK, true, 'windows')).toBeNull();
    expect(shortcutFromKeyboardEvent(metaK, false, 'linux')).toBeNull();
    expect(shortcutFromKeyboardEvent(ctrlMetaK, false, 'macos')).toBeNull();
    expect(shortcutFromKeyboardEvent(ctrlMetaK, false, 'windows')).toBeNull();
    expect(shortcutFromKeyboardEvent(ctrlMetaK, false, 'linux')).toBeNull();
  });

  it('records a literal Control chord when preserveCtrl is set', () => {
    expect(shortcutFromKeyboardEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true }), true, 'windows')).toBe('ctrl+b');
    expect(shortcutFromKeyboardEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true }), false, 'windows')).toBe('mod+b');
    expect(shortcutFromKeyboardEvent(new KeyboardEvent('keydown', { key: 'b', metaKey: true }), true, 'macos')).toBe('mod+b');
    expect(shortcutFromKeyboardEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true }), true, 'macos')).toBe('ctrl+b');
  });

  it('renders the ctrl token as a Ctrl label on every platform', () => {
    expect(getShortcutKeys('ctrl+b', 'macos')).toEqual(['Ctrl', 'B']);
    expect(getShortcutKeys('ctrl+b', 'windows')).toEqual(['Ctrl', 'B']);
  });

  it('formats platform-specific key labels', () => {
    expect(getShortcutKeys('mod+shift+k', 'macos')).toEqual(['⌘', '⇧', 'K']);
    expect(getShortcutKeys('mod+shift+k', 'windows')).toEqual(['Ctrl', 'Shift', 'K']);
    expect(getShortcutKeys('mod+arrowup', 'macos')).toEqual(['⌘', '↑']);
    expect(getShortcutKeys('mod+arrowup', 'windows')).toEqual(['Ctrl', '↑']);
  });

  it('safely ignores missing persisted bindings', () => {
    expect(eventMatchesShortcut(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true }), undefined)).toBe(false);
    expect(getShortcutKeys(undefined, 'macos')).toEqual([]);
  });
});

describe('shortcutFromBareKeyEvent', () => {
  it('captures a single printable key', () => {
    expect(shortcutFromBareKeyEvent(new KeyboardEvent('keydown', { key: 'h' }))).toBe('h');
    expect(shortcutFromBareKeyEvent(new KeyboardEvent('keydown', { key: 'H', shiftKey: true }))).toBe('h');
    expect(shortcutFromBareKeyEvent(new KeyboardEvent('keydown', { key: ' ' }))).toBe('space');
  });

  it('rejects modifiers, modifier-only presses, and non-printable keys', () => {
    expect(shortcutFromBareKeyEvent(new KeyboardEvent('keydown', { key: 'h', ctrlKey: true }))).toBeNull();
    expect(shortcutFromBareKeyEvent(new KeyboardEvent('keydown', { key: 'h', metaKey: true }))).toBeNull();
    expect(shortcutFromBareKeyEvent(new KeyboardEvent('keydown', { key: 'h', altKey: true }))).toBeNull();
    expect(shortcutFromBareKeyEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }))).toBeNull();
    expect(shortcutFromBareKeyEvent(new KeyboardEvent('keydown', { key: 'Escape' }))).toBeNull();
    expect(shortcutFromBareKeyEvent(new KeyboardEvent('keydown', { key: 'Enter' }))).toBeNull();
  });
});

describe('findShortcutConflict', () => {
  const bindings = { ...DEFAULT_SHORTCUTS };

  it('flags a chord shared with a global action from any scope', () => {
    expect(findShortcutConflict(bindings, 'newTerminalTab', 'mod+2')).toBe('openTerminal');
    expect(findShortcutConflict(bindings, 'openSftp', 'mod+2')).toBe('openTerminal');
  });

  it('flags a chord shared within the same section scope', () => {
    expect(findShortcutConflict(bindings, 'closeTerminalTab', 'mod+t')).toBe('newTerminalTab');
  });

  it('allows the same chord in different section scopes', () => {
    // newTerminalTab (terminal) and newSftpConnection (sftp) both use mod+t.
    expect(findShortcutConflict(bindings, 'newSftpConnection', 'mod+t')).toBeNull();
    // The terminal leader may reuse a chord bound in the sftp scope.
    expect(findShortcutConflict(bindings, 'newSftpConnection', 'ctrl+b')).toBeNull();
  });

  it('flags the terminal leader against terminal-scoped chords', () => {
    expect(findShortcutConflict(bindings, 'findTerminal', 'ctrl+b')).toBe('terminalLeader');
  });

  it('flags duplicate leader sub-keys but never against chords', () => {
    expect(findShortcutConflict(bindings, 'terminalFocusRight', 'h')).toBe('terminalFocusLeft');
    expect(findShortcutConflict(bindings, 'terminalFocusLeft', 'ctrl+b')).toBeNull();
    expect(findShortcutConflict(bindings, 'terminalFocusLeft', 'mod+1')).toBeNull();
  });

  it('ignores the action being edited itself', () => {
    expect(findShortcutConflict(bindings, 'terminalFocusLeft', 'h')).toBeNull();
    expect(findShortcutConflict(bindings, 'newTerminalTab', 'mod+t')).toBeNull();
  });

  it('has zero conflicts across all default shortcuts', () => {
    for (const [action, binding] of Object.entries(bindings)) {
      expect(
        findShortcutConflict(bindings, action as keyof typeof bindings, binding),
        `conflict for default shortcut ${action}=${binding}`,
      ).toBeNull();
    }
  });
});
