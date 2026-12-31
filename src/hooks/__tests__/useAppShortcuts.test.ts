import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppShortcuts } from '../useAppShortcuts';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';

describe('useAppShortcuts', () => {
  beforeEach(() => {
    useAppStore.setState({
      activeSection: 'workbench',
      activeWorkbenchTab: 'connections',
      shortcuts: { ...DEFAULT_SHORTCUTS },
    });
    useAiPanelStore.getState().setOpen(false);
  });

  it('navigates between app sections', () => {
    renderHook(() => useAppShortcuts());
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '2', ctrlKey: true, bubbles: true }));
    expect(useAppStore.getState().activeSection).toBe('terminal');
  });

  it('opens the settings dialog without leaving the active section', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    renderHook(() => useAppShortcuts());
    document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true }));
    expect(useAppStore.getState().activeSection).toBe('terminal');
    expect(useAppStore.getState().settingsDialogOpen).toBe(true);
  });

  it('opens the command palette through the configured global shortcut', () => {
    const listener = vi.fn();
    document.addEventListener('shellspan:open-command-palette', listener);
    renderHook(() => useAppShortcuts());

    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'k', ctrlKey: true, bubbles: true,
    }));

    expect(listener).toHaveBeenCalledOnce();
    document.removeEventListener('shellspan:open-command-palette', listener);
  });

  it('uses a customized binding immediately', () => {
    useAppStore.getState().setShortcut('openSftp', 'mod+shift+s');
    renderHook(() => useAppShortcuts());
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAppStore.getState().activeSection).toBe('sftp');
  });

  it('does not open an AI panel in SFTP', () => {
    useAppStore.setState({ activeSection: 'sftp' });
    renderHook(() => useAppShortcuts());

    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'a', ctrlKey: true, shiftKey: true, bubbles: true,
    }));

    expect(useAiPanelStore.getState().panelOpenBySection).toEqual({
      workbench: false,
      terminal: false,
    });
  });

  it('dispatches terminal actions while the terminal is active', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    const listener = vi.fn();
    document.addEventListener('shellspan:new-terminal-tab', listener);
    renderHook(() => useAppShortcuts());

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true }));

    expect(listener).toHaveBeenCalledOnce();
    document.removeEventListener('shellspan:new-terminal-tab', listener);
  });

  it('opens the terminal tab switcher with mod+shift+o only in the terminal section', () => {
    const listener = vi.fn();
    document.addEventListener('shellspan:switch-terminal-tab', listener);
    renderHook(() => useAppShortcuts());

    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'o', ctrlKey: true, shiftKey: true, bubbles: true,
    }));
    expect(listener).not.toHaveBeenCalled();

    useAppStore.setState({ activeSection: 'terminal' });
    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'o', ctrlKey: true, shiftKey: true, bubbles: true,
    }));
    expect(listener).toHaveBeenCalledOnce();

    document.removeEventListener('shellspan:switch-terminal-tab', listener);
  });

  it('scopes the same chord by section: mod+t toggles terminal vs sftp menus', () => {
    const terminalListener = vi.fn();
    const sftpListener = vi.fn();
    document.addEventListener('shellspan:new-terminal-tab', terminalListener);
    document.addEventListener('shellspan:new-sftp-connection', sftpListener);
    renderHook(() => useAppShortcuts());

    useAppStore.setState({ activeSection: 'sftp' });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true }));
    expect(sftpListener).toHaveBeenCalledOnce();
    expect(terminalListener).not.toHaveBeenCalled();

    useAppStore.setState({ activeSection: 'terminal' });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true }));
    expect(terminalListener).toHaveBeenCalledOnce();
    expect(sftpListener).toHaveBeenCalledOnce();

    document.removeEventListener('shellspan:new-terminal-tab', terminalListener);
    document.removeEventListener('shellspan:new-sftp-connection', sftpListener);
  });

  it('ignores leader bindings and leader sub-keys at the document level', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    renderHook(() => useAppShortcuts());

    const leaderEvent = new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(leaderEvent);
    expect(leaderEvent.defaultPrevented).toBe(false);

    const subKeyEvent = new KeyboardEvent('keydown', { key: 'h', bubbles: true, cancelable: true });
    document.dispatchEvent(subKeyEvent);
    expect(subKeyEvent.defaultPrevented).toBe(false);
  });

  it('cycles terminal tabs', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    useTerminalStore.setState({
      sessions: [
        { sessionId: 's1', title: 'One', host: 'h', port: 22, username: 'u', status: 'connected' },
        { sessionId: 's2', title: 'Two', host: 'h', port: 22, username: 'u', status: 'connected' },
      ],
      activeSessionId: 's1',
    });
    renderHook(() => useAppShortcuts());

    document.dispatchEvent(new KeyboardEvent('keydown', { key: ']', ctrlKey: true, shiftKey: true, bubbles: true }));

    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
  });

  it('opens keyboard shortcuts settings directly with mod+/', () => {
    useAppStore.setState({ activeSection: 'terminal', settingsDialogOpen: false, activeSettingsSection: 'general' });
    renderHook(() => useAppShortcuts());

    document.dispatchEvent(new KeyboardEvent('keydown', { key: '/', metaKey: true, bubbles: true }));

    expect(useAppStore.getState().settingsDialogOpen).toBe(true);
    expect(useAppStore.getState().activeSettingsSection).toBe('shortcuts');
  });

  it('toggles Focus Mode with mod+shift+f only when showAgentWorkspace is enabled', () => {
    useAgentWorkspaceStore.setState({ enabled: false });
    useAppStore.setState({ showAgentWorkspace: false, activeSection: 'terminal' });
    renderHook(() => useAppShortcuts());

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAgentWorkspaceStore.getState().enabled).toBe(false);

    useAppStore.setState({ showAgentWorkspace: true });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAgentWorkspaceStore.getState().enabled).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAgentWorkspaceStore.getState().enabled).toBe(false);
  });

  it('toggles Focus project sidebar with mod+shift+b only while Focus Mode is active', () => {
    useAgentWorkspaceStore.setState({ enabled: false, sidebarOpen: true });
    useAppStore.setState({ showAgentWorkspace: true, activeSection: 'terminal' });
    renderHook(() => useAppShortcuts());

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAgentWorkspaceStore.getState().sidebarOpen).toBe(true);

    useAgentWorkspaceStore.setState({ enabled: true, sidebarOpen: true });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAgentWorkspaceStore.getState().sidebarOpen).toBe(false);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAgentWorkspaceStore.getState().sidebarOpen).toBe(true);
  });

  it('dispatches new terminal actions while terminal is active', () => {
    useAppStore.setState({ activeSection: 'terminal' });
    const clearListener = vi.fn();
    const sendAiListener = vi.fn();
    document.addEventListener('shellspan:clear-terminal-screen', clearListener);
    document.addEventListener('shellspan:send-terminal-to-ai', sendAiListener);
    renderHook(() => useAppShortcuts());

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, shiftKey: true, bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(clearListener).toHaveBeenCalledOnce();
    expect(sendAiListener).toHaveBeenCalledOnce();

    document.removeEventListener('shellspan:clear-terminal-screen', clearListener);
    document.removeEventListener('shellspan:send-terminal-to-ai', sendAiListener);
  });

  it('dispatches new SFTP file shortcuts while SFTP is active', () => {
    useAppStore.setState({ activeSection: 'sftp', sftpShowHiddenFiles: false });
    const refreshListener = vi.fn();
    const newFolderListener = vi.fn();
    const toggleHiddenListener = vi.fn();
    const focusPathListener = vi.fn();
    const parentListener = vi.fn();
    const openTerminalListener = vi.fn();
    document.addEventListener('shellspan:sftp-refresh', refreshListener);
    document.addEventListener('shellspan:sftp-new-folder', newFolderListener);
    document.addEventListener('shellspan:sftp-toggle-hidden-files', toggleHiddenListener);
    document.addEventListener('shellspan:sftp-focus-path', focusPathListener);
    document.addEventListener('shellspan:sftp-parent-directory', parentListener);
    document.addEventListener('shellspan:sftp-open-terminal-here', openTerminalListener);
    renderHook(() => useAppShortcuts());

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, shiftKey: true, bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '>', ctrlKey: true, shiftKey: true, bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', ctrlKey: true, bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, shiftKey: true, bubbles: true }));

    expect(refreshListener).toHaveBeenCalledOnce();
    expect(newFolderListener).toHaveBeenCalledOnce();
    expect(toggleHiddenListener).toHaveBeenCalledOnce();
    expect(useAppStore.getState().sftpShowHiddenFiles).toBe(false);
    expect(focusPathListener).toHaveBeenCalledOnce();
    expect(parentListener).toHaveBeenCalledOnce();
    expect(openTerminalListener).toHaveBeenCalledOnce();

    document.removeEventListener('shellspan:sftp-refresh', refreshListener);
    document.removeEventListener('shellspan:sftp-new-folder', newFolderListener);
    document.removeEventListener('shellspan:sftp-toggle-hidden-files', toggleHiddenListener);
    document.removeEventListener('shellspan:sftp-focus-path', focusPathListener);
    document.removeEventListener('shellspan:sftp-parent-directory', parentListener);
    document.removeEventListener('shellspan:sftp-open-terminal-here', openTerminalListener);
  });

  it('aligns Focus Mode shortcuts with companion tabs (file find, close tab, switcher, cycle tabs, toggle pane)', () => {
    useAppStore.setState({ activeSection: 'terminal', showAgentWorkspace: true });
    useTerminalStore.setState({
      sessions: [
        { sessionId: 's1', title: 'One', host: '10.0.0.1', port: 22, username: 'root', status: 'connected' },
      ],
      activeSessionId: 's1',
    });
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      terminalOpenByLane: { project: true, terminal: true },
      rightPaneTab: 'file',
      rightPaneTabByLane: { project: 'file', terminal: 'terminal' },
      companionTabs: [
        { id: 'changes', kind: 'changes' },
        { id: 'file:/repo/a.ts', kind: 'file', path: '/repo/a.ts', title: 'a.ts', preview: false },
      ],
      activeCompanionTabId: 'file:/repo/a.ts',
      rightPaneTabOrder: ['changes', 'file:/repo/a.ts', 'terminal:s1'],
    });

    const findTerminal = vi.fn();
    const closeTerminal = vi.fn();
    const clearScreen = vi.fn();
    const sendToAi = vi.fn();
    const switchTerminal = vi.fn();
    document.addEventListener('shellspan:find-terminal', findTerminal);
    document.addEventListener('shellspan:close-terminal-tab', closeTerminal);
    document.addEventListener('shellspan:clear-terminal-screen', clearScreen);
    document.addEventListener('shellspan:send-terminal-to-ai', sendToAi);
    document.addEventListener('shellspan:switch-terminal-tab', switchTerminal);
    renderHook(() => useAppShortcuts());

    try {
      // Mod+F yields on non-terminal companion tabs and when the right pane is hidden.
      const findEvent = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(findEvent);
      expect(findEvent.defaultPrevented).toBe(false);
      expect(findTerminal).not.toHaveBeenCalled();
      expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('file');

      useAgentWorkspaceStore.getState().activateCompanionTab('changes');
      const findOnChanges = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(findOnChanges);
      expect(findOnChanges.defaultPrevented).toBe(false);
      expect(findTerminal).not.toHaveBeenCalled();
      expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('changes');

      useAgentWorkspaceStore.getState().setRightPaneOpen(false);
      const findWhenHidden = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(findWhenHidden);
      expect(findWhenHidden.defaultPrevented).toBe(false);
      expect(findTerminal).not.toHaveBeenCalled();
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);

      useAgentWorkspaceStore.getState().setRightPaneOpen(true);
      useAgentWorkspaceStore.getState().activateCompanionTab('file:/repo/a.ts');

      // Terminal-only shortcuts are suppressed while a non-terminal companion tab is active.
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, shiftKey: true, bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, shiftKey: true, bubbles: true }));
      expect(clearScreen).not.toHaveBeenCalled();
      expect(sendToAi).not.toHaveBeenCalled();

      // Mod+Shift+] cycles through companion + terminal tabs in header order.
      document.dispatchEvent(new KeyboardEvent('keydown', { key: ']', ctrlKey: true, shiftKey: true, bubbles: true }));
      expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');
      expect(useTerminalStore.getState().activeSessionId).toBe('s1');

      document.dispatchEvent(new KeyboardEvent('keydown', { key: '[', ctrlKey: true, shiftKey: true, bubbles: true }));
      expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('file');
      expect(useAgentWorkspaceStore.getState().activeCompanionTabId).toBe('file:/repo/a.ts');

      // Mod+W closes the active file companion tab rather than the hidden terminal.
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true }));
      expect(closeTerminal).not.toHaveBeenCalled();
      expect(useAgentWorkspaceStore.getState().companionTabs.map((tab) => tab.id)).toEqual(['changes']);

      // Mod+Shift+A collapses and restores the right pane while preserving the Changes tab.
      useAgentWorkspaceStore.getState().activateCompanionTab('changes');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, shiftKey: true, bubbles: true }));
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, shiftKey: true, bubbles: true }));
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(true);
      expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('changes');

      // Mod+Shift+O does not clobber Changes tab or expand a collapsed right pane before selection.
      useAgentWorkspaceStore.getState().activateCompanionTab('changes');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, shiftKey: true, bubbles: true }));
      expect(switchTerminal).toHaveBeenCalledOnce();
      expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('changes');

      useAgentWorkspaceStore.getState().setRightPaneOpen(false);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, shiftKey: true, bubbles: true }));
      expect(switchTerminal).toHaveBeenCalledTimes(2);
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);

      const newTab = vi.fn();
      document.addEventListener('shellspan:new-terminal-tab', newTab);
      try {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true }));
        expect(newTab).toHaveBeenCalledOnce();
        expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);
      } finally {
        document.removeEventListener('shellspan:new-terminal-tab', newTab);
      }

      useAgentWorkspaceStore.getState().setRightPaneOpen(true);
      useAgentWorkspaceStore.getState().activateCompanionTab('changes');

      // Mod+Shift+O does not dispatch when no terminal sessions exist.
      useTerminalStore.setState({ sessions: [], activeSessionId: null });
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, shiftKey: true, bubbles: true }));
      expect(switchTerminal).toHaveBeenCalledTimes(2);
      expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('changes');
    } finally {
      document.removeEventListener('shellspan:find-terminal', findTerminal);
      document.removeEventListener('shellspan:close-terminal-tab', closeTerminal);
      document.removeEventListener('shellspan:clear-terminal-screen', clearScreen);
      document.removeEventListener('shellspan:send-terminal-to-ai', sendToAi);
      document.removeEventListener('shellspan:switch-terminal-tab', switchTerminal);
    }
  });

  it('opens the command palette on Cmd+K in Agent Workspace without hijacking macOS Ctrl chords', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
    useAppStore.setState({ activeSection: 'terminal', showAgentWorkspace: true });
    useAgentWorkspaceStore.setState({ enabled: true, hasOpened: true, terminalOpen: true, rightPaneTab: 'terminal' });

    const paletteListener = vi.fn();
    const newTabListener = vi.fn();
    const closeTabListener = vi.fn();
    const findListener = vi.fn();
    document.addEventListener('shellspan:open-command-palette', paletteListener);
    document.addEventListener('shellspan:new-terminal-tab', newTabListener);
    document.addEventListener('shellspan:close-terminal-tab', closeTabListener);
    document.addEventListener('shellspan:find-terminal', findListener);
    renderHook(() => useAppShortcuts());

    try {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }));
      expect(paletteListener).toHaveBeenCalledOnce();
      expect(newTabListener).not.toHaveBeenCalled();

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 't', metaKey: true, bubbles: true, cancelable: true }));
      expect(newTabListener).toHaveBeenCalledOnce();

      // Literal Control chords must pass through on macOS (e.g. shell Ctrl+K / Ctrl+W / Ctrl+F).
      const ctrlK = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
      const ctrlW = new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true, cancelable: true });
      const ctrlF = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(ctrlK);
      document.dispatchEvent(ctrlW);
      document.dispatchEvent(ctrlF);
      expect(ctrlK.defaultPrevented).toBe(false);
      expect(ctrlW.defaultPrevented).toBe(false);
      expect(ctrlF.defaultPrevented).toBe(false);
      expect(paletteListener).toHaveBeenCalledOnce();
      expect(closeTabListener).not.toHaveBeenCalled();
      expect(findListener).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('shellspan:open-command-palette', paletteListener);
      document.removeEventListener('shellspan:new-terminal-tab', newTabListener);
      document.removeEventListener('shellspan:close-terminal-tab', closeTabListener);
      document.removeEventListener('shellspan:find-terminal', findListener);
      if (originalPlatform) {
        Object.defineProperty(navigator, 'platform', originalPlatform);
      } else {
        delete (navigator as { platform?: string }).platform;
      }
    }
  });

  it('handles newAiSession, openAgentWorkspaceLauncher, and toggleAgentWorkspaceRightPaneMaximized shortcuts', () => {
    useAppStore.setState({ activeSection: 'workbench', showAgentWorkspace: true });
    useAiPanelStore.setState({
      panelOpenBySection: { workbench: false, terminal: false },
      pendingNewSessionScope: null,
    });
    useAgentWorkspaceStore.setState({
      enabled: false,
      terminalOpen: false,
      rightPaneMaximized: false,
    });

    renderHook(() => useAppShortcuts());

    // Mod+Shift+D opens the AI panel and requests a new session in Workbench.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAiPanelStore.getState().panelOpenBySection.workbench).toBe(true);
    expect(useAiPanelStore.getState().pendingNewSessionScope).toBe('workbench');

    // Mod+Shift+D is a no-op in SFTP when Agent Workspace is disabled and does not swallow the key event.
    useAppStore.setState({ activeSection: 'sftp' });
    useAiPanelStore.setState({ pendingNewSessionScope: null });
    const sftpNewAiEvent = new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(sftpNewAiEvent);
    expect(sftpNewAiEvent.defaultPrevented).toBe(false);
    expect(useAiPanelStore.getState().pendingNewSessionScope).toBeNull();

    // Agent-only shortcuts do not swallow keypresses while Agent Workspace is disabled.
    const disabledLauncherEvent = new KeyboardEvent('keydown', { key: 'u', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(disabledLauncherEvent);
    expect(disabledLauncherEvent.defaultPrevented).toBe(false);

    // Agent Workspace shortcuts operate only while Agent Workspace is enabled.
    useAppStore.setState({ activeSection: 'terminal' });
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: false,
      rightPaneMaximized: false,
      rightPaneTab: 'terminal',
      companionTabs: [],
    });

    // Mod+Shift+M does not maximize or swallow the key while the right pane is collapsed.
    const collapsedMaxEvent = new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(collapsedMaxEvent);
    expect(collapsedMaxEvent.defaultPrevented).toBe(false);
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(false);

    // Mod+Shift+U opens the right-pane launcher (expanding the right pane if needed).
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'u', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(true);
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('launcher');

    // Mod+Shift+M toggles right-pane maximize once the right pane is open.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(false);

    // Mod+Shift+D requests a new Agent Workspace conversation.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAiPanelStore.getState().pendingNewSessionScope).toBe('agentWorkspace');
  });

  it('focuses the active terminal on Escape when focus is outside xterm and no blocking overlay or running AI is active', () => {
    const focus = vi.fn();
    const getSpy = vi.spyOn(terminalRegistry, 'get').mockReturnValue({
      terminal: { focus },
      focus,
    } as unknown as ReturnType<typeof terminalRegistry.get>);

    useAppStore.setState({ activeSection: 'terminal' });
    useAgentWorkspaceStore.setState({ enabled: false, terminalOpen: false, rightPaneTab: 'terminal' });
    useTerminalStore.setState({ activeSessionId: 'term-esc-1' });
    renderHook(() => useAppShortcuts());

    // 1. Focus inside an idle AI panel textarea -> Escape returns focus to terminal without clearing draft.
    const aiRoot = document.createElement('div');
    aiRoot.setAttribute('data-slot', 'ai-workspace-root');
    const seat = document.createElement('div');
    seat.setAttribute('data-slot', 'ai-composer-seat');
    const textarea = document.createElement('textarea');
    textarea.value = 'unsent draft';
    seat.appendChild(textarea);
    aiRoot.appendChild(seat);
    document.body.appendChild(aiRoot);

    try {
      textarea.focus();
      const idleEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      textarea.dispatchEvent(idleEscape);
      expect(idleEscape.defaultPrevented).toBe(true);
      expect(focus).toHaveBeenCalledTimes(1);
      expect(textarea.value).toBe('unsent draft');

      // 2. While AI is running -> Escape must NOT steal focus (preserves double-Esc stop).
      seat.setAttribute('data-ai-running', 'true');
      textarea.focus();
      const runningEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      textarea.dispatchEvent(runningEscape);
      expect(runningEscape.defaultPrevented).toBe(false);
      expect(focus).toHaveBeenCalledTimes(1);

      // 3. When an open dialog or inline AI overlay exists -> Escape must NOT steal focus.
      seat.removeAttribute('data-ai-running');
      const overlay = document.createElement('div');
      overlay.setAttribute('data-terminal-inline-ai', '');
      document.body.appendChild(overlay);
      try {
        const overlayEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        document.body.dispatchEvent(overlayEscape);
        expect(overlayEscape.defaultPrevented).toBe(false);
        expect(focus).toHaveBeenCalledTimes(1);
      } finally {
        overlay.remove();
      }

      // 3b. Hidden kept-alive panes (like SFTP's role="listbox" inside a .hidden ancestor) must NOT block Escape.
      const hiddenSftpSection = document.createElement('section');
      hiddenSftpSection.className = 'hidden';
      const hiddenListbox = document.createElement('div');
      hiddenListbox.setAttribute('role', 'listbox');
      hiddenSftpSection.appendChild(hiddenListbox);
      document.body.appendChild(hiddenSftpSection);
      try {
        const escapeWithHiddenSftp = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        document.body.dispatchEvent(escapeWithHiddenSftp);
        expect(escapeWithHiddenSftp.defaultPrevented).toBe(true);
        expect(focus).toHaveBeenCalledTimes(2);
      } finally {
        hiddenSftpSection.remove();
      }

      // 4. Focus already inside .xterm -> Escape passes through untouched.
      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      const xtermTextarea = document.createElement('textarea');
      xterm.appendChild(xtermTextarea);
      document.body.appendChild(xterm);
      try {
        xtermTextarea.focus();
        const xtermEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        xtermTextarea.dispatchEvent(xtermEscape);
        expect(xtermEscape.defaultPrevented).toBe(false);
        expect(focus).toHaveBeenCalledTimes(2);
      } finally {
        xterm.remove();
      }

      // 5. In Agent Workspace with non-terminal right pane tab -> Escape does not focus hidden terminal.
      useAgentWorkspaceStore.setState({ enabled: true, terminalOpen: true, rightPaneTab: 'changes' });
      const hiddenTermEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      document.body.dispatchEvent(hiddenTermEscape);
      expect(hiddenTermEscape.defaultPrevented).toBe(false);
      expect(focus).toHaveBeenCalledTimes(2);
    } finally {
      getSpy.mockRestore();
      aiRoot.remove();
    }
  });
});
