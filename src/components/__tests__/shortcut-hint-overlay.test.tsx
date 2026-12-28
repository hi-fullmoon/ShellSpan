import React from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { changeLocale } from '@/locales';
import type { Platform } from '@/lib/platform';

const mockPlatform = vi.hoisted(() => ({ current: 'macos' as Platform }));

vi.mock('@/hooks/usePlatform', () => ({
  usePlatform: () => mockPlatform.current,
}));

import { isActionAvailableInContext, ShortcutHintOverlay } from '../shortcut-hint-overlay';
import {
  handleTerminalLeaderKeydown,
  resetTerminalLeader,
  TERMINAL_LEADER_HINT_DELAY_MS,
  TERMINAL_LEADER_TIMEOUT_MS,
} from '@/components/terminal/terminal-leader';
import { DEFAULT_HOLD_DELAY_MACOS_MS } from '@/hooks/useModifierHoldHint';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';

function mockRect(el: HTMLElement, rect: Partial<DOMRect>): void {
  const full: DOMRect = {
    x: rect.left ?? 0,
    y: rect.top ?? 0,
    left: rect.left ?? 0,
    top: rect.top ?? 0,
    width: rect.width ?? 80,
    height: rect.height ?? 28,
    right: rect.right ?? (rect.left ?? 0) + (rect.width ?? 80),
    bottom: rect.bottom ?? (rect.top ?? 0) + (rect.height ?? 28),
    toJSON: () => ({}),
  };
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(full);
}

