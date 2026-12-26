import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '@/stores/appStore';
import {
  AGENT_WORKSPACE_CHANGES_TAB_ID,
  AGENT_WORKSPACE_LAUNCHER_TAB_ID,
  isAgentWorkspaceAgentVisible,
  isAgentWorkspaceTerminalVisible,
  useAgentWorkspaceStore,
} from '@/stores/agentWorkspaceStore';
import { useTerminalStore } from '@/stores/terminalStore';
import {
  buildLocalDocumentKey,
  useCodeEditorDocumentStore,
} from '@/stores/codeEditorDocumentStore';
import { hydrateLocalState, readLocalState, saveLocalState } from '@/lib/preferences/local-state';
import * as tauriIpc from '@/lib/ipc/tauri';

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
    vi.restoreAllMocks();
    saveLocalState('shellspan.agentWorkspace.conversationSessionId', '');
    useAgentWorkspaceStore.setState({ enabled: false, rightPaneMaximized: false, conversationSessionId: null });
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

  it('closes replaced clean preview documents in codeEditorDocumentStore when previewing another file', () => {
    useCodeEditorDocumentStore.getState().resetAll();
    const firstKey = buildLocalDocumentKey('/tmp/first.ts');
    useCodeEditorDocumentStore.getState().openOrSyncDocument(firstKey, {
      path: '/tmp/first.ts',
      name: 'first.ts',
      content: 'export const first = 1;\n',
      size: 24,
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
      sha256: 'sha-1',
      modifiedMs: 1,
      lineEnding: 'lf',
      hasBom: false,
      editable: true,
      largeFileMode: false,
      readOnlyReason: null,
    });
    useAgentWorkspaceStore.getState().openFileTab('/tmp/first.ts', 'first.ts', { preview: true });
    expect(useCodeEditorDocumentStore.getState().documents[firstKey]).toBeDefined();

    useAgentWorkspaceStore.getState().openFileTab('/tmp/second.ts', 'second.ts', { preview: true });
    expect(useCodeEditorDocumentStore.getState().documents[firstKey]).toBeUndefined();
  });

  it('persists and hydrates the selected Agent Workspace conversation with lane alignment', async () => {
    useAgentWorkspaceStore.getState().setConversation('agent-workspace-project-42');
    expect(readLocalState('shellspan.agentWorkspace.conversationSessionId')).toBe('agent-workspace-project-42');

    // Non-agent-workspace IDs are normalized out instead of persisted.
    useAgentWorkspaceStore.getState().setConversation('ask-workbench-ignore');
    expect(readLocalState('shellspan.agentWorkspace.conversationSessionId')).toBe('');

    // Explicit project/terminal entry persists the selected session; null clears it.
    useAgentWorkspaceStore.getState().enterForProject(undefined, 'agent-workspace-project-99');
    expect(readLocalState('shellspan.agentWorkspace.conversationSessionId')).toBe('agent-workspace-project-99');

    useAgentWorkspaceStore.getState().setConversation(null);
    expect(readLocalState('shellspan.agentWorkspace.conversationSessionId')).toBe('');

    // Hydrating matching lane and conversation restores both.
    const loadSpy = vi.spyOn(tauriIpc, 'invokeLoadUiPreferences');
    const tauriSpy = vi.spyOn(tauriIpc, 'isTauriRuntime');
    loadSpy.mockResolvedValueOnce([
      ['shellspan.agentWorkspace.activeLane', 'project'],
      ['shellspan.agentWorkspace.conversationSessionId', 'agent-workspace-project-hydrated'],
    ]);
    tauriSpy.mockReturnValueOnce(true);
    await hydrateLocalState();
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
    expect(useAgentWorkspaceStore.getState().conversationSessionId).toBe('agent-workspace-project-hydrated');

    // Hydrating mismatched lane + conversation keeps the lane and drops the stale conversation.
    loadSpy.mockResolvedValueOnce([
      ['shellspan.agentWorkspace.activeLane', 'terminal'],
      ['shellspan.agentWorkspace.conversationSessionId', 'agent-workspace-project-wrong-lane'],
    ]);
    tauriSpy.mockReturnValueOnce(true);
    await hydrateLocalState();
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('terminal');
    expect(useAgentWorkspaceStore.getState().conversationSessionId).toBeNull();

    // Hydrating only a conversation infers its lane.
    loadSpy.mockResolvedValueOnce([
      ['shellspan.agentWorkspace.conversationSessionId', 'agent-workspace-agent-offline-7'],
    ]);
    tauriSpy.mockReturnValueOnce(true);
    await hydrateLocalState();
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('terminal');
    expect(useAgentWorkspaceStore.getState().hasExplicitLane).toBe(true);
    expect(useAgentWorkspaceStore.getState().conversationSessionId).toBe('agent-workspace-agent-offline-7');
  });

  it('keeps the right terminal pane closed on cold start when restoring an offline terminal conversation', () => {
    useAgentWorkspaceStore.setState({
      enabled: false,
      hasOpened: false,
      activeLane: 'terminal',
      hasExplicitLane: true,
      terminalOpen: true,
      terminalOpenByLane: { project: false, terminal: true },
      targetSessionId: null,
      conversationSessionId: 'agent-workspace-agent-offline-9',
    });

    useAgentWorkspaceStore.getState().enter();

    const next = useAgentWorkspaceStore.getState();
    expect(next.enabled).toBe(true);
    expect(next.activeLane).toBe('terminal');
    expect(next.targetSessionId).toBeNull();
    expect(next.terminalOpen).toBe(false);
    expect(next.conversationSessionId).toBe('agent-workspace-agent-offline-9');

    useAgentWorkspaceStore.getState().leave();
    useAgentWorkspaceStore.getState().enter();
    expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);
  });
});
