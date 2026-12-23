import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '@/locales';
import { AppActionDedupeSet } from '../dedupe';
import {
  consumePendingAiCatalogOverride,
  consumePendingAiProviderDraft,
  consumePendingConnectionDraft,
  consumePendingLocalTerminalOpen,
  consumePendingPrefillPrompt,
  dispatchAppAction,
  OPEN_LOCAL_TERMINAL_EVENT,
  resetAppActionTerminalLinks,
  resolveConnectTerminalTarget,
} from '../registry';
import {
  OPEN_AGENT_SESSION_EVENT,
  OPEN_AI_CATALOG_OVERRIDE_EVENT,
  OPEN_AI_PROVIDER_DRAFT_EVENT,
  OPEN_CONNECTION_DRAFT_EVENT,
  OPEN_PORT_FORWARD_DRAFT_EVENT,
  PREFILL_AGENT_PROMPT_EVENT,
} from '../types';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useProfileStore } from '@/stores/profileStore';
import { useSftpStore } from '@/stores/sftpStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useToastStore } from '@/stores/toastStore';
import { useWorkbenchToolsStore } from '@/stores/workbenchToolsStore';
import type { ConnectionProfile } from '@/types';

const SAMPLE_PROFILE: ConnectionProfile = {
  id: 'profile-prod-1',
  name: 'Prod API',
  host: '10.0.0.10',
  port: 22,
  username: 'deploy',
  authMethod: 'key',
  createdAt: 1,
  updatedAt: 1,
};

