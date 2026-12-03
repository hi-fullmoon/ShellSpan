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
    busy: false,
  });
  useTerminalStore.setState({
    sessions: [],
    activeSessionId: null,
  });
});

describe('FocusNoTarget', () => {
  it('shows connecting status without a connect-server button while the target is connecting', () => {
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
    expect(notice).not.toHaveTextContent(t('focus.targetDisconnected'));
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers reconnecting the disconnected target terminal when no other connected terminal exists', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'root',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'disconnected' });
    useFocusStore.setState({ enabled: true, targetSessionId: 's1' });

    render(<FocusNoTarget />);

    expect(screen.getByRole('status')).toHaveTextContent(t('focus.targetDisconnectedReconnect'));
    const reconnect = screen.getByRole('button', { name: t('ai.workspace.status.reconnect') });
    fireEvent.click(reconnect);
    expect(reconnectSessionMock).toHaveBeenCalledWith('s1');
  });

  it('offers switching to another connected terminal when the target is disconnected', () => {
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

    expect(screen.getByRole('status')).toHaveTextContent(t('focus.targetDisconnected'));
    expect(screen.getByRole('status')).toHaveTextContent(t('focus.useTerminalHint', { terminal: 'live-host' }));
    fireEvent.click(screen.getByRole('button', { name: t('focus.useTerminal') }));
    expect(useFocusStore.getState().targetSessionId).toBe('s2');
  });
});
