import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { initI18n, t } from '@/locales';
import { useFocusStore } from '@/stores/focusStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { FocusNoTarget } from '../focus-no-target';

const reconnectSessionMock = vi.fn(async () => true);

vi.mock('@/hooks/useReconnectSession', () => ({
  useReconnectSession: () => reconnectSessionMock,
}));

beforeAll(async () => {
  await initI18n('zh-CN');
});

afterEach(() => {
  reconnectSessionMock.mockClear();
  useFocusStore.setState({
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

describe('FocusNoTarget', () => {
  it('shows connecting status without a connect-server button while the bound terminal is connecting', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'root',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    useFocusStore.setState({ enabled: true, targetSessionId: 's1' });

    render(<FocusNoTarget />);

    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(t('focus.targetConnectingWait'));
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
    useFocusStore.setState({ enabled: true, targetSessionId: 's1' });

    render(<FocusNoTarget />);

    expect(screen.getByRole('status')).toHaveTextContent(t('focus.targetDisconnectedReconnect'));
    const reconnect = screen.getByRole('button', { name: t('ai.workspace.status.reconnect') });
    fireEvent.click(reconnect);
    expect(reconnectSessionMock).toHaveBeenCalledWith('s1');
    expect(useFocusStore.getState().targetSessionId).toBe('s1');
  });

  it('offers connecting a server when the bound terminal has been closed', () => {
    useFocusStore.setState({ enabled: true, terminalOpen: false, targetSessionId: 'closed-s1' });
    const newTabListener = vi.fn();
    document.addEventListener('shellspan:new-terminal-tab', newTabListener);

    try {
      render(<FocusNoTarget />);

      expect(screen.getByRole('status')).toHaveTextContent(t('focus.targetClosed'));
      expect(screen.getByRole('status')).toHaveTextContent(t('focus.connectFirst'));
      fireEvent.click(screen.getByRole('button', { name: t('focus.connect') }));
      expect(useFocusStore.getState().terminalOpen).toBe(true);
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
    useFocusStore.setState({ enabled: true, targetSessionId: 'closed-s1' });

    render(<FocusNoTarget />);

    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(t('focus.targetClosed'));
    expect(notice).toHaveTextContent(t('focus.selectOrConnectTerminal'));
    expect(notice).not.toHaveTextContent(t('focus.connectFirst'));
  });

  it('auto-binds a newly connected terminal only on an empty terminal-lane draft', () => {
    useFocusStore.setState({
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
    expect(useFocusStore.getState().targetSessionId).toBeNull();

    useTerminalStore.getState().addSession({
      sessionId: 's-new',
      title: 'fresh-host',
      host: '10.0.0.9',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('s-new', { sessionId: 's-new', status: 'connected' });
    expect(useFocusStore.getState().targetSessionId).toBe('s-new');

    // When an existing session is open on a closed terminal, connecting another terminal must not rebind it.
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      targetSessionId: 'closed-s1',
      conversationSessionId: 'focus-agent-existing',
    });
    useTerminalStore.getState().addSession({
      sessionId: 's-other',
      title: 'other-host',
      host: '10.0.0.10',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('s-other', { sessionId: 's-other', status: 'connected' });
    expect(useFocusStore.getState().targetSessionId).toBe('closed-s1');
  });
});