describe('ShortcutHintOverlay', () => {
  beforeAll(async () => {
    await changeLocale('en-US');
  });

  beforeEach(() => {
    vi.useFakeTimers();
    mockPlatform.current = 'macos';
    resetTerminalLeader();
    useAgentWorkspaceStore.setState({ enabled: false, terminalOpen: false });
    useAppStore.setState({
      locale: 'en-US',
      activeSection: 'workbench',
      showAgentWorkspace: true,
      shortcutHoldHints: true,
      shortcuts: { ...DEFAULT_SHORTCUTS },
    });
  });

  afterEach(() => {
    resetTerminalLeader();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('renders nothing while idle', () => {
    render(<ShortcutHintOverlay />);
    expect(document.querySelector('[data-slot="shortcut-hint-overlay"]')).toBeNull();
  });

  it('shows spatial badges for visible in-scope anchors and narrows on Shift', () => {
    const { container } = render(
      <>
        <button type="button" data-shortcut-action="openTerminal">Terminal</button>
        <button type="button" data-shortcut-action="toggleAiPanel" data-shortcut-hint-placement="center">AI</button>
        <button type="button" data-shortcut-action="findSftp">SFTP Find</button>
        <button type="button" data-shortcut-action="openSftp">Hidden SFTP</button>
        <div aria-hidden="true">
          <button type="button" data-shortcut-action="newAiSession">Hidden Ancestor AI</button>
        </div>
        <ShortcutHintOverlay />
      </>,
    );

    const terminalBtn = container.querySelector<HTMLElement>('[data-shortcut-action="openTerminal"]')!;
    const aiBtn = container.querySelector<HTMLElement>('[data-shortcut-action="toggleAiPanel"]')!;
    const sftpFindBtn = container.querySelector<HTMLElement>('[data-shortcut-action="findSftp"]')!;
    const hiddenSftpBtn = container.querySelector<HTMLElement>('[data-shortcut-action="openSftp"]')!;
    const hiddenAncestorBtn = container.querySelector<HTMLElement>('[data-shortcut-action="newAiSession"]')!;

    mockRect(terminalBtn, { left: 100, top: 8, width: 80, height: 28 });
    mockRect(aiBtn, { left: 500, top: 8, width: 28, height: 28 });
    mockRect(sftpFindBtn, { left: 200, top: 80, width: 28, height: 28 });
    mockRect(hiddenSftpBtn, { left: 0, top: 0, width: 0, height: 0 });
    mockRect(hiddenAncestorBtn, { left: 320, top: 48, width: 28, height: 28 });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
      vi.advanceTimersByTime(DEFAULT_HOLD_DELAY_MACOS_MS);
    });

    const terminalBadge = document.querySelector<HTMLElement>('[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="openTerminal"]');
    const aiBadge = document.querySelector<HTMLElement>('[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="toggleAiPanel"]');
    const sftpFindBadge = document.querySelector('[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="findSftp"]');
    const hiddenBadge = document.querySelector('[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="openSftp"]');

    expect(terminalBadge?.textContent).toBe('2');
    expect(terminalBadge?.getAttribute('data-shortcut-hint-matched')).toBe('true');
    expect(terminalBadge?.getAttribute('data-shortcut-hint-placement')).toBe('bottom');
    expect(terminalBadge?.style.left).toBe('140px');
    expect(terminalBadge?.style.top).toBe('36px');
    expect(aiBadge?.textContent).toBe('⇧A');
    expect(aiBadge?.getAttribute('data-shortcut-hint-matched')).toBe('true');
    expect(aiBadge?.getAttribute('data-shortcut-hint-placement')).toBe('center');
    expect(aiBadge?.style.left).toBe('514px');
    expect(aiBadge?.style.top).toBe('22px');
    expect(sftpFindBadge).toBeNull();
    expect(hiddenBadge).toBeNull();
    expect(
      document.querySelector('[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="newAiSession"]'),
    ).toBeNull();

    // Non-anchored contextual items appear in the bottom HUD without duplicating anchored badges.
    const holdHud = document.querySelector<HTMLElement>('[data-slot="shortcut-hint-hud"]');
    const commandPaletteItem = document.querySelector<HTMLElement>(
      '[data-slot="shortcut-hint-hud-item"][data-shortcut-hint-action="openCommandPalette"]',
    );
    expect(holdHud?.className).toContain('px-2');
    expect(holdHud?.className).toContain('py-1.5');
    expect(holdHud?.querySelector('[data-slot="kbd"]')?.className).toContain('h-[18px]');
    expect(holdHud?.querySelector('[data-slot="kbd"]')?.className).toContain('rounded-[4px]');
    expect(commandPaletteItem?.querySelector('[data-slot="kbd"]')?.textContent).toBe('K');
    expect(commandPaletteItem?.className).toContain('gap-1.5');
    expect(commandPaletteItem?.parentElement?.className).toContain('min-w-0');
    expect(commandPaletteItem?.parentElement?.className).toContain('gap-3');
    expect(commandPaletteItem?.querySelector('[data-slot="kbd"]')?.className).toContain('h-[18px]');
    expect(document.querySelector('[data-slot="shortcut-hint-hud-item"][data-shortcut-hint-action="openTerminal"]')).toBeNull();

    // Pressing Shift narrows hints to mod+shift+ bindings and strips the held ⇧ prefix.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', metaKey: true, shiftKey: true, bubbles: true }));
    });

    expect(
      document.querySelector('[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="openTerminal"]')?.getAttribute('data-shortcut-hint-matched'),
    ).toBe('false');
    const narrowedAiBadge = document.querySelector('[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="toggleAiPanel"]');
    expect(narrowedAiBadge?.getAttribute('data-shortcut-hint-matched')).toBe('true');
    expect(narrowedAiBadge?.textContent).toBe('A');
  });

  it('reflects customized shortcuts and respects the shortcutHoldHints preference', () => {
    useAppStore.getState().setShortcut('openTerminal', 'mod+9');

    const { container } = render(
      <>
        <button type="button" data-shortcut-action="openTerminal">Terminal</button>
        <ShortcutHintOverlay />
      </>,
    );
    mockRect(container.querySelector<HTMLElement>('[data-shortcut-action="openTerminal"]')!, { left: 100, top: 8 });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
      vi.advanceTimersByTime(DEFAULT_HOLD_DELAY_MACOS_MS);
    });
    expect(
      document.querySelector('[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="openTerminal"]')?.textContent,
    ).toBe('9');

    act(() => {
      useAppStore.getState().setShortcutHoldHints(false);
    });
    expect(document.querySelector('[data-slot="shortcut-hint-overlay"]')).toBeNull();
  });

  it('prefers the focused SFTP pane when both panes expose the same shortcut action', () => {
    useAppStore.setState({ activeSection: 'sftp' });

    const { container } = render(
      <>
        <div data-sftp-pane="local">
          <button type="button" data-shortcut-action="findSftp" data-shortcut-hint-placement="center">Local Find</button>
        </div>
        <div data-sftp-pane="remote">
          <button type="button" data-shortcut-action="findSftp" data-shortcut-hint-placement="center">Remote Find</button>
        </div>
        <ShortcutHintOverlay />
      </>,
    );

    const buttons = container.querySelectorAll<HTMLElement>('[data-shortcut-action="findSftp"]');
    mockRect(buttons[0], { left: 100, top: 60, width: 28, height: 28 });
    mockRect(buttons[1], { left: 600, top: 60, width: 28, height: 28 });
    buttons[1].focus();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
      vi.advanceTimersByTime(DEFAULT_HOLD_DELAY_MACOS_MS);
    });

    const badges = document.querySelectorAll<HTMLElement>('[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="findSftp"]');
    expect(badges).toHaveLength(1);
    expect(badges[0].style.left).toBe('614px');

    // Multi-row contextual HUD (SFTP has >3 items) shares the same compact padding and spacing tokens,
    // and includes menu-only SFTP shortcuts such as sftpOpenTerminalHere.
    const sftpHoldHud = document.querySelector<HTMLElement>('[data-slot="shortcut-hint-hud"]');
    const sftpHudItem = document.querySelector<HTMLElement>('[data-slot="shortcut-hint-hud-item"]');
    expect(sftpHoldHud?.className).toContain('px-2');
    expect(sftpHoldHud?.className).toContain('py-1.5');
    expect(sftpHoldHud?.className).toContain('gap-1.5');
    expect(sftpHudItem?.parentElement?.className).toContain('min-w-0');
    expect(sftpHudItem?.parentElement?.className).toContain('gap-x-3.5');
    expect(sftpHudItem?.querySelector('[data-slot="kbd"]')?.className).toContain('h-[18px]');
    expect(
      document.querySelector('[data-slot="shortcut-hint-hud-item"][data-shortcut-hint-action="sftpOpenTerminalHere"]'),
    ).not.toBeNull();
  });

  it('defaults sftpOpenTerminalHere to the remote pane when neither remote pane is focused and supports center-end placement', () => {
    useAppStore.setState({ activeSection: 'sftp' });

    const { container } = render(
      <>
        <div data-sftp-pane="local">
          <button type="button" data-shortcut-action="sftpOpenTerminalHere" data-shortcut-hint-placement="center">Left</button>
          <div data-shortcut-action="sftpFocusPath" data-shortcut-hint-placement="center-end">Path</div>
        </div>
        <div data-sftp-pane="remote">
          <button type="button" data-shortcut-action="sftpOpenTerminalHere" data-shortcut-hint-placement="center">Right</button>
        </div>
        <ShortcutHintOverlay />
      </>,
    );

    const terminalBtns = container.querySelectorAll<HTMLElement>('[data-shortcut-action="sftpOpenTerminalHere"]');
    const pathBar = container.querySelector<HTMLElement>('[data-shortcut-action="sftpFocusPath"]')!;
    mockRect(terminalBtns[0], { left: 100, top: 60, width: 28, height: 28 });
    mockRect(terminalBtns[1], { left: 600, top: 60, width: 28, height: 28 });
    mockRect(pathBar, { left: 20, top: 100, width: 300, height: 36 });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
      vi.advanceTimersByTime(DEFAULT_HOLD_DELAY_MACOS_MS);
    });

    const termBadge = document.querySelector<HTMLElement>('[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="sftpOpenTerminalHere"]');
    const pathBadge = document.querySelector<HTMLElement>('[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="sftpFocusPath"]');
    expect(termBadge?.style.left).toBe('614px');
    expect(pathBadge?.style.left).toBe('304px');
    expect(pathBadge?.style.top).toBe('118px');
  });

  it('suppresses hold hints while a modal dialog is open', () => {
    const { container } = render(
      <>
        <button type="button" data-shortcut-action="openTerminal">Terminal</button>
        <div role="dialog">Settings</div>
        <ShortcutHintOverlay />
      </>,
    );
    mockRect(container.querySelector<HTMLElement>('[data-shortcut-action="openTerminal"]')!, { left: 100, top: 8 });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
      vi.advanceTimersByTime(DEFAULT_HOLD_DELAY_MACOS_MS);
    });

    expect(document.querySelector('[data-slot="shortcut-hint-overlay"]')).toBeNull();
  });

  it('delays the terminal leader which-key HUD, pauses on hover, supports click execution, and hides on timeout or Escape', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    const split = vi.fn();
    document.addEventListener('shellspan:split-terminal-pane', split);
    render(<ShortcutHintOverlay />);

    act(() => {
      handleTerminalLeaderKeydown(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(TERMINAL_LEADER_HINT_DELAY_MS - 10);
    });
    expect(document.querySelector('[data-slot="terminal-leader-hud"]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(10);
    });

    const hud = document.querySelector<HTMLElement>('[data-slot="terminal-leader-hud"]');
    expect(hud).not.toBeNull();
    expect(hud?.className).toContain('px-2');
    expect(hud?.className).toContain('pt-1.5');
    expect(hud?.className).toContain('pb-1');
    const splitButton = hud?.querySelector<HTMLButtonElement>(
      '[data-slot="terminal-leader-hud-item"][data-shortcut-hint-action="terminalSplitRight"]',
    );
    expect(splitButton?.textContent).toContain('V');
    expect(splitButton?.className).toContain('px-1');
    expect(splitButton?.className).toContain('py-0.5');
    expect(splitButton?.querySelector('[data-slot="kbd"]')?.className).toContain('h-[18px]');

    // Clicking an item executes the command and dismisses the HUD.
    act(() => {
      splitButton?.click();
    });
    expect(split).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-slot="terminal-leader-hud"]')).toBeNull();

    // Re-arm and verify Escape cancels immediately.
    act(() => {
      handleTerminalLeaderKeydown(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(TERMINAL_LEADER_HINT_DELAY_MS);
    });
    expect(document.querySelector('[data-slot="terminal-leader-hud"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[data-slot="terminal-leader-hud"]')).toBeNull();

    // Re-arm and verify automatic timeout dismissal after the extended window.
    act(() => {
      handleTerminalLeaderKeydown(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(TERMINAL_LEADER_HINT_DELAY_MS);
    });
    expect(document.querySelector('[data-slot="terminal-leader-hud"]')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(TERMINAL_LEADER_TIMEOUT_MS);
    });
    expect(document.querySelector('[data-slot="terminal-leader-hud"]')).toBeNull();

    // Disabling shortcutHoldHints suppresses the leader HUD while leaving leader shortcuts
    // and Escape/pointer/blur cancellation functional.
    act(() => {
      useAppStore.getState().setShortcutHoldHints(false);
    });
    act(() => {
      handleTerminalLeaderKeydown(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(TERMINAL_LEADER_HINT_DELAY_MS);
    });
    expect(document.querySelector('[data-slot="terminal-leader-hud"]')).toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    act(() => {
      handleTerminalLeaderKeydown(new KeyboardEvent('keydown', { key: 'v', bubbles: true }));
    });
    expect(split).toHaveBeenCalledTimes(1);

    act(() => {
      handleTerminalLeaderKeydown(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }));
    });
    act(() => {
      handleTerminalLeaderKeydown(new KeyboardEvent('keydown', { key: 'v', bubbles: true }));
    });
    expect(split).toHaveBeenCalledTimes(2);

    // Pausing timeout by hovering HUD then hiding HUD via setting must resume timeout instead of wedging armed state.
    act(() => {
      useAppStore.getState().setShortcutHoldHints(true);
    });
    act(() => {
      handleTerminalLeaderKeydown(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(TERMINAL_LEADER_HINT_DELAY_MS);
    });
    const hoveredHud = document.querySelector('[data-slot="terminal-leader-hud"]');
    expect(hoveredHud).not.toBeNull();
    act(() => {
      hoveredHud?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      hoveredHud?.dispatchEvent(new Event('pointerenter', { bubbles: false }));
    });
    act(() => {
      useAppStore.getState().setShortcutHoldHints(false);
    });
    act(() => {
      vi.advanceTimersByTime(TERMINAL_LEADER_TIMEOUT_MS);
    });
    act(() => {
      handleTerminalLeaderKeydown(new KeyboardEvent('keydown', { key: 'v', bubbles: true }));
    });
    expect(split).toHaveBeenCalledTimes(2);

    document.removeEventListener('shellspan:split-terminal-pane', split);
  });

  it('flips bottom-placed badges above anchors near the bottom edge and clamps wide badges horizontally', () => {
    const originalWidth = window.innerWidth;
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { value: 400, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 300, configurable: true });

    try {
      useAppStore.getState().setShortcut('toggleAiPanel', 'mod+alt+shift+a');

      const { container } = render(
        <>
          <button type="button" data-shortcut-action="openTerminal">Bottom Edge</button>
          <button type="button" data-shortcut-action="toggleAiPanel">Right Edge</button>
          <ShortcutHintOverlay />
        </>,
      );

      const bottomBtn = container.querySelector<HTMLElement>('[data-shortcut-action="openTerminal"]')!;
      const rightBtn = container.querySelector<HTMLElement>('[data-shortcut-action="toggleAiPanel"]')!;

      mockRect(bottomBtn, { left: 100, top: 268, width: 80, height: 24 });
      mockRect(rightBtn, { left: 376, top: 6, width: 20, height: 28 });

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
        vi.advanceTimersByTime(DEFAULT_HOLD_DELAY_MACOS_MS);
      });

      const bottomBadge = document.querySelector<HTMLElement>(
        '[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="openTerminal"]',
      );
      expect(bottomBadge?.getAttribute('data-shortcut-hint-placement')).toBe('bottom');
      expect(bottomBadge?.style.left).toBe('140px');
      expect(bottomBadge?.style.top).toBe('268px');

      const rightBadge = document.querySelector<HTMLElement>(
        '[data-slot="shortcut-hint-badge"][data-shortcut-hint-action="toggleAiPanel"]',
      );
      expect(rightBadge?.getAttribute('data-shortcut-hint-placement')).toBe('bottom');
      expect(rightBadge?.style.top).toBe('34px');
      // Center of rightBtn is 386, but wide 3-key badge (⌥⇧A) must pull inward from the 400px right edge.
      expect(Number.parseFloat(rightBadge?.style.left ?? '0')).toBeLessThan(386);
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: originalHeight, configurable: true });
    }
  });

  it('gates Focus Mode terminal and AI/Agent actions by context and right-pane state', () => {
    expect(isActionAvailableInContext('closeTerminalTab', 'terminal', true, true, false, true)).toBe(true);
    expect(isActionAvailableInContext('closeTerminalTab', 'terminal', true, true, false, false)).toBe(false);
    expect(isActionAvailableInContext('findTerminal', 'terminal', true, true, true, true)).toBe(true);
    expect(isActionAvailableInContext('findTerminal', 'terminal', true, true, false, true)).toBe(false);
    expect(isActionAvailableInContext('terminalClearScreen', 'terminal', true, true, true, true)).toBe(true);
    expect(isActionAvailableInContext('terminalClearScreen', 'terminal', true, true, false, true)).toBe(false);
    expect(isActionAvailableInContext('terminalSendToAi', 'terminal', true, true, true, true)).toBe(true);
    expect(isActionAvailableInContext('terminalSendToAi', 'terminal', true, true, false, true)).toBe(false);
    expect(isActionAvailableInContext('newAiSession', 'workbench', false, true)).toBe(true);
    expect(isActionAvailableInContext('newAiSession', 'sftp', false, true)).toBe(false);
    expect(isActionAvailableInContext('newAiSession', 'sftp', true, true)).toBe(true);
    expect(isActionAvailableInContext('openAgentWorkspaceLauncher', 'terminal', false, true)).toBe(false);
    expect(isActionAvailableInContext('openAgentWorkspaceLauncher', 'terminal', true, true, false, false)).toBe(true);
    expect(isActionAvailableInContext('toggleAgentWorkspaceRightPaneMaximized', 'terminal', false, true, true, true)).toBe(false);
    expect(isActionAvailableInContext('toggleAgentWorkspaceRightPaneMaximized', 'terminal', true, true, false, false)).toBe(false);
    expect(isActionAvailableInContext('toggleAgentWorkspaceRightPaneMaximized', 'terminal', true, true, false, true)).toBe(true);
  });
});
