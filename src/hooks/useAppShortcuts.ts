import { useEffect } from 'react';
import {
  eventMatchesShortcut,
  isLeaderShortcutAction,
  SHORTCUT_SCOPES,
} from '@/lib/shortcuts';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import type { ShortcutAction } from '@/types';
import { useTerminalStore } from '@/stores/terminalStore';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import {
  AGENT_WORKSPACE_CHANGES_TAB_ID,
  AGENT_WORKSPACE_LAUNCHER_TAB_ID,
  agentWorkspaceTerminalTabKey,
  isAgentWorkspaceTerminalVisible,
  resolveOrderedRightPaneKeys,
  useAgentWorkspaceStore,
} from '@/stores/agentWorkspaceStore';
import {
  buildLocalDocumentKey,
  useCodeEditorDocumentStore,
} from '@/stores/codeEditorDocumentStore';
import { useSftpStore } from '@/stores/sftpStore';

const ESCAPE_BLOCKING_OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-terminal-search]',
  '[data-terminal-inline-ai]',
  '[data-slot="ai-approval-overlay"]',
  '[data-slot="popover-content"]',
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="context-menu-content"]',
  '[data-slot="select-content"]',
  '[data-slot="combobox-content"]',
].join(', ');

function isVisibleInDom(element: Element): boolean {
  let current: Element | null = element;
  while (current && current !== document.body && current !== document.documentElement) {
    if (
      current.hasAttribute('hidden')
      || current.hasAttribute('data-closed')
      || current.getAttribute('aria-hidden') === 'true'
      || current.classList.contains('hidden')
    ) {
      return false;
    }
    const style = window.getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    current = current.parentElement;
  }
  return true;
}

function hasVisibleEscapeBlockingOverlay(): boolean {
  const candidates = document.querySelectorAll(ESCAPE_BLOCKING_OVERLAY_SELECTOR);
  for (const element of candidates) {
    if (isVisibleInDom(element)) return true;
  }
  return false;
}

function isInsideXterm(node: EventTarget | null): boolean {
  return node instanceof Element && Boolean(node.closest('.xterm'));
}

function isInsideRunningAiWorkspace(node: EventTarget | null): boolean {
  if (!(node instanceof Element)) return false;
  const workspace = node.closest('[data-slot="ai-workspace-root"], [data-slot="ai-panel"]');
  if (!workspace) return false;
  return Boolean(workspace.querySelector('[data-slot="ai-composer-seat"][data-ai-running="true"]'));
}

function tryFocusTerminalOnEscape(event: KeyboardEvent): boolean {
  if (
    event.key !== 'Escape'
    || event.ctrlKey
    || event.metaKey
    || event.altKey
    || event.shiftKey
    || event.keyCode === 229
  ) {
    return false;
  }

  const activeSection = useAppStore.getState().activeSection;
  const agentWorkspace = useAgentWorkspaceStore.getState();
  const terminalVisible = agentWorkspace.enabled
    ? isAgentWorkspaceTerminalVisible(agentWorkspace)
    : activeSection === 'terminal';
  if (!terminalVisible) return false;

  if (isInsideXterm(event.target) || isInsideXterm(document.activeElement)) {
    return false;
  }
  if (hasVisibleEscapeBlockingOverlay()) {
    return false;
  }
  if (isInsideRunningAiWorkspace(event.target) || isInsideRunningAiWorkspace(document.activeElement)) {
    return false;
  }

  const activeSessionId = useTerminalStore.getState().activeSessionId;
  const controller = activeSessionId ? terminalRegistry.get(activeSessionId) : undefined;
  if (!controller?.terminal) return false;

  event.preventDefault();
  if (typeof controller.focus === 'function') controller.focus();
  else controller.terminal.focus();
  return true;
}

// The leader binding and its sub-keys live in the terminal input layer
// (terminal-leader.ts), not at the document level.
const isDocumentLevelAction = (action: ShortcutAction): boolean =>
  action !== 'terminalLeader' && !isLeaderShortcutAction(action);

