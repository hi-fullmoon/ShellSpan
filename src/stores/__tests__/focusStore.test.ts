import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useAppStore } from '@/stores/appStore';
import {
  FOCUS_CHANGES_TAB_ID,
  FOCUS_LAUNCHER_TAB_ID,
  isFocusAgentVisible,
  isFocusTerminalVisible,
  useFocusStore,
} from '@/stores/focusStore';
import { useTerminalStore } from '@/stores/terminalStore';

describe('focusStore invariants and visibility helpers', () => {
  beforeEach(() => {
    useAppStore.setState({ activeSection: 'terminal', showFocusMode: true });
    useTerminalStore.setState({
      workspace: 'focus',
      sessions: [],
      activeSessionId: null,
    });
    useFocusStore.setState({
      enabled: false,
      hasOpened: false,
      activeLane: 'project',
      hasExplicitLane: true,
      terminalOpen: false,
      terminalOpenByLane: { project: false, terminal: true },
      rightPaneMaximized: false,
      rightPaneTab: 'changes',
      rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
      companionTabs: [{ id: FOCUS_CHANGES_TAB_ID, kind: 'changes' }],
      activeCompanionTabId: FOCUS_CHANGES_TAB_ID,
      rightPaneTabOrder: [FOCUS_CHANGES_TAB_ID],
      targetSessionId: null,
      conversationSessionId: null,
    });
  });

  afterEach(() => {
    useFocusStore.setState({ enabled: false, rightPaneMaximized: false });
    useAppStore.setState({ showFocusMode: false });
  });

  it('computes terminal and agent visibility consistently across Focus right-pane states', () => {
    expect(isFocusTerminalVisible({ enabled: false, terminalOpen: false, rightPaneTab: 'changes' })).toBe(true);
    expect(isFocusTerminalVisible({ enabled: true, terminalOpen: false, rightPaneTab: 'terminal' })).toBe(false);
    expect(isFocusTerminalVisible({ enabled: true, terminalOpen: true, rightPaneTab: 'changes' })).toBe(false);
    expect(isFocusTerminalVisible({ enabled: true, terminalOpen: true, rightPaneTab: 'file' })).toBe(false);
    expect(isFocusTerminalVisible({ enabled: true, terminalOpen: true, rightPaneTab: 'launcher' })).toBe(false);
    expect(isFocusTerminalVisible({ enabled: true, terminalOpen: true, rightPaneTab: 'terminal' })).toBe(true);

    expect(isFocusAgentVisible({ enabled: false, rightPaneMaximized: false })).toBe(false);
    expect(isFocusAgentVisible({ enabled: true, rightPaneMaximized: false })).toBe(true);
    expect(isFocusAgentVisible({ enabled: true, rightPaneMaximized: true })).toBe(false);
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

    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneMaximized: true,
    });

    useFocusStore.getState().setActiveLane('terminal');
    expect(useFocusStore.getState().rightPaneMaximized).toBe(false);

    useFocusStore.setState({ rightPaneMaximized: true });
    useFocusStore.getState().enterForProject(undefined, 'focus-project-1');
    expect(useFocusStore.getState().rightPaneMaximized).toBe(false);

    useFocusStore.setState({ rightPaneMaximized: true });
    useFocusStore.getState().enterForTerminal('term-1', 'focus-agent-1');
    expect(useFocusStore.getState().rightPaneMaximized).toBe(false);

    useFocusStore.setState({ rightPaneMaximized: true });
    expect(useFocusStore.getState().alignTargetForSession('term-1')).toBe(true);
    expect(useFocusStore.getState().rightPaneMaximized).toBe(false);

    useFocusStore.setState({ rightPaneMaximized: true, conversationSessionId: 'focus-agent-1' });
    useFocusStore.getState().setConversation('focus-agent-1');
    expect(useFocusStore.getState().rightPaneMaximized).toBe(true);
    useFocusStore.getState().setConversation('focus-agent-2');
    expect(useFocusStore.getState().rightPaneMaximized).toBe(false);
  });

  it('resolves dangling rightPaneTab when entering an offline terminal session', () => {
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'changes',
      rightPaneTabByLane: { project: 'changes', terminal: 'file' },
      companionTabs: [{ id: FOCUS_CHANGES_TAB_ID, kind: 'changes' }],
      activeCompanionTabId: FOCUS_CHANGES_TAB_ID,
      rightPaneTabOrder: [FOCUS_CHANGES_TAB_ID],
    });

    useFocusStore.getState().enterForTerminal(null, 'focus-agent-offline');

    const next = useFocusStore.getState();
    expect(next.activeLane).toBe('terminal');
    expect(next.rightPaneTab).toBe('terminal');
    expect(next.rightPaneTabByLane.terminal).toBe('terminal');
  });

  it('automatically leaves Focus Mode when showFocusMode preference is disabled', () => {
    useFocusStore.setState({ enabled: true, hasOpened: true, rightPaneMaximized: true });
    useAppStore.getState().setShowFocusMode(false);

    expect(useFocusStore.getState().enabled).toBe(false);
    expect(useFocusStore.getState().rightPaneMaximized).toBe(false);
  });

  it('handles closing the launcher tab without leaving stale activeCompanionTabId', () => {
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'launcher',
      companionTabs: [
        { id: FOCUS_CHANGES_TAB_ID, kind: 'changes' },
        { id: FOCUS_LAUNCHER_TAB_ID, kind: 'launcher' },
      ],
      activeCompanionTabId: FOCUS_LAUNCHER_TAB_ID,
      rightPaneTabOrder: [FOCUS_CHANGES_TAB_ID, FOCUS_LAUNCHER_TAB_ID],
    });

    useFocusStore.getState().closeCompanionTab(FOCUS_LAUNCHER_TAB_ID);
    expect(useFocusStore.getState().rightPaneTab).toBe('changes');
    expect(useFocusStore.getState().activeCompanionTabId).toBe(FOCUS_CHANGES_TAB_ID);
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
          agentSessionId: 'focus-project-1',
          kind: 'macNono',
          workspaceRoot: '/tmp/sandbox-workspace',
          policyDigest: 'sha256:test',
          networkMode: 'blocked',
        },
      },
    });
    useTerminalStore.getState().setStatus('sandbox-pty-1', { sessionId: 'sandbox-pty-1', status: 'connected' });
    useTerminalStore.setState({ activeSessionId: 'sandbox-pty-1' });

    useFocusStore.getState().enter();
    expect(useFocusStore.getState().enabled).toBe(true);
    expect(useFocusStore.getState().targetSessionId).toBeNull();

    useFocusStore.setState({
      activeLane: 'project',
      terminalOpen: true,
      terminalOpenByLane: { project: true, terminal: true },
    });
    useFocusStore.getState().enterForTerminal(null, 'focus-agent-offline');
    expect(useFocusStore.getState().activeLane).toBe('terminal');
    expect(useFocusStore.getState().terminalOpen).toBe(false);
    expect(useFocusStore.getState().targetSessionId).toBeNull();
  });
});
