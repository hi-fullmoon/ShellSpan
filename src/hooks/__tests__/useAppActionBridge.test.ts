import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  handleDeepLinkDispatch,
  handleLiveAgentAppActionEvent,
  useAppActionBridge,
} from '../useAppActionBridge';
import { liveAppActionDedupe } from '@/lib/app-actions/dedupe';
import {
  consumePendingLocalTerminalOpen,
  OPEN_LOCAL_TERMINAL_EVENT,
} from '@/lib/app-actions/registry';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useProfileStore } from '@/stores/profileStore';
import type { DeepLinkDispatch } from '@/types/agent-app-action';
import type { AgentSessionEvent } from '@/types/agent-session';

const mockConnect = vi.fn().mockResolvedValue(undefined);
vi.mock('@/hooks/useConnectSession', () => ({
  useConnectSession: () => ({
    connect: mockConnect,
    openLocal: vi.fn().mockResolvedValue(undefined),
  }),
}));

describe('useAppActionBridge live event handler', () => {
  beforeEach(() => {
    mockConnect.mockClear();
    liveAppActionDedupe.clear();
    consumePendingLocalTerminalOpen();
    useAppStore.setState({
      activeSection: 'terminal',
      activeWorkbenchTab: 'connections',
      settingsDialogOpen: false,
    });
    useAgentWorkspaceStore.setState({
      enabled: false,
      terminalOpen: true,
      targetSessionId: null,
      conversationSessionId: null,
    });
  });

  it('keeps live agent app_action/dispatched events card-only without auto-navigating or exiting Focus Mode', () => {
    useAgentWorkspaceStore.setState({ enabled: true, terminalOpen: false });
    const openLocalListener = vi.fn();
    const newTabListener = vi.fn();
    document.addEventListener(OPEN_LOCAL_TERMINAL_EVENT, openLocalListener);
    document.addEventListener('shellspan:new-terminal-tab', newTabListener);

    try {
      const navigateEvent: AgentSessionEvent = {
        version: 5,
        sessionId: 'session-1',
        seq: 12,
        timeUnixMs: 1_700_000_000_000,
        type: 'app_action/dispatched',
        data: {
          actionId: 'live-act-1',
          callId: 'call-1',
          requiresFocus: true,
          action: {
            type: 'navigateSection',
            section: 'workbench',
            workbenchTab: 'monitor',
          },
        },
      };

      const openLocalEvent: AgentSessionEvent = {
        version: 5,
        sessionId: 'session-1',
        seq: 13,
        timeUnixMs: 1_700_000_000_001,
        type: 'app_action/dispatched',
        data: {
          actionId: 'live-act-2',
          callId: 'call-2',
          requiresFocus: true,
          action: {
            type: 'openLocalTerminal',
          },
        },
      };

      handleLiveAgentAppActionEvent(navigateEvent);
      handleLiveAgentAppActionEvent(openLocalEvent);

      expect(useAppStore.getState().activeSection).toBe('terminal');
      expect(useAppStore.getState().activeWorkbenchTab).toBe('connections');
      expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);
      expect(openLocalListener).not.toHaveBeenCalled();
      expect(newTabListener).not.toHaveBeenCalled();
      expect(consumePendingLocalTerminalOpen()).toBe(false);
    } finally {
      document.removeEventListener(OPEN_LOCAL_TERMINAL_EVENT, openLocalListener);
      document.removeEventListener('shellspan:new-terminal-tab', newTabListener);
    }
  });

  it('ignores non-dispatched events such as durable app_action/card records', () => {
    const cardEvent: AgentSessionEvent = {
      version: 5,
      sessionId: 'session-1',
      seq: 13,
      timeUnixMs: 1_700_000_000_001,
      type: 'app_action/card',
      data: {
        cardId: 'card-1',
        callId: 'call-1',
        kind: 'navigation',
        title: 'Open logs',
        action: {
          type: 'navigateSection',
          section: 'workbench',
          workbenchTab: 'logs',
        },
      },
    };

    handleLiveAgentAppActionEvent(cardEvent);
    expect(useAppStore.getState().activeSection).toBe('terminal');
  });

  it('deduplicates deep-link dispatches received via both live event and startup drain', () => {
    const dispatch: DeepLinkDispatch = {
      actionId: 'deeplink-42',
      action: {
        type: 'navigateSection',
        section: 'workbench',
        workbenchTab: 'logs',
      },
    };
    handleDeepLinkDispatch(dispatch);
    expect(useAppStore.getState().activeSection).toBe('workbench');
    expect(useAppStore.getState().activeWorkbenchTab).toBe('logs');

    useAppStore.setState({ activeSection: 'terminal' });
    handleDeepLinkDispatch(dispatch);
    expect(useAppStore.getState().activeSection).toBe('terminal');
  });

  it('handles root-level terminal connect-profile requests even before Workbench mounts', () => {
    useProfileStore.setState({
      profiles: [{
        id: 'prof-root-1',
        name: 'Prod',
        host: '10.0.0.10',
        port: 22,
        username: 'ops',
        authMethod: 'key',
        createdAt: 1,
        updatedAt: 1,
      }],
      initialized: true,
    });
    const { unmount } = renderHook(() => useAppActionBridge());
    try {
      const event = new CustomEvent('shellspan:connect-profile', {
        cancelable: true,
        detail: {
          profileId: 'prof-root-1',
          target: 'terminal',
          initialDirectory: '/srv/app',
        },
      });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(mockConnect).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'prof-root-1' }),
        expect.objectContaining({ initialDirectory: '/srv/app' }),
      );

      // SFTP targets are left for SFTP/Workbench handlers.
      mockConnect.mockClear();
      const sftpEvent = new CustomEvent('shellspan:connect-profile', {
        cancelable: true,
        detail: { profileId: 'prof-root-1', target: 'sftp' },
      });
      document.dispatchEvent(sftpEvent);
      expect(sftpEvent.defaultPrevented).toBe(false);
      expect(mockConnect).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });
});
