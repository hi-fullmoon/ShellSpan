import { beforeEach, describe, expect, it } from 'vitest';
import { useAgentPermissionStore } from '../agentPermissionStore';
import { parseAiPreferences, useAiSettingsStore } from '../aiSettingsStore';
import { useTerminalStore } from '../terminalStore';

const initialTerminalState = useTerminalStore.getState();
const initialPermissionState = useAgentPermissionStore.getState();

function connectSession(
  sessionId: string,
  host = 'server.example.com',
  profileId = 'profile-1',
): void {
  useTerminalStore.getState().addSession({
    sessionId,
    title: sessionId,
    host,
    port: 22,
    username: 'operator',
  }, profileId);
  useTerminalStore.getState().setStatus(sessionId, {
    sessionId,
    status: 'connected',
  });
}

describe('connection-instance Agent permissions', () => {
  beforeEach(() => {
    useAiSettingsStore.setState({ agentPermissionMode: 'autoApproveReadOnly', agentExecutionSurface: 'direct' });
    useTerminalStore.setState(initialTerminalState, true);
    useAgentPermissionStore.setState(initialPermissionState, true);
  });

  it('restores persisted settings defaults while keeping composer permission overrides terminal-scoped', () => {
    useAiSettingsStore.getState().setAgentPermissionMode('requestApproval');
    connectSession('session-before');
    useAgentPermissionStore.getState().setMode('session-before', 'autoApproveReadOnly');
    useAgentPermissionStore.getState().setMode('session-before', 'fullAccess');
    useAiSettingsStore.getState().setAgentExecutionSurface('boundTerminal');
    const settings = useAiSettingsStore.getState();
    expect(settings.agentPermissionMode).toBe('requestApproval');
    const saved: [string, string][] = [
      ['ai.agentPermissionMode', JSON.stringify(settings.agentPermissionMode)],
      ['ai.agentPermissionFullAccessConfirmed', JSON.stringify(settings.agentPermissionFullAccessConfirmed)],
      ['ai.agentExecutionSurface', JSON.stringify(settings.agentExecutionSurface)],
    ];
    useTerminalStore.setState(initialTerminalState, true);
    useAgentPermissionStore.setState(initialPermissionState, true);
    useAiSettingsStore.setState(parseAiPreferences(saved));
    connectSession('session-after');
    expect(useAgentPermissionStore.getState().getMode('session-after')).toBe('requestApproval');
    expect(useAgentPermissionStore.getState().getBinding('session-after')).toBeUndefined();
    expect(useAiSettingsStore.getState().agentExecutionSurface).toBe('boundTerminal');
  });

  it('never leaks composer permission overrides from one terminal to newly connected terminals or other hosts', () => {
    connectSession('session-a');
    expect(useAgentPermissionStore.getState().setMode('session-a', 'requestApproval')).toBe(true);
    expect(useAiSettingsStore.getState().agentPermissionMode).toBe('autoApproveReadOnly');
    connectSession('session-b');
    expect(useAgentPermissionStore.getState().getMode('session-b')).toBe('autoApproveReadOnly');
    expect(useAgentPermissionStore.getState().setMode('session-a', 'fullAccess')).toBe(true);
    expect(useAgentPermissionStore.getState().getMode('session-a')).toBe('fullAccess');
    expect(useAiSettingsStore.getState().agentPermissionMode).toBe('autoApproveReadOnly');
    expect(useAgentPermissionStore.getState().getMode('session-b')).toBe('autoApproveReadOnly');
    connectSession('session-c', 'another.example.com');
    expect(useAgentPermissionStore.getState().getMode('session-c')).toBe('autoApproveReadOnly');
  });

  it('applies fullAccess when configured as the explicit settings default without letting per-terminal downgrades overwrite it', () => {
    connectSession('session-existing');
    connectSession('session-override');
    useAgentPermissionStore.getState().setMode('session-override', 'requestApproval');

    useAiSettingsStore.setState({ agentPermissionMode: 'fullAccess' });
    useAgentPermissionStore.getState().applyDefaultMode('fullAccess');

    expect(useAgentPermissionStore.getState().getMode('session-existing')).toBe('fullAccess');
    expect(useAgentPermissionStore.getState().getMode('session-override')).toBe('requestApproval');

    connectSession('session-fresh', 'prod.example.com');
    expect(useAgentPermissionStore.getState().getMode('session-fresh')).toBe('fullAccess');
    expect(useAgentPermissionStore.getState().getBinding('session-fresh')).toBeUndefined();

    // Downgrading one terminal in the composer preserves the settings default.
    expect(useAgentPermissionStore.getState().setMode('session-fresh', 'autoApproveReadOnly')).toBe(true);
    expect(useAgentPermissionStore.getState().getMode('session-fresh')).toBe('autoApproveReadOnly');
    expect(useAiSettingsStore.getState().agentPermissionMode).toBe('fullAccess');

    connectSession('session-another', 'staging.example.com');
    expect(useAgentPermissionStore.getState().getMode('session-another')).toBe('fullAccess');
  });

  it('syncs untouched terminals when AI settings hydrate after terminal creation', () => {
    useAiSettingsStore.setState({ initialized: false, agentPermissionMode: 'autoApproveReadOnly' });
    connectSession('session-boot');
    expect(useAgentPermissionStore.getState().getMode('session-boot')).toBe('autoApproveReadOnly');

    useAiSettingsStore.setState({ agentPermissionMode: 'fullAccess' });
    useAiSettingsStore.setState({ initialized: true });
    expect(useAgentPermissionStore.getState().getMode('session-boot')).toBe('fullAccess');
  });

  it('supports session-only execution surface switch without overwriting the global default', () => {
    connectSession('session-a');
    useAgentPermissionStore.getState().setExecutionSurface('session-a', 'boundTerminal');
    expect(useAiSettingsStore.getState().agentExecutionSurface).toBe('boundTerminal');
    useAgentPermissionStore.getState().setExecutionSurface('session-a', 'direct', { persistDefault: false });
    expect(useAgentPermissionStore.getState().getExecutionSurface('session-a')).toBe('direct');
    expect(useAiSettingsStore.getState().agentExecutionSurface).toBe('boundTerminal');
  });

  it('keeps existing terminal preferences when another terminal changes either setting', () => {
    connectSession('session-a');
    connectSession('session-b');
    useAgentPermissionStore.getState().setMode('session-a', 'requestApproval');
    useAgentPermissionStore.getState().setExecutionSurface('session-a', 'boundTerminal');
    expect(useAgentPermissionStore.getState().getMode('session-b')).toBe('autoApproveReadOnly');
    expect(useAgentPermissionStore.getState().getExecutionSurface('session-b')).toBe('direct');
    connectSession('session-c');
    expect(useAgentPermissionStore.getState().getMode('session-c')).toBe('autoApproveReadOnly');
    expect(useAgentPermissionStore.getState().getExecutionSurface('session-c')).toBe('boundTerminal');
    useAgentPermissionStore.getState().setMode('session-b', 'autoApproveReadOnly');
    useAgentPermissionStore.getState().setExecutionSurface('session-b', 'direct');
    useTerminalStore.getState().setActiveSession('session-a');
    expect(useAgentPermissionStore.getState().getMode('session-a')).toBe('requestApproval');
    expect(useAgentPermissionStore.getState().getExecutionSurface('session-a')).toBe('boundTerminal');
    expect(useAgentPermissionStore.getState().getExecutionSurface('session-c')).toBe('boundTerminal');
  });

  it('defaults to autoApproveReadOnly until a permission preference is selected', () => {
    connectSession('session-a');
    connectSession('session-b');
    const permissions = useAgentPermissionStore.getState();

    expect(permissions.getMode('session-a')).toBe('autoApproveReadOnly');
    expect(permissions.setMode('session-a', 'fullAccess')).toBe(true);
    expect(permissions.getMode('session-a')).toBe('fullAccess');
    expect(permissions.getMode('session-b')).toBe('autoApproveReadOnly');

    useTerminalStore.getState().setActiveSession('session-b');
    expect(useAgentPermissionStore.getState().getMode('session-a')).toBe('fullAccess');
  });

  it.each(['disconnected', 'error'] as const)(
    'resets elevated permission when the connection becomes %s',
    (status) => {
      connectSession('session-a');
      useAgentPermissionStore.getState().setMode('session-a', 'fullAccess');

      useTerminalStore.getState().setStatus('session-a', {
        sessionId: 'session-a',
        status,
      });

      expect(useAgentPermissionStore.getState().getMode('session-a')).toBe('autoApproveReadOnly');
      expect(useAgentPermissionStore.getState().bindings).not.toHaveProperty('session-a');
    },
  );

  it('resets on close and removal', () => {
    connectSession('session-a');
    useAgentPermissionStore.getState().setMode('session-a', 'autoApproveReadOnly');
    useTerminalStore.getState().setClosed('session-a', {
      sessionId: 'session-a',
      reasonKind: 'transport_disconnect',
      retryable: true,
    });
    expect(useAgentPermissionStore.getState().bindings).not.toHaveProperty('session-a');

    connectSession('session-b');
    useAgentPermissionStore.getState().setMode('session-b', 'fullAccess');
    useTerminalStore.getState().removeSession('session-b');
    expect(useAgentPermissionStore.getState().bindings).not.toHaveProperty('session-b');
  });

  it('preserves fullAccess and explicit composer choices across same-login in-place reconnects, including multi-hop drops', () => {
    connectSession('session-old');
    useAgentPermissionStore.getState().setMode('session-old', 'fullAccess');

    // Disconnect clears the active binding immediately while disconnected.
    useTerminalStore.getState().setStatus('session-old', {
      sessionId: 'session-old',
      status: 'disconnected',
    });
    expect(useAgentPermissionStore.getState().bindings).not.toHaveProperty('session-old');
    expect(useAgentPermissionStore.getState().getMode('session-old')).toBe('autoApproveReadOnly');

    // First reconnect attempt fails before connecting, then a second attempt succeeds.
    useTerminalStore.getState().reconnectSession('session-old', {
      sessionId: 'session-mid',
      title: 'replacement-1',
      host: 'server.example.com',
      port: 22,
      username: 'operator',
    }, 'profile-1');
    useTerminalStore.getState().setStatus('session-mid', {
      sessionId: 'session-mid',
      status: 'disconnected',
    });
    expect(useAgentPermissionStore.getState().bindings).not.toHaveProperty('session-mid');

    useTerminalStore.getState().reconnectSession('session-mid', {
      sessionId: 'session-new',
      title: 'replacement-2',
      host: 'server.example.com',
      port: 22,
      username: 'operator',
    }, 'profile-1');
    useTerminalStore.getState().setStatus('session-new', {
      sessionId: 'session-new',
      status: 'connected',
    });

    expect(useAgentPermissionStore.getState().bindings).not.toHaveProperty('session-old');
    expect(useAgentPermissionStore.getState().getMode('session-new')).toBe('fullAccess');
    expect(useAgentPermissionStore.getState().getBinding('session-new')?.target.sessionId).toBe('session-new');

    // Explicit non-fullAccess override also survives same-login in-place reconnect.
    useAgentPermissionStore.getState().setMode('session-new', 'requestApproval');
    useTerminalStore.getState().reconnectSession('session-new', {
      sessionId: 'session-final',
      title: 'replacement-3',
      host: 'server.example.com',
      port: 22,
      username: 'operator',
    }, 'profile-1');
    useTerminalStore.getState().setStatus('session-final', {
      sessionId: 'session-final',
      status: 'connected',
    });
    expect(useAgentPermissionStore.getState().getMode('session-final')).toBe('requestApproval');
    expect(useAgentPermissionStore.getState().getBinding('session-final')).toBeUndefined();
  });

  it('drops fullAccess elevation on reconnect when target identity changes or after explicit reset', () => {
    connectSession('session-old');
    useAgentPermissionStore.getState().setMode('session-old', 'fullAccess');

    useTerminalStore.getState().reconnectSession('session-old', {
      sessionId: 'session-other-host',
      title: 'other',
      host: 'other.example.com',
      port: 22,
      username: 'operator',
    }, 'profile-2');
    useTerminalStore.getState().setStatus('session-other-host', {
      sessionId: 'session-other-host',
      status: 'connected',
    });
    expect(useAgentPermissionStore.getState().getMode('session-other-host')).toBe('autoApproveReadOnly');
    expect(useAgentPermissionStore.getState().getBinding('session-other-host')).toBeUndefined();

    connectSession('session-reset');
    useAgentPermissionStore.getState().setMode('session-reset', 'fullAccess');
    useAgentPermissionStore.getState().resetSession('session-reset');
    useTerminalStore.getState().reconnectSession('session-reset', {
      sessionId: 'session-reset-next',
      title: 'replacement',
      host: 'server.example.com',
      port: 22,
      username: 'operator',
    }, 'profile-1');
    useTerminalStore.getState().setStatus('session-reset-next', {
      sessionId: 'session-reset-next',
      status: 'connected',
    });
    expect(useAgentPermissionStore.getState().getMode('session-reset-next')).toBe('autoApproveReadOnly');
    expect(useAgentPermissionStore.getState().getBinding('session-reset-next')).toBeUndefined();
  });

  it('drops a binding if identity changes in place and rejects elevation while disconnected', () => {
    connectSession('session-a');
    useAgentPermissionStore.getState().setMode('session-a', 'fullAccess');
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => session.sessionId === 'session-a'
        ? { ...session, username: 'different-user' }
        : session),
    }));

    expect(useAgentPermissionStore.getState().bindings).not.toHaveProperty('session-a');
    useTerminalStore.getState().setStatus('session-a', {
      sessionId: 'session-a',
      status: 'disconnected',
    });
    expect(useAgentPermissionStore.getState().setMode('session-a', 'fullAccess')).toBe(false);
  });
});