describe('app-actions registry', () => {
  beforeAll(async () => {
    await initI18n('en-US');
  });

  beforeEach(() => {
    resetAppActionTerminalLinks();
    consumePendingLocalTerminalOpen();
    consumePendingConnectionDraft();
    consumePendingPrefillPrompt();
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
    useProfileStore.setState({
      profiles: [SAMPLE_PROFILE],
      initialized: true,
    });
    useTerminalStore.setState({
      sessions: [],
      activeSessionId: null,
    });
    useToastStore.setState({ toasts: [] });
  });

  it('deduplicates repeated agent actions by actionId', () => {
    const dedupe = new AppActionDedupeSet(8);
    const first = dispatchAppAction(
      { type: 'navigateSection', section: 'workbench', workbenchTab: 'logs' },
      { source: 'agent', actionId: 'act-1' },
      dedupe,
    );
    const second = dispatchAppAction(
      { type: 'navigateSection', section: 'workbench', workbenchTab: 'monitor' },
      { source: 'agent', actionId: 'act-1' },
      dedupe,
    );

    expect(first).toEqual({ status: 'applied', exitedAgentWorkspace: false });
    expect(second).toEqual({ status: 'deduplicated' });
    expect(useAppStore.getState().activeSection).toBe('workbench');
    expect(useAppStore.getState().activeWorkbenchTab).toBe('logs');
  });

  it('exits Focus Mode automatically and notifies when agent navigates outside Focus Mode', () => {
    useAgentWorkspaceStore.setState({ enabled: true, terminalOpen: true });
    const dedupe = new AppActionDedupeSet();

    const result = dispatchAppAction(
      { type: 'navigateSection', section: 'workbench', workbenchTab: 'logs' },
      { source: 'agent', actionId: 'act-focus-exit' },
      dedupe,
    );

    expect(result).toEqual({ status: 'applied', exitedAgentWorkspace: true });
    expect(useAgentWorkspaceStore.getState().enabled).toBe(false);
    expect(useAppStore.getState().activeSection).toBe('workbench');
    expect(useAppStore.getState().activeWorkbenchTab).toBe('logs');
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });

  it('dispatches connection profile and port-forward draft events without exposing credentials', async () => {
    const dedupe = new AppActionDedupeSet();
    const connectionListener = vi.fn();
    const forwardListener = vi.fn();
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    document.addEventListener(OPEN_CONNECTION_DRAFT_EVENT, connectionListener);
    document.addEventListener(OPEN_PORT_FORWARD_DRAFT_EVENT, forwardListener);
    try {
      const connResult = dispatchAppAction(
        {
          type: 'openProposalDraft',
          proposalId: 'prop-1',
          kind: 'connectionProfile',
          draft: { name: 'Staging', host: '10.0.1.20', port: 2222, username: 'ops' },
        },
        { source: 'agent', actionId: 'act-conn' },
        dedupe,
      );
      expect(connResult.status).toBe('applied');
      expect(connectionListener).toHaveBeenCalledTimes(1);

      const pfResult = dispatchAppAction(
        {
          type: 'openProposalDraft',
          proposalId: 'prop-2',
          kind: 'portForward',
          draft: {
            profileId: SAMPLE_PROFILE.id,
            name: 'Web UI',
            kind: 'local',
            localPort: 8080,
            remoteHost: '127.0.0.1',
            remotePort: 80,
          },
        },
        { source: 'agent', actionId: 'act-pf' },
        dedupe,
      );
      expect(pfResult.status).toBe('applied');
      expect(forwardListener).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().activeWorkbenchTab).toBe('portForwards');
      expect(useWorkbenchToolsStore.getState().portForwardProfileId).toBe(SAMPLE_PROFILE.id);
      expect(useWorkbenchToolsStore.getState().pendingPortForwardDraft).toMatchObject({
        profileId: SAMPLE_PROFILE.id,
        draft: expect.objectContaining({ name: 'Web UI', localPort: 8080 }),
      });

      const aiDraftListener = vi.fn();
      document.addEventListener(OPEN_AI_PROVIDER_DRAFT_EVENT, aiDraftListener);
      try {
        const aiResult = dispatchAppAction(
          {
            type: 'openProposalDraft',
            proposalId: 'prop-ai-1',
            kind: 'aiProviderRoute',
            draft: {
              preset: 'volcengine',
              name: '火山引擎 豆包',
              model: 'doubao-seed-2-2-turbo-261215',
            },
          },
          { source: 'agent', actionId: 'act-ai-1' },
          dedupe,
        );
        expect(aiResult.status).toBe('applied');
        expect(aiDraftListener).toHaveBeenCalledTimes(1);
        expect(useAppStore.getState().settingsDialogOpen).toBe(true);
        expect(useAppStore.getState().activeSettingsSection).toBe('ai');
        expect(consumePendingAiProviderDraft()).toMatchObject({
          proposalId: 'prop-ai-1',
          draft: expect.objectContaining({
            preset: 'volcengine',
            model: 'doubao-seed-2-2-turbo-261215',
          }),
        });
      } finally {
        document.removeEventListener(OPEN_AI_PROVIDER_DRAFT_EVENT, aiDraftListener);
      }

      const catalogOverrideListener = vi.fn();
      document.addEventListener(OPEN_AI_CATALOG_OVERRIDE_EVENT, catalogOverrideListener);
      try {
        const overrideResult = dispatchAppAction(
          {
            type: 'openProposalDraft',
            proposalId: 'prop-catalog-1',
            kind: 'aiCatalogOverride',
            draft: {
              profile: 'openai',
              defaultModel: 'gpt-6.4-sol',
              models: [{
                id: 'gpt-6.4-sol',
                contextWindow: 1050000,
                maxOutputTokens: 128000,
                imageInput: 'supported',
              }],
            },
          },
          { source: 'agent', actionId: 'act-catalog-1' },
          dedupe,
        );
        expect(overrideResult.status).toBe('applied');
        expect(catalogOverrideListener).toHaveBeenCalledTimes(1);
        expect(consumePendingAiCatalogOverride()).toMatchObject({
          proposalId: 'prop-catalog-1',
          draft: expect.objectContaining({
            profile: 'openai',
            defaultModel: 'gpt-6.4-sol',
          }),
        });
      } finally {
        document.removeEventListener(OPEN_AI_CATALOG_OVERRIDE_EVENT, catalogOverrideListener);
      }
    } finally {
      window.requestAnimationFrame = originalRaf;
      document.removeEventListener(OPEN_CONNECTION_DRAFT_EVENT, connectionListener);
      document.removeEventListener(OPEN_PORT_FORWARD_DRAFT_EVENT, forwardListener);
    }
  });

  it('returns targetNotFound for missing profiles and dispatches openAgentSession events', () => {
    const dedupe = new AppActionDedupeSet();
    const missing = dispatchAppAction(
      { type: 'openSftpPath', profileId: 'missing-id', path: '/var/log' },
      { source: 'user' },
      dedupe,
    );
    expect(missing.status).toBe('targetNotFound');

    useAiPanelStore.setState({ panelOpenBySection: { workbench: false, terminal: false } });
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    const sessionListener = vi.fn();
    window.addEventListener(OPEN_AGENT_SESSION_EVENT, sessionListener);
    try {
      const opened = dispatchAppAction(
        { type: 'openAgentSession', agentSessionId: 'session-99' },
        { source: 'user' },
        dedupe,
      );
      expect(opened.status).toBe('applied');
      expect(useAiPanelStore.getState().panelOpenBySection.terminal).toBe(true);
      expect(sessionListener).toHaveBeenCalledTimes(1);
    } finally {
      window.requestAnimationFrame = originalRaf;
      window.removeEventListener(OPEN_AGENT_SESSION_EVENT, sessionListener);
    }
  });

  it('dispatches connectTerminalProfile and openLocalTerminal actions through standard terminal hooks', () => {
    const dedupe = new AppActionDedupeSet();
    const connectListener = vi.fn();
    const newTabListener = vi.fn();
    const openLocalListener = vi.fn((event: Event) => {
      event.preventDefault();
    });
    document.addEventListener('shellspan:connect-profile', connectListener);
    document.addEventListener('shellspan:new-terminal-tab', newTabListener);
    document.addEventListener(OPEN_LOCAL_TERMINAL_EVENT, openLocalListener);
    try {
      const missingConnect = dispatchAppAction(
        { type: 'connectTerminalProfile', profileId: 'unknown-profile' },
        { source: 'agent', actionId: 'act-term-missing' },
        dedupe,
      );
      expect(missingConnect.status).toBe('targetNotFound');

      const connected = dispatchAppAction(
        { type: 'connectTerminalProfile', profileId: SAMPLE_PROFILE.id, initialDirectory: '/var/log' },
        { source: 'agent', actionId: 'act-term-1' },
        dedupe,
      );
      expect(connected.status).toBe('applied');
      expect(connectListener).toHaveBeenCalledTimes(1);

      const local = dispatchAppAction(
        { type: 'openLocalTerminal' },
        { source: 'user', actionId: 'act-term-local' },
        dedupe,
      );
      expect(local.status).toBe('applied');
      expect(useAppStore.getState().activeSection).toBe('terminal');
      expect(openLocalListener).toHaveBeenCalledTimes(1);
      expect(newTabListener).not.toHaveBeenCalled();
      expect(consumePendingLocalTerminalOpen()).toBe(false);
    } finally {
      document.removeEventListener('shellspan:connect-profile', connectListener);
      document.removeEventListener('shellspan:new-terminal-tab', newTabListener);
      document.removeEventListener(OPEN_LOCAL_TERMINAL_EVENT, openLocalListener);
    }
  });

  it('opens a local terminal directly inside Focus Mode without exiting Focus or opening the picker dialog', () => {
    const dedupe = new AppActionDedupeSet();
    useAgentWorkspaceStore.setState({ enabled: true, terminalOpen: false });
    const newTabListener = vi.fn();
    document.addEventListener('shellspan:new-terminal-tab', newTabListener);
    try {
      const result = dispatchAppAction(
        { type: 'openLocalTerminal' },
        { source: 'user' },
        dedupe,
      );
      expect(result).toEqual({ status: 'applied', exitedAgentWorkspace: false });
      expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(true);
      expect(useAppStore.getState().activeSection).toBe('terminal');
      expect(newTabListener).not.toHaveBeenCalled();
      expect(consumePendingLocalTerminalOpen()).toBe(true);
      expect(consumePendingLocalTerminalOpen()).toBe(false);
    } finally {
      document.removeEventListener('shellspan:new-terminal-tab', newTabListener);
    }
  });

  it('prefills deep-link agent prompts into draft without auto-submitting and shows notice', () => {
    const dedupe = new AppActionDedupeSet();
    useAiPanelStore.setState({ panelOpenBySection: { workbench: false, terminal: false } });
    const prefillListener = vi.fn();
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    window.addEventListener(PREFILL_AGENT_PROMPT_EVENT, prefillListener);
    try {
      const result = dispatchAppAction(
        { type: 'prefillAgentPrompt', prompt: 'Inspect nginx errors', profileId: SAMPLE_PROFILE.id },
        { source: 'deepLink', actionId: 'deeplink-1' },
        dedupe,
      );
      expect(result.status).toBe('applied');
      expect(useAiPanelStore.getState().panelOpenBySection.terminal).toBe(true);
      expect(prefillListener).toHaveBeenCalledTimes(1);
      expect(consumePendingPrefillPrompt()).toEqual({
        prompt: 'Inspect nginx errors',
        profileId: SAMPLE_PROFILE.id,
      });
      expect(consumePendingPrefillPrompt()).toBeNull();
      expect(useToastStore.getState().toasts).toHaveLength(1);
    } finally {
      window.requestAnimationFrame = originalRaf;
      window.removeEventListener(PREFILL_AGENT_PROMPT_EVENT, prefillListener);
    }
  });

  it('focuses an already-active terminal and resolves reconnected terminals via replacedSessionIds', () => {
    const dedupe = new AppActionDedupeSet();
    const focusSpy = vi.fn();
    const registrySpy = vi.spyOn(terminalRegistry, 'get').mockReturnValue({
      focus: focusSpy,
    } as never);
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    try {
      useTerminalStore.setState({
        sessions: [
          {
            sessionId: 'term-new',
            replacedSessionIds: ['term-old'],
            title: '175.178.66.45',
            host: '175.178.66.45',
            port: 22,
            username: 'admin',
            status: 'connected',
          },
        ],
        activeSessionId: 'term-new',
      });

      const alreadyActive = dispatchAppAction(
        { type: 'focusTerminal', terminalSessionId: 'term-new' },
        { source: 'user' },
        dedupe,
      );
      expect(alreadyActive).toEqual({
        status: 'applied',
        exitedAgentWorkspace: false,
        alreadyInView: true,
        targetLabel: '175.178.66.45',
      });
      expect(focusSpy).toHaveBeenCalledTimes(1);

      useAppStore.setState({ activeSection: 'workbench' });
      const reconnected = dispatchAppAction(
        { type: 'focusTerminal', terminalSessionId: 'term-old' },
        { source: 'user' },
        dedupe,
      );
      expect(reconnected).toEqual({
        status: 'applied',
        exitedAgentWorkspace: false,
      });
      expect(useAppStore.getState().activeSection).toBe('terminal');
      expect(useTerminalStore.getState().activeSessionId).toBe('term-new');
      expect(focusSpy).toHaveBeenCalledTimes(2);

      const agentFocus = dispatchAppAction(
        { type: 'focusTerminal', terminalSessionId: 'term-new' },
        { source: 'agent', actionId: 'act-agent-focus' },
        dedupe,
      );
      expect(agentFocus.status).toBe('applied');
      expect(focusSpy).toHaveBeenCalledTimes(2);

      const missing = dispatchAppAction(
        { type: 'focusTerminal', terminalSessionId: 'term-closed' },
        { source: 'user' },
        dedupe,
      );
      expect(missing.status).toBe('targetNotFound');
    } finally {
      window.requestAnimationFrame = originalRaf;
      registrySpy.mockRestore();
    }
  });

  it('dispatches openHostTool(agentSecurity) to workbench connections and queues security drawer', () => {
    const dedupe = new AppActionDedupeSet();
    useWorkbenchToolsStore.setState({ pendingAgentSecurityRequest: null });
    const secResult = dispatchAppAction(
      { type: 'openHostTool', profileId: SAMPLE_PROFILE.id, tool: 'agentSecurity' },
      { source: 'agent', actionId: 'act-agent-sec' },
      dedupe,
    );
    expect(secResult).toEqual({ status: 'applied', exitedAgentWorkspace: false });
    expect(useAppStore.getState().activeSection).toBe('workbench');
    expect(useAppStore.getState().activeWorkbenchTab).toBe('connections');
    expect(useWorkbenchToolsStore.getState().pendingAgentSecurityRequest).toMatchObject({
      profileId: SAMPLE_PROFILE.id,
    });
  });

  it('links connectTerminalProfile across attempt resolution and reconnect, focuses while open, and reconnects after close', () => {
    const dedupe = new AppActionDedupeSet();
    const focusSpy = vi.fn();
    const registrySpy = vi.spyOn(terminalRegistry, 'get').mockReturnValue({
      focus: focusSpy,
    } as never);
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };

    const connectDetails: Array<{
      profileId?: string;
      onAttemptStarted?: (attemptId: string) => void;
    }> = [];
    const connectListener = (event: Event) => {
      const detail = (event as CustomEvent<{
        profileId?: string;
        onAttemptStarted?: (attemptId: string) => void;
      }>).detail;
      connectDetails.push(detail);
      const attemptIndex = connectDetails.length;
      const attemptId = `attempt-${attemptIndex}`;
      useTerminalStore.getState().beginConnectionAttempt({
        title: SAMPLE_PROFILE.name,
        host: SAMPLE_PROFILE.host,
        port: SAMPLE_PROFILE.port,
        username: SAMPLE_PROFILE.username,
        profileId: SAMPLE_PROFILE.id,
      }, attemptId);
      detail.onAttemptStarted?.(attemptId);
    };
    document.addEventListener('shellspan:connect-profile', connectListener);

    try {
      // Another existing session for the same profile must not stop agent from opening a new tab.
      useTerminalStore.setState({
        sessions: [
          {
            sessionId: 'term-existing',
            title: SAMPLE_PROFILE.name,
            host: SAMPLE_PROFILE.host,
            port: SAMPLE_PROFILE.port,
            username: SAMPLE_PROFILE.username,
            profileId: SAMPLE_PROFILE.id,
            status: 'connected',
          },
        ],
        activeSessionId: 'term-existing',
      });

      const agentOpen = dispatchAppAction(
        { type: 'connectTerminalProfile', profileId: SAMPLE_PROFILE.id },
        { source: 'agent', actionId: 'act-connect-link' },
        dedupe,
      );
      expect(agentOpen.status).toBe('applied');
      expect(connectDetails).toHaveLength(1);

      // Resolve pending attempt -> real session -> auto-reconnected session.
      useTerminalStore.getState().resolveConnectionAttempt(
        'attempt-1',
        {
          sessionId: 'term-linked-1',
          title: SAMPLE_PROFILE.name,
          host: SAMPLE_PROFILE.host,
          port: SAMPLE_PROFILE.port,
          username: SAMPLE_PROFILE.username,
        },
        SAMPLE_PROFILE.id,
      );
      useTerminalStore.getState().reconnectSession(
        'term-linked-1',
        {
          sessionId: 'term-linked-2',
          title: SAMPLE_PROFILE.name,
          host: SAMPLE_PROFILE.host,
          port: SAMPLE_PROFILE.port,
          username: SAMPLE_PROFILE.username,
        },
        SAMPLE_PROFILE.id,
      );

      // Switch away and click as user -> focuses term-linked-2 without opening another connection.
      useTerminalStore.getState().setActiveSession('term-existing');
      useAppStore.setState({ activeSection: 'workbench' });
      const focused = dispatchAppAction(
        { type: 'connectTerminalProfile', profileId: SAMPLE_PROFILE.id },
        { source: 'user', linkActionId: 'act-connect-link' },
        dedupe,
      );
      expect(focused).toEqual({ status: 'applied', exitedAgentWorkspace: false });
      expect(connectDetails).toHaveLength(1);
      expect(useAppStore.getState().activeSection).toBe('terminal');
      expect(useTerminalStore.getState().activeSessionId).toBe('term-linked-2');

      // Clicking again while already active reports alreadyInView instead of connecting.
      const focusedAgain = dispatchAppAction(
        { type: 'connectTerminalProfile', profileId: SAMPLE_PROFILE.id },
        { source: 'user', linkActionId: 'act-connect-link' },
        dedupe,
      );
      expect(focusedAgain).toEqual({
        status: 'applied',
        exitedAgentWorkspace: false,
        alreadyInView: true,
        targetLabel: SAMPLE_PROFILE.name,
      });
      expect(connectDetails).toHaveLength(1);

      // Close the linked tab while term-existing remains open -> target is closed, so user click reconnects.
      useTerminalStore.getState().removeSession('term-linked-2');
      expect(resolveConnectTerminalTarget(SAMPLE_PROFILE.id, 'act-connect-link')).toEqual({
        session: null,
        hasRecordedLink: true,
      });

      const reconnected = dispatchAppAction(
        { type: 'connectTerminalProfile', profileId: SAMPLE_PROFILE.id },
        { source: 'user', linkActionId: 'act-connect-link' },
        dedupe,
      );
      expect(reconnected).toEqual({ status: 'applied', exitedAgentWorkspace: false });
      expect(connectDetails).toHaveLength(2);
      expect(resolveConnectTerminalTarget(SAMPLE_PROFILE.id, 'act-connect-link').session?.sessionId).toBe('attempt-2');

      // Clicking again focuses the newly started attempt instead of spawning a third connection.
      const focusedAttempt = dispatchAppAction(
        { type: 'connectTerminalProfile', profileId: SAMPLE_PROFILE.id },
        { source: 'user', linkActionId: 'act-connect-link' },
        dedupe,
      );
      expect(focusedAttempt.status).toBe('applied');
      expect(connectDetails).toHaveLength(2);
    } finally {
      window.requestAnimationFrame = originalRaf;
      document.removeEventListener('shellspan:connect-profile', connectListener);
      registrySpy.mockRestore();
    }
  });

  it('switches the Focus right pane back to terminal when focusing or navigating to terminal from a non-terminal tab', () => {
    const dedupe = new AppActionDedupeSet();
    useTerminalStore.getState().addSession({
      sessionId: 'term-focus-1',
      title: 'prod-focus',
      host: '10.0.0.10',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setActiveSession('term-focus-1');
    useAppStore.setState({ activeSection: 'terminal', settingsDialogOpen: false });
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'file',
    });

    const focusResult = dispatchAppAction(
      { type: 'focusTerminal', terminalSessionId: 'term-focus-1' },
      { source: 'user' },
      dedupe,
    );
    expect(focusResult).toEqual({ status: 'applied', exitedAgentWorkspace: false });
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');

    useAgentWorkspaceStore.setState({ rightPaneTab: 'changes' });
    const navResult = dispatchAppAction(
      { type: 'navigateSection', section: 'terminal' },
      { source: 'user' },
      dedupe,
    );
    expect(navResult).toEqual({ status: 'applied', exitedAgentWorkspace: false });
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');
  });

  it('reuses an open matching profile session when no prior in-memory action link exists', () => {
    const dedupe = new AppActionDedupeSet();
    const connectListener = vi.fn();
    document.addEventListener('shellspan:connect-profile', connectListener);
    try {
      useAppStore.setState({ activeSection: 'workbench' });
      useTerminalStore.setState({
        sessions: [
          {
            sessionId: 'term-restored',
            title: SAMPLE_PROFILE.name,
            host: SAMPLE_PROFILE.host,
            port: SAMPLE_PROFILE.port,
            username: SAMPLE_PROFILE.username,
            profileId: SAMPLE_PROFILE.id,
            status: 'connected',
          },
        ],
        activeSessionId: null,
      });

      const result = dispatchAppAction(
        { type: 'connectTerminalProfile', profileId: SAMPLE_PROFILE.id },
        { source: 'user', linkActionId: 'act-restored-history' },
        dedupe,
      );
      expect(result).toEqual({ status: 'applied', exitedAgentWorkspace: false });
      expect(connectListener).not.toHaveBeenCalled();
      expect(useAppStore.getState().activeSection).toBe('terminal');
      expect(useTerminalStore.getState().activeSessionId).toBe('term-restored');
      expect(resolveConnectTerminalTarget(SAMPLE_PROFILE.id, 'act-restored-history')).toEqual({
        session: expect.objectContaining({ sessionId: 'term-restored' }),
        hasRecordedLink: true,
      });
    } finally {
      document.removeEventListener('shellspan:connect-profile', connectListener);
    }
  });

  it('suppresses duplicate connectTerminalProfile dispatches while a connection is in flight and allows retry after it ends', () => {
    const dedupe = new AppActionDedupeSet();
    const endCallbacks: Array<() => void> = [];
    const connectListener = vi.fn((event: Event) => {
      const detail = (event as CustomEvent<{
        onConnectStart?: () => void;
        onConnectEnd?: () => void;
      }>).detail;
      detail.onConnectStart?.();
      if (detail.onConnectEnd) {
        endCallbacks.push(detail.onConnectEnd);
      }
    });
    document.addEventListener('shellspan:connect-profile', connectListener);
    try {
      // First click starts connecting (e.g. awaiting keychain/password before beginConnectionAttempt).
      const first = dispatchAppAction(
        { type: 'connectTerminalProfile', profileId: SAMPLE_PROFILE.id },
        { source: 'user', linkActionId: 'act-in-flight' },
        dedupe,
      );
      expect(first).toEqual({ status: 'applied', exitedAgentWorkspace: false });
      expect(connectListener).toHaveBeenCalledTimes(1);

      // Second click during the async window must not trigger a duplicate connection.
      const second = dispatchAppAction(
        { type: 'connectTerminalProfile', profileId: SAMPLE_PROFILE.id },
        { source: 'user', linkActionId: 'act-in-flight' },
        dedupe,
      );
      expect(second).toEqual({ status: 'applied', exitedAgentWorkspace: false });
      expect(connectListener).toHaveBeenCalledTimes(1);

      // Once the cancelled/failed connect settles without creating a session, retrying is allowed.
      endCallbacks[0]?.();
      const retry = dispatchAppAction(
        { type: 'connectTerminalProfile', profileId: SAMPLE_PROFILE.id },
        { source: 'user', linkActionId: 'act-in-flight' },
        dedupe,
      );
      expect(retry).toEqual({ status: 'applied', exitedAgentWorkspace: false });
      expect(connectListener).toHaveBeenCalledTimes(2);
    } finally {
      document.removeEventListener('shellspan:connect-profile', connectListener);
    }
  });

  it('reports alreadyInView when openSftpPath targets the active SFTP connection at the same path', () => {
    const dedupe = new AppActionDedupeSet();
    const openPathListener = vi.fn();
    document.addEventListener('shellspan:open-sftp-path', openPathListener);
    try {
      useAppStore.setState({ activeSection: 'sftp', settingsDialogOpen: false });
      useSftpStore.setState({
        connections: [
          {
            id: 'sftp-active',
            profileId: SAMPLE_PROFILE.id,
            title: SAMPLE_PROFILE.name,
            remotePath: '/var/log/nginx/',
            connection: {
              host: SAMPLE_PROFILE.host,
              port: SAMPLE_PROFILE.port,
              username: SAMPLE_PROFILE.username,
              authMethod: SAMPLE_PROFILE.authMethod,
            },
          } as never,
        ],
        activeConnectionId: 'sftp-active',
      });

      const result = dispatchAppAction(
        { type: 'openSftpPath', profileId: SAMPLE_PROFILE.id, path: '/var/log/nginx' },
        { source: 'user' },
        dedupe,
      );

      expect(result).toEqual({
        status: 'applied',
        exitedAgentWorkspace: false,
        alreadyInView: true,
      });
      expect(openPathListener).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('shellspan:open-sftp-path', openPathListener);
    }
  });
});
