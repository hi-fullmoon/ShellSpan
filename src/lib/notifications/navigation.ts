import { dispatchAppAction } from '@/lib/app-actions/registry';
import { OPEN_AGENT_SESSION_EVENT } from '@/lib/app-actions/types';
import { resolveFocusSessionLane, resolveSessionOwner } from '@/lib/ai/session-ownership';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAppStore } from '@/stores/appStore';
import { useFocusStore } from '@/stores/focusStore';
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
      const workspace = resolveSessionOwner(target.agentSessionId);
      const focusLane = resolveFocusSessionLane(target.agentSessionId);
      const app = useAppStore.getState();
      const focus = useFocusStore.getState();
      const aiPanel = useAiPanelStore.getState();
      const terminal = useTerminalStore.getState();

      if (app.settingsDialogOpen) {
        app.setSettingsDialogOpen(false);
      }

      if (workspace === 'focus') {
        if (focusLane === 'project') {
          focus.enterForProject(undefined, target.agentSessionId);
        } else {
          if (!focus.enabled) {
            focus.enterForTerminal(target.terminalSessionId, target.agentSessionId);
          } else {
            focus.setActiveLane('terminal');
            useFocusStore.getState().setConversation(target.agentSessionId);
            if (target.terminalSessionId) {
              const currentFocus = useFocusStore.getState();
              if (currentFocus.targetSessionId !== target.terminalSessionId) {
                currentFocus.setTarget(target.terminalSessionId);
              }
            }
          }
          app.setActiveSection('terminal');
        }
      } else if (workspace === 'workbench') {
        if (focus.enabled) {
          focus.leave();
        }
        app.setActiveSection('workbench');
        aiPanel.setOpen(true, 'workbench');
      } else {
        if (focus.enabled) {
          focus.leave();
        }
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
