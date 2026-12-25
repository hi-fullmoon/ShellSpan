import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { initI18n, t } from '@/locales';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { AgentWorkspaceNoTarget } from '../agent-workspace-no-target';

const reconnectSessionMock = vi.fn(async () => true);

vi.mock('@/hooks/useReconnectSession', () => ({
  useReconnectSession: () => reconnectSessionMock,
}));

beforeAll(async () => {
  await initI18n('zh-CN');
});

afterEach(() => {
  reconnectSessionMock.mockClear();
  useAgentWorkspaceStore.setState({
    enabled: false,
    hasOpened: false,
    terminalOpen: true,
    targetSessionId: null,
    conversationSessionId: null,
  });
  useTerminalStore.setState({
    sessions: [],
    activeSessionId: null,
  });
});

describe('AgentWorkspaceNoTarget', () => {
  it('shows connecting status without a connect-server button while the bound terminal is connecting', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'root',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    useAgentWorkspaceStore.setState({ enabled: true, targetSessionId: 's1' });

    render(<AgentWorkspaceNoTarget />);

    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(t('agentWorkspace.targetConnectingWait'));
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers reconnecting the disconnected bound terminal even when another terminal is connected', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'old-host',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'disconnected' });
    useTerminalStore.getState().addSession({
      sessionId: 's2',
      title: 'live-host',
      host: '10.0.0.2',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('s2', { sessionId: 's2', status: 'connected' });
    useAgentWorkspaceStore.setState({ enabled: true, targetSessionId: 's1' });

    render(<AgentWorkspaceNoTarget />);

    expect(screen.getByRole('status')).toHaveTextContent(t('agentWorkspace.targetDisconnectedReconnect'));
    const reconnect = screen.getByRole('button', { name: t('ai.workspace.status.reconnect') });
    fireEvent.click(reconnect);
    expect(reconnectSessionMock).toHaveBeenCalledWith('s1');
    expect(useAgentWorkspaceStore.getState().targetSessionId).toBe('s1');
  });

  it('offers connecting a server when the bound terminal has been closed', () => {
    useAgentWorkspaceStore.setState({ enabled: true, terminalOpen: false, targetSessionId: 'closed-s1' });
    const newTabListener = vi.fn();
    document.addEventListener('shellspan:new-terminal-tab', newTabListener);

    try {
      render(<AgentWorkspaceNoTarget />);

      expect(screen.getByRole('status')).toHaveTextContent(t('agentWorkspace.targetClosed'));
      expect(screen.getByRole('status')).toHaveTextContent(t('agentWorkspace.connectFirst'));
      fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.connect') }));
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(true);
      expect(newTabListener).toHaveBeenCalledTimes(1);
      expect((newTabListener.mock.calls[0]?.[0] as CustomEvent<{ mode?: string }>).detail).toEqual({ mode: 'open' });
    } finally {
      document.removeEventListener('shellspan:new-terminal-tab', newTabListener);
    }
  });

  it('guides the user to pick from the sidebar or connect a server when other connected terminals exist', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's2',
      title: 'live-host',
      host: '10.0.0.2',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('s2', { sessionId: 's2', status: 'connected' });
    useAgentWorkspaceStore.setState({ enabled: true, targetSessionId: 'closed-s1' });

    render(<AgentWorkspaceNoTarget />);

    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(t('agentWorkspace.targetClosed'));
    expect(notice).toHaveTextContent(t('agentWorkspace.selectOrConnectTerminal'));
    expect(notice).not.toHaveTextContent(t('agentWorkspace.connectFirst'));
  });

  it('auto-binds a newly connected terminal only on an empty terminal-lane draft', () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      targetSessionId: null,
      conversationSessionId: null,
    });

    // Managed sandbox terminals belonging to other agents must not be auto-bound.
    useTerminalStore.getState().addSession({
      sessionId: 's-sandbox',
      title: 'Sandbox',
      host: 'local',
      port: 0,
      username: '',
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-other',
          kind: 'macNono',
          workspaceRoot: '/tmp',
          policyDigest: 'digest-1',
          networkMode: 'blocked',
        },
      },
    });
    useTerminalStore.getState().setStatus('s-sandbox', { sessionId: 's-sandbox', status: 'connected' });
    expect(useAgentWorkspaceStore.getState().targetSessionId).toBeNull();

    useTerminalStore.getState().addSession({
      sessionId: 's-new',
      title: 'fresh-host',
      host: '10.0.0.9',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('s-new', { sessionId: 's-new', status: 'connected' });
    expect(useAgentWorkspaceStore.getState().targetSessionId).toBe('s-new');

    // When an existing session is open on a closed terminal, connecting another terminal must not rebind it.
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      targetSessionId: 'closed-s1',
      conversationSessionId: 'agent-workspace-agent-existing',
    });
    useTerminalStore.getState().addSession({
      sessionId: 's-other',
      title: 'other-host',
      host: '10.0.0.10',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('s-other', { sessionId: 's-other', status: 'connected' });
    expect(useAgentWorkspaceStore.getState().targetSessionId).toBe('closed-s1');
  });

  it('shows warning Stop & reconnect instead of direct reconnect when an Agent turn is active on a disconnected target', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'old-host',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'disconnected' });
    useAgentWorkspaceStore.setState({ enabled: true, targetSessionId: 's1' });

    const onStopAndReconnect = vi.fn();
    const { rerender } = render(
      <AgentWorkspaceNoTarget onStopAndReconnect={onStopAndReconnect} />,
    );

    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(t('agent.availability.terminalDisconnectedActive'));
    expect(notice).toHaveAttribute('data-variant', 'warning');
    expect(notice.className).toContain('*:[svg]:text-app-warning');
    expect(screen.queryByRole('button', { name: t('ai.workspace.status.reconnect') })).toBeNull();

    const stopButton = screen.getByRole('button', { name: t('ai.workspace.status.stopAndReconnect') });
    fireEvent.click(stopButton);
    expect(onStopAndReconnect).toHaveBeenCalledTimes(1);
    expect(reconnectSessionMock).not.toHaveBeenCalled();

    rerender(
      <AgentWorkspaceNoTarget
        onStopAndReconnect={onStopAndReconnect}
        stoppingForReconnect
        stopAndReconnectDisabled
      />,
    );
    const stoppingButton = screen.getByRole('button', { name: t('ai.workspace.terminalRecovery.stopping') });
    expect(stoppingButton).toBeDisabled();
    expect(stoppingButton).toHaveAttribute('aria-busy', 'true');
  });
});
