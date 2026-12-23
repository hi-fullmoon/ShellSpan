import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentTerminalLeaseState } from '@/components/terminal/agent-terminal-lease-state';
import { terminalInputReadiness } from '@/components/terminal/terminal-input-readiness';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { useAiDraftStore } from '@/stores/aiDraftStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import { insertCommandIntoTerminal, sendTerminalTextToAi, useTerminalInsertTarget } from '../ai-terminal-insert';

function makeSession(overrides: Partial<TerminalSession> = {}): TerminalSession {
  return {
    sessionId: 'term-1',
    title: 'prod-web-01',
    host: '10.0.0.10',
    port: 22,
    username: 'ops',
    status: 'connected',
    ...overrides,
  };
}

describe('ai-terminal-insert', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    agentTerminalLeaseState.clearAll();
    terminalInputReadiness.finish('term-1');
    useTerminalStore.setState({
      sessions: [makeSession()],
      activeSessionId: 'other-term',
    });
    useAppStore.setState({ activeSection: 'workbench' });
  });

  afterEach(() => {
    agentTerminalLeaseState.clearAll();
    terminalInputReadiness.finish('term-1');
    vi.restoreAllMocks();
  });

  it('hides the insert target while the terminal is leased by an agent and restores it on release', () => {
    const { result } = renderHook(() => useTerminalInsertTarget('term-1'));
    expect(result.current).toEqual({ sessionId: 'term-1', targetName: 'prod-web-01' });

    act(() => {
      agentTerminalLeaseState.set({
        sessionId: 'term-1',
        agentSessionId: 'agent-1',
        taskId: 'task-1',
        operationId: 'op-1',
        acquiredAtUnixMs: Date.now(),
        state: 'acquired',
        terminalOwned: true,
        inputBlocked: true,
        takeoverRequested: false,
        takeoverFailed: false,
        requestTakeover: () => {},
      });
    });
    expect(result.current).toBeNull();

    act(() => {
      agentTerminalLeaseState.clear('term-1', 'op-1');
    });
    expect(result.current).toEqual({ sessionId: 'term-1', targetName: 'prod-web-01' });
  });

  it('pastes a sanitized single-line command without newline, focuses the terminal, and switches section', () => {
    const focus = vi.fn();
    const paste = vi.fn();
    vi.spyOn(terminalRegistry, 'get').mockReturnValue({
      terminal: { focus, paste },
    } as unknown as ReturnType<typeof terminalRegistry.get>);

    expect(insertCommandIntoTerminal('term-1', 'systemctl status nginx\n')).toBe(true);
    expect(useTerminalStore.getState().activeSessionId).toBe('term-1');
    expect(useAppStore.getState().activeSection).toBe('terminal');
    expect(focus).toHaveBeenCalledOnce();
    expect(paste).toHaveBeenCalledExactlyOnceWith('systemctl status nginx');

    focus.mockClear();
    paste.mockClear();
    expect(insertCommandIntoTerminal('term-1', 'echo a\necho b')).toBe(false);
    expect(paste).not.toHaveBeenCalled();
  });

  it('reveals a collapsed Focus terminal on insert and blocks insertion when vim is attached', () => {
    const focus = vi.fn();
    const pasteUserText = vi.fn();
    vi.spyOn(terminalRegistry, 'get').mockReturnValue({
      terminal: { focus, paste: vi.fn() },
      focus,
      pasteUserText,
      hasKnownCredentialPrompt: () => false,
    } as unknown as ReturnType<typeof terminalRegistry.get>);

    useAgentWorkspaceStore.setState({ enabled: true, terminalOpen: false, targetSessionId: 'term-1' });
    expect(insertCommandIntoTerminal('term-1', 'ls -la')).toBe(true);
    expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(true);
    expect(pasteUserText).toHaveBeenCalledWith('ls -la', false);

    pasteUserText.mockClear();
    useTerminalStore.setState({ sessions: [makeSession({ vimAttached: true })] });
    expect(insertCommandIntoTerminal('term-1', 'ls -la')).toBe(false);
    expect(pasteUserText).not.toHaveBeenCalled();
    useAgentWorkspaceStore.setState({ enabled: false, terminalOpen: true, targetSessionId: null });
  });

  it('switches the Focus right pane back to terminal when inserting from a non-terminal companion tab', () => {
    const focus = vi.fn();
    const pasteUserText = vi.fn();
    vi.spyOn(terminalRegistry, 'get').mockReturnValue({
      terminal: { focus, paste: vi.fn() },
      focus,
      pasteUserText,
      hasKnownCredentialPrompt: () => false,
    } as unknown as ReturnType<typeof terminalRegistry.get>);

    useAgentWorkspaceStore.setState({
      enabled: true,
      terminalOpen: true,
      rightPaneTab: 'file',
      targetSessionId: 'term-1',
    });

    expect(insertCommandIntoTerminal('term-1', 'pwd')).toBe(true);
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');
    expect(pasteUserText).toHaveBeenCalledWith('pwd', false);
    useAgentWorkspaceStore.setState({ enabled: false, terminalOpen: true, rightPaneTab: 'terminal', targetSessionId: null });
  });

  it('routes Send-to-AI to focus-project in Project lane and restores maximized right pane', () => {
    useAiDraftStore.setState({ terminalInsertions: {} });
    useAgentWorkspaceStore.setState({
      enabled: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneMaximized: true,
      targetSessionId: 'term-1',
    });

    sendTerminalTextToAi('term-1', 'error output');

    expect(useAiDraftStore.getState().terminalInsertions['agent-workspace-project']).toBe('error output');
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(false);

    useAiDraftStore.setState({ terminalInsertions: {} });
    useAgentWorkspaceStore.setState({
      enabled: true,
      activeLane: 'terminal',
      terminalOpen: true,
      rightPaneMaximized: true,
      targetSessionId: 'term-1',
    });

    sendTerminalTextToAi('term-other', 'terminal snippet');

    expect(useAiDraftStore.getState().terminalInsertions['agentWorkspace:term-1']).toBe('terminal snippet');
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(false);
    useAgentWorkspaceStore.setState({ enabled: false, rightPaneMaximized: false, targetSessionId: null });
  });
});
