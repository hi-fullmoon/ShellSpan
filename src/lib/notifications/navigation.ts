import { dispatchAppAction } from '@/lib/app-actions/registry';
import { OPEN_AGENT_SESSION_EVENT } from '@/lib/app-actions/types';
import { resolveAgentWorkspaceSessionLane, resolveSessionOwner } from '@/lib/ai/session-ownership';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useTerminalStore } from '@/stores/terminalStore';
import type { DesktopNotificationTarget } from '@/types';

export function navigateToNotificationTarget(target: DesktopNotificationTarget): void {
  switch (target.type) {
    case 'none':
      return;

    case 'settings': {
      dispatchAppAction(
        { type: 'navigateSettings', settingsSection: target.settingsSection },
        { source: 'user', requiresFocus: true },
      );
      return;
    }

    case 'section': {
      const app = useAppStore.getState();
      if (app.settingsDialogOpen) {
        app.setSettingsDialogOpen(false);
      }
      dispatchAppAction(
        { type: 'navigateSection', section: target.section },
        { source: 'user', requiresFocus: true },
      );
      return;
    }

    case 'terminalSession': {
      const app = useAppStore.getState();
      if (app.settingsDialogOpen) {
        app.setSettingsDialogOpen(false);
      }
      dispatchAppAction(
        { type: 'focusTerminal', terminalSessionId: target.terminalSessionId },
        { source: 'user', requiresFocus: true },
      );
      return;
    }

    case 'agentSession': {
      const ownerSessionId = target.rootSessionId ?? target.agentSessionId;
      const workspace = resolveSessionOwner(ownerSessionId);
      const agentWorkspaceLane = resolveAgentWorkspaceSessionLane(ownerSessionId);
      const app = useAppStore.getState();
      const agentWorkspace = useAgentWorkspaceStore.getState();
      const aiPanel = useAiPanelStore.getState();

      if (app.settingsDialogOpen) {
        app.setSettingsDialogOpen(false);
      }

      if (workspace === 'agentWorkspace') {
        if (agentWorkspaceLane === 'project') {
          agentWorkspace.enterForProject(undefined, target.agentSessionId);
        } else {
          agentWorkspace.enterForTerminal(target.terminalSessionId, target.agentSessionId);
        }
      } else if (workspace === 'workbench') {
        if (agentWorkspace.enabled) {
          agentWorkspace.leave();
        }
        app.setActiveSection('workbench');
        aiPanel.setOpen(true, 'workbench');
      } else {
        if (agentWorkspace.enabled) {
          agentWorkspace.leave();
        }
        const terminal = useTerminalStore.getState();
        if (
          target.terminalSessionId
          && terminal.sessions.some((session) => session.sessionId === target.terminalSessionId)
        ) {
          terminal.setActiveSession(target.terminalSessionId);
        }
        app.setActiveSection('terminal');
        aiPanel.setOpen(true, 'terminal');
      }

      // Store pending request for lazily-mounted AI panels and also broadcast
      // immediately for already-mounted session controllers.
      aiPanel.requestOpenSession(target.agentSessionId);
      requestAnimationFrame(() => {
        window.dispatchEvent(new CustomEvent(OPEN_AGENT_SESSION_EVENT, {
          detail: { sessionId: target.agentSessionId },
        }));
      });
      return;
    }
  }
}
