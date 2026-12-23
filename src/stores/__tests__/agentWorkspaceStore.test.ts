import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useAppStore } from '@/stores/appStore';
import {
  AGENT_WORKSPACE_CHANGES_TAB_ID,
  AGENT_WORKSPACE_LAUNCHER_TAB_ID,
  isAgentWorkspaceAgentVisible,
  isAgentWorkspaceTerminalVisible,
  useAgentWorkspaceStore,
} from '@/stores/agentWorkspaceStore';
import { useTerminalStore } from '@/stores/terminalStore';

describe('focusStore invariants and visibility helpers', () => {
  beforeEach(() => {
    useAppStore.setState({ activeSection: 'terminal', showAgentWorkspace: true });
    useTerminalStore.setState({
      workspace: 'agentWorkspace',
      sessions: [],
      activeSessionId: null,
    });
    useAgentWorkspaceStore.setState({
      enabled: false,
      hasOpened: false,
      activeLane: 'project',
      hasExplicitLane: true,
      terminalOpen: false,
      terminalOpenByLane: { project: false, terminal: true },
      rightPaneMaximized: false,
      rightPaneTab: 'changes',
      rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
      companionTabs: [{ id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' }],
      activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID],
      targetSessionId: null,
      conversationSessionId: null,
    });
  });

  afterEach(() => {
    useAgentWorkspaceStore.setState({ enabled: false, rightPaneMaximized: false });
    useAppStore.setState({ showAgentWorkspace: false });
  });

  it('computes terminal and agent visibility consistently across Focus right-pane states', () => {
    expect(isAgentWorkspaceTerminalVisible({ enabled: false, terminalOpen: false, rightPaneTab: 'changes' })).toBe(true);
    expect(isAgentWorkspaceTerminalVisible({ enabled: true, terminalOpen: false, rightPaneTab: 'terminal' })).toBe(false);
    expect(isAgentWorkspaceTerminalVisible({ enabled: true, terminalOpen: true, rightPaneTab: 'changes' })).toBe(false);
    expect(isAgentWorkspaceTerminalVisible({ enabled: true, terminalOpen: true, rightPaneTab: 'file' })).toBe(false);
    expect(isAgentWorkspaceTerminalVisible({ enabled: true, terminalOpen: true, rightPaneTab: 'launcher' })).toBe(false);
    expect(isAgentWorkspaceTerminalVisible({ enabled: true, terminalOpen: true, rightPaneTab: 'terminal' })).toBe(true);

    expect(isAgentWorkspaceAgentVisible({ enabled: false, rightPaneMaximized: false })).toBe(false);
    expect(isAgentWorkspaceAgentVisible({ enabled: true, rightPaneMaximized: false })).toBe(true);
    expect(isAgentWorkspaceAgentVisible({ enabled: true, rightPaneMaximized: true })).toBe(false);
  });

  it('restores rightPaneMaximized when switching lane, session, or aligning terminal target', () => {
    useTerminalStore.getState().addSession({
      sessionId: 'term-1',
      title: 'prod-1',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('term-1', { sessionId: 'term-1', status: 'connected' });

    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneMaximized: true,
    });

    useAgentWorkspaceStore.getState().setActiveLane('terminal');
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(false);

    useAgentWorkspaceStore.setState({ rightPaneMaximized: true });
    useAgentWorkspaceStore.getState().enterForProject(undefined, 'agent-workspace-project-1');
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(false);

    useAgentWorkspaceStore.setState({ rightPaneMaximized: true });
    useAgentWorkspaceStore.getState().enterForTerminal('term-1', 'agent-workspace-agent-1');
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(false);

    useAgentWorkspaceStore.setState({ rightPaneMaximized: true });
    expect(useAgentWorkspaceStore.getState().alignTargetForSession('term-1')).toBe(true);
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(false);

    useAgentWorkspaceStore.setState({ rightPaneMaximized: true, conversationSessionId: 'agent-workspace-agent-1' });
    useAgentWorkspaceStore.getState().setConversation('agent-workspace-agent-1');
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(true);
    useAgentWorkspaceStore.getState().setConversation('agent-workspace-agent-2');
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(false);
  });

  it('resolves dangling rightPaneTab when entering an offline terminal session', () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'changes',
      rightPaneTabByLane: { project: 'changes', terminal: 'file' },
      companionTabs: [{ id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' }],
      activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID],
    });

    useAgentWorkspaceStore.getState().enterForTerminal(null, 'agent-workspace-agent-offline');

    const next = useAgentWorkspaceStore.getState();
    expect(next.activeLane).toBe('terminal');
    expect(next.rightPaneTab).toBe('terminal');
    expect(next.rightPaneTabByLane.terminal).toBe('terminal');
  });

  it('automatically leaves Focus Mode when showAgentWorkspace preference is disabled', () => {
    useAgentWorkspaceStore.setState({ enabled: true, hasOpened: true, rightPaneMaximized: true });
    useAppStore.getState().setShowAgentWorkspace(false);

    expect(useAgentWorkspaceStore.getState().enabled).toBe(false);
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(false);
  });

  it('handles closing the launcher tab without leaving stale activeCompanionTabId', () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'launcher',
      companionTabs: [
        { id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' },
        { id: AGENT_WORKSPACE_LAUNCHER_TAB_ID, kind: 'launcher' },
      ],
      activeCompanionTabId: AGENT_WORKSPACE_LAUNCHER_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID, AGENT_WORKSPACE_LAUNCHER_TAB_ID],
    });

    useAgentWorkspaceStore.getState().closeCompanionTab(AGENT_WORKSPACE_LAUNCHER_TAB_ID);
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('changes');
    expect(useAgentWorkspaceStore.getState().activeCompanionTabId).toBe(AGENT_WORKSPACE_CHANGES_TAB_ID);
  });

  it('skips sandbox-bound agent PTYs when entering Focus Mode and preserves terminal lane pane state on offline entry', () => {
    useTerminalStore.getState().addSession({
      sessionId: 'sandbox-pty-1',
      title: 'Sandbox PTY',
      host: 'local',
      port: 0,
      username: 'dev',
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-workspace-project-1',
          kind: 'macNono',
          workspaceRoot: '/tmp/sandbox-workspace',
          policyDigest: 'sha256:test',
          networkMode: 'blocked',
        },
      },
    });
    useTerminalStore.getState().setStatus('sandbox-pty-1', { sessionId: 'sandbox-pty-1', status: 'connected' });
    useTerminalStore.setState({ activeSessionId: 'sandbox-pty-1' });

    useAgentWorkspaceStore.getState().enter();
    expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
    expect(useAgentWorkspaceStore.getState().targetSessionId).toBeNull();

    useAgentWorkspaceStore.setState({
      activeLane: 'project',
      terminalOpen: true,
      terminalOpenByLane: { project: true, terminal: true },
    });
    useAgentWorkspaceStore.getState().enterForTerminal(null, 'agent-workspace-agent-offline');
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('terminal');
    expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);
    expect(useAgentWorkspaceStore.getState().targetSessionId).toBeNull();
  });
});