export function useAppShortcuts(): void {
  const shortcuts = useAppStore((state) => state.shortcuts);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.repeat || event.isComposing) return;

      if (tryFocusTerminalOnEscape(event)) return;

      const effectiveShortcuts = { ...DEFAULT_SHORTCUTS, ...shortcuts };
      const activeSection = useAppStore.getState().activeSection;

      // Scope eligibility is part of matching, not a post-check: two scoped
      // actions may share one chord (e.g. mod+t in terminal and sftp), and
      // only the one whose scope is active may win.
      const action = (Object.keys(effectiveShortcuts) as ShortcutAction[]).find(
        (candidate) => {
          if (!isDocumentLevelAction(candidate)) return false;
          const scope = SHORTCUT_SCOPES[candidate];
          if (scope === 'terminal' && activeSection !== 'terminal') return false;
          if (scope === 'sftp' && activeSection !== 'sftp') return false;
          return eventMatchesShortcut(event, effectiveShortcuts[candidate]);
        },
      );
      if (!action) return;

      if (
        event.target instanceof Element
        && event.target.closest('[role="dialog"], [role="alertdialog"]')
      ) {
        event.preventDefault();
        return;
      }

      const agentWorkspace = useAgentWorkspaceStore.getState();
      if ((action === 'findTerminal' || action === 'terminalInlineAi') && !isAgentWorkspaceTerminalVisible(agentWorkspace)) {
        return;
      }
      if ((action === 'toggleAiPanel' || action === 'newAiSession') && activeSection === 'sftp' && !agentWorkspace.enabled) {
        return;
      }
      if (action === 'toggleAgentWorkspace' && !agentWorkspace.enabled && !useAppStore.getState().showAgentWorkspace) {
        return;
      }
      if ((action === 'toggleAgentWorkspaceSidebar' || action === 'openAgentWorkspaceLauncher') && !agentWorkspace.enabled) {
        return;
      }
      if (action === 'toggleAgentWorkspaceRightPaneMaximized' && (!agentWorkspace.enabled || !agentWorkspace.terminalOpen)) {
        return;
      }

      event.preventDefault();
      const { openSettings, setActiveSection } = useAppStore.getState();

      switch (action) {
        case 'openWorkbench':
          useAgentWorkspaceStore.getState().leave();
          setActiveSection('workbench');
          break;
        case 'openTerminal':
          useAgentWorkspaceStore.getState().leave();
          setActiveSection('terminal');
          break;
        case 'openSftp':
          useAgentWorkspaceStore.getState().leave();
          setActiveSection('sftp');
          break;
        case 'openSettings':
          openSettings();
          break;
        case 'openShortcuts':
          openSettings('shortcuts');
          break;
        case 'openCommandPalette':
          document.dispatchEvent(new Event('shellspan:open-command-palette'));
          break;
        case 'toggleAiPanel':
          if (agentWorkspace.enabled) {
            const nextOpen = !agentWorkspace.terminalOpen;
            agentWorkspace.setRightPaneOpen(nextOpen);
            if (nextOpen) {
              const updatedAgentWorkspace = useAgentWorkspaceStore.getState();
              if (updatedAgentWorkspace.rightPaneTab === 'terminal') {
                const targetId = useTerminalStore.getState().activeSessionId ?? updatedAgentWorkspace.targetSessionId;
                if (targetId) {
                  requestAnimationFrame(() => terminalRegistry.get(targetId)?.focus());
                }
              }
            } else {
              requestAnimationFrame(() => document.dispatchEvent(new Event('shellspan:focus-ai-composer')));
            }
            break;
          }
          if (activeSection === 'sftp') break;
          {
            const wasOpen = useAiPanelStore.getState().panelOpenBySection[activeSection];
            const focusInsideAiPanel = document.activeElement instanceof Element
              && Boolean(document.activeElement.closest('[data-slot="ai-panel"]'));
            useAiPanelStore.getState().toggleOpen(activeSection);
            if (!wasOpen) {
              requestAnimationFrame(() => document.dispatchEvent(new Event('shellspan:focus-ai-composer')));
            } else if (activeSection === 'terminal' && focusInsideAiPanel) {
              const activeId = useTerminalStore.getState().activeSessionId;
              if (activeId) {
                requestAnimationFrame(() => terminalRegistry.get(activeId)?.focus());
              }
            }
          }
          break;
        case 'newAiSession': {
          if (agentWorkspace.enabled) {
            useAiPanelStore.getState().requestNewSession('agentWorkspace');
            requestAnimationFrame(() => document.dispatchEvent(new Event('shellspan:focus-ai-composer')));
            break;
          }
          if (activeSection === 'sftp') break;
          useAiPanelStore.getState().setOpen(true, activeSection);
          useAiPanelStore.getState().requestNewSession(activeSection);
          requestAnimationFrame(() => document.dispatchEvent(new Event('shellspan:focus-ai-composer')));
          break;
        }
        case 'toggleAgentWorkspace': {
          const agentWorkspaceState = useAgentWorkspaceStore.getState();
          if (agentWorkspaceState.enabled) {
            agentWorkspaceState.leave();
          } else if (useAppStore.getState().showAgentWorkspace) {
            agentWorkspaceState.enter();
          }
          break;
        }
        case 'toggleAgentWorkspaceSidebar': {
          const agentWorkspaceState = useAgentWorkspaceStore.getState();
          if (agentWorkspaceState.enabled) {
            agentWorkspaceState.toggleSidebar();
          }
          break;
        }
        case 'openAgentWorkspaceLauncher': {
          const agentWorkspaceState = useAgentWorkspaceStore.getState();
          if (agentWorkspaceState.enabled) {
            agentWorkspaceState.openLauncherTab();
          }
          break;
        }
        case 'toggleAgentWorkspaceRightPaneMaximized': {
          const agentWorkspaceState = useAgentWorkspaceStore.getState();
          if (agentWorkspaceState.enabled && agentWorkspaceState.terminalOpen) {
            agentWorkspaceState.toggleRightPaneMaximized();
          }
          break;
        }
        case 'newTerminalTab':
          document.dispatchEvent(new Event('shellspan:new-terminal-tab'));
          break;
        case 'closeTerminalTab':
          if (agentWorkspace.enabled) {
            if (!agentWorkspace.terminalOpen) break;
            if (agentWorkspace.rightPaneTab === 'changes') {
              agentWorkspace.closeCompanionTab(AGENT_WORKSPACE_CHANGES_TAB_ID);
              break;
            }
            if (agentWorkspace.rightPaneTab === 'launcher') {
              agentWorkspace.closeCompanionTab(AGENT_WORKSPACE_LAUNCHER_TAB_ID);
              break;
            }
            if (agentWorkspace.rightPaneTab === 'file') {
              if (agentWorkspace.activeCompanionTabId) {
                const closeEvent = new CustomEvent('shellspan:close-agent-workspace-file-tab', {
                  cancelable: true,
                  detail: { tabId: agentWorkspace.activeCompanionTabId },
                });
                document.dispatchEvent(closeEvent);
                if (!closeEvent.defaultPrevented) {
                  const closingTab = agentWorkspace.companionTabs.find(
                    (tab) => tab.kind === 'file' && tab.id === agentWorkspace.activeCompanionTabId,
                  );
                  agentWorkspace.closeCompanionTab(agentWorkspace.activeCompanionTabId);
                  if (closingTab?.kind === 'file') {
                    useCodeEditorDocumentStore.getState().closeDocument(buildLocalDocumentKey(closingTab.path));
                  }
                }
              }
              break;
            }
          }
          document.dispatchEvent(new Event('shellspan:close-terminal-tab'));
          break;
        case 'switchTerminalTab':
          if (agentWorkspace.enabled && useTerminalStore.getState().sessions.length === 0) {
            break;
          }
          document.dispatchEvent(new Event('shellspan:switch-terminal-tab'));
          break;
        case 'findTerminal':
          document.dispatchEvent(new Event('shellspan:find-terminal'));
          break;
        case 'terminalInlineAi':
          document.dispatchEvent(new Event('shellspan:open-terminal-inline-ai'));
          break;
        case 'terminalClearScreen':
          if (agentWorkspace.enabled && !isAgentWorkspaceTerminalVisible(agentWorkspace)) break;
          document.dispatchEvent(new Event('shellspan:clear-terminal-screen'));
          break;
        case 'terminalSendToAi':
          if (agentWorkspace.enabled && !isAgentWorkspaceTerminalVisible(agentWorkspace)) break;
          document.dispatchEvent(new Event('shellspan:send-terminal-to-ai'));
          break;
        case 'newSftpConnection':
          document.dispatchEvent(new Event('shellspan:new-sftp-connection'));
          break;
        case 'findSftp':
          document.dispatchEvent(new Event('shellspan:find-sftp'));
          break;
        case 'closeSftpTab':
          document.dispatchEvent(new Event('shellspan:close-sftp-tab'));
          break;
        case 'switchSftpTab':
          document.dispatchEvent(new Event('shellspan:switch-sftp-tab'));
          break;
        case 'sftpRefresh':
          document.dispatchEvent(new Event('shellspan:sftp-refresh'));
          break;
        case 'sftpNewFolder':
          document.dispatchEvent(new Event('shellspan:sftp-new-folder'));
          break;
        case 'sftpToggleHiddenFiles':
          document.dispatchEvent(new Event('shellspan:sftp-toggle-hidden-files'));
          break;
        case 'sftpFocusPath':
          document.dispatchEvent(new Event('shellspan:sftp-focus-path'));
          break;
        case 'sftpParentDirectory':
          document.dispatchEvent(new Event('shellspan:sftp-parent-directory'));
          break;
        case 'sftpOpenTerminalHere':
          document.dispatchEvent(new Event('shellspan:sftp-open-terminal-here'));
          break;
        case 'nextSftpTab':
        case 'previousSftpTab': {
          const sftp = useSftpStore.getState();
          if (sftp.connections.length < 2) break;
          const currentIndex = sftp.connections.findIndex((connection) => connection.id === sftp.activeConnectionId);
          const direction = action === 'nextSftpTab' ? 1 : -1;
          const nextIndex = (currentIndex + direction + sftp.connections.length) % sftp.connections.length;
          sftp.setActiveConnection(sftp.connections[nextIndex].id);
          break;
        }
        case 'nextTerminalTab':
        case 'previousTerminalTab': {
          const terminal = useTerminalStore.getState();
          const direction = action === 'nextTerminalTab' ? 1 : -1;
          if (agentWorkspace.enabled && agentWorkspace.terminalOpen) {
            const orderedKeys = resolveOrderedRightPaneKeys(
              agentWorkspace.rightPaneTabOrder,
              agentWorkspace.companionTabs,
              terminal.sessions.map((session) => session.sessionId),
            );
            if (orderedKeys.length < 2) break;
            const currentKey = agentWorkspace.rightPaneTab === 'changes'
              ? AGENT_WORKSPACE_CHANGES_TAB_ID
              : agentWorkspace.rightPaneTab === 'launcher'
                ? AGENT_WORKSPACE_LAUNCHER_TAB_ID
                : agentWorkspace.rightPaneTab === 'file'
                  ? agentWorkspace.activeCompanionTabId
                  : terminal.activeSessionId
                    ? agentWorkspaceTerminalTabKey(terminal.activeSessionId)
                    : null;
            const currentIndex = currentKey ? orderedKeys.indexOf(currentKey) : -1;
            const nextIndex = currentIndex >= 0
              ? (currentIndex + direction + orderedKeys.length) % orderedKeys.length
              : (direction > 0 ? 0 : orderedKeys.length - 1);
            const nextKey = orderedKeys[nextIndex];
            if (nextKey.startsWith('terminal:')) {
              agentWorkspace.activateTerminalTab(nextKey.slice('terminal:'.length));
            } else {
              agentWorkspace.activateCompanionTab(nextKey);
            }
            break;
          }
          if (terminal.sessions.length < 2) break;
          if (agentWorkspace.enabled) {
            agentWorkspace.setTerminalOpen(true);
          }
          const currentIndex = terminal.sessions.findIndex(
            (session) => session.sessionId === terminal.activeSessionId,
          );
          const nextIndex = (currentIndex + direction + terminal.sessions.length) % terminal.sessions.length;
          terminal.setActiveSession(terminal.sessions[nextIndex]?.sessionId ?? null);
          break;
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [shortcuts]);
}
