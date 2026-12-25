import { describe, expect, it, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { initI18n } from '@/locales';
import { useReconnectSession } from '../useReconnectSession';
import { useCloseTerminal } from '../useCloseTerminal';
import { useTerminalStore } from '@/stores/terminalStore';
import { useProfileStore } from '@/stores/profileStore';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { usePortForwardStore } from '@/stores/portForwardStore';
import { useAppStore } from '@/stores/appStore';
import { useHostKeyDialogStore } from '@/stores/hostKeyDialogStore';
import { handleSessionErrorEvent } from '@/lib/host/host-key-prompt';
import { appendTerminalOutput, getRecentTerminalOutput } from '@/lib/terminal/terminal-output-buffer';

vi.mock('@/lib/ipc/tauri', async (importActual) => ({
  ...await importActual<typeof import('@/lib/ipc/tauri')>(),
  invokeGetSessionStatus: vi.fn().mockResolvedValue({
    sessionId: 's1',
    status: 'connected',
    message: 'ready',
  }),
  invokeCreateSession: vi.fn().mockResolvedValue({
    sessionId: 's2',
    title: 'New',
    host: 'h',
    port: 22,
    username: 'u',
  }),
  invokeCreateLocalSession: vi.fn().mockResolvedValue({
    sessionId: 's3',
    title: 'powershell',
    host: 'local',
    port: 0,
    username: 'u',
  }),
  invokeCloseSession: vi.fn().mockResolvedValue(undefined),
  invokeTrustHost: vi.fn().mockResolvedValue(undefined),
  invokeRetrieveProfilePassword: vi.fn().mockResolvedValue(undefined),
  invokeRetrieveProfileSecret: vi.fn().mockResolvedValue(undefined),
  invokeMarkSessionReady: vi.fn().mockResolvedValue(undefined),
  invokeResizeSession: vi.fn().mockResolvedValue(undefined),
  invokeWriteSession: vi.fn().mockResolvedValue(undefined),
  listenToSshData: vi.fn().mockResolvedValue(() => {}),
  listenToSshStatus: vi.fn().mockResolvedValue(() => {}),
  listenToSshClosed: vi.fn().mockResolvedValue(() => {}),
  buildSessionCreateRequest: vi.fn((_profile, cols, rows, replacesSessionId, initialDirectory) => ({
    terminalCols: cols,
    terminalRows: rows,
    ...(replacesSessionId ? { replacesSessionId } : {}),
    ...(initialDirectory ? { initialDirectory } : {}),
  })),
}));

vi.mock('@/lib/connections/password-prompt', async (importActual) => ({
  ...await importActual<typeof import('@/lib/connections/password-prompt')>(),
  promptForMissingPassword: vi.fn(
    (profile) => Promise.resolve({ ...profile, password: 'mock-pass' }),
  ),
}));

vi.mock('@/lib/connections/keychain-key-prompt', () => ({
  ensureKeychainKeyForProfile: vi.fn((profile) => Promise.resolve(profile)),
  getMissingKeychainKeyTarget: vi.fn().mockReturnValue(null),
  promptForMissingKeychainKey: vi.fn().mockResolvedValue(null),
}));

import { promptForMissingPassword } from '@/lib/connections/password-prompt';
import {
  ensureKeychainKeyForProfile,
  getMissingKeychainKeyTarget,
  promptForMissingKeychainKey,
} from '@/lib/connections/keychain-key-prompt';

const initialTerminal = useTerminalStore.getState();
const initialProfile = useProfileStore.getState();
const initialPortForward = usePortForwardStore.getState();
const initialApp = useAppStore.getState();

describe('useReconnectSession', () => {
  beforeAll(async () => {
    await initI18n('zh-CN');
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    const { invokeCreateSession } = await import('@/lib/ipc/tauri');
    vi.mocked(invokeCreateSession).mockReset();
    vi.mocked(invokeCreateSession).mockResolvedValue({
      sessionId: 's2',
      title: 'New',
      host: 'h',
      port: 22,
      username: 'u',
    });
    useTerminalStore.setState(initialTerminal, true);
    useProfileStore.setState(initialProfile, true);
    usePortForwardStore.setState(initialPortForward, true);
    useAppStore.setState(initialApp, true);
    useHostKeyDialogStore.getState().closeDialog();
    terminalRegistry.disposeAll();
    vi.mocked(promptForMissingPassword).mockReset();
    vi.mocked(promptForMissingPassword).mockImplementation((profile) =>
      Promise.resolve({ ...profile, password: 'mock-pass' }),
    );
    vi.mocked(ensureKeychainKeyForProfile).mockReset();
    vi.mocked(ensureKeychainKeyForProfile).mockImplementation((profile) => Promise.resolve(profile));
    vi.mocked(getMissingKeychainKeyTarget).mockReset();
    vi.mocked(getMissingKeychainKeyTarget).mockReturnValue(null);
    vi.mocked(promptForMissingKeychainKey).mockReset();
    vi.mocked(promptForMissingKeychainKey).mockResolvedValue(null);
  });

  afterEach(() => {
    terminalRegistry.disposeAll();
    useHostKeyDialogStore.getState().closeDialog();
    useTerminalStore.setState(initialTerminal, true);
    useProfileStore.setState(initialProfile, true);
    usePortForwardStore.setState(initialPortForward, true);
    useAppStore.setState(initialApp, true);
    vi.useRealTimers();
  });

  it('recreates a local session when the session has no profileId', async () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'powershell',
      host: 'local',
      port: 0,
      username: 'u',
    });
    const controller = terminalRegistry.create(
      's1',
      vi.fn(),
      vi.fn(),
      () => 'disconnected',
      vi.fn(),
    );
    const terminal = controller.terminal;

    const { invokeCreateLocalSession, invokeCreateSession, invokeCloseSession } =
      await import('@/lib/ipc/tauri');
    const { result } = renderHook(() => useReconnectSession());
    await result.current('s1');

    expect(invokeCreateLocalSession).toHaveBeenCalledTimes(1);
    expect(invokeCreateLocalSession).toHaveBeenCalledWith(80, 24, undefined);
    expect(invokeCreateSession).not.toHaveBeenCalled();
    expect(invokeCloseSession).toHaveBeenCalledWith('s1');
    expect(useTerminalStore.getState().sessions[0]?.sessionId).toBe('s3');
    expect(terminalRegistry.get('s3')?.terminal).toBe(terminal);
  });

  it('sets status to error when local session creation fails', async () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'powershell',
      host: 'local',
      port: 0,
      username: 'u',
    });

    const { invokeCreateLocalSession } = await import('@/lib/ipc/tauri');
    vi.mocked(invokeCreateLocalSession).mockRejectedValueOnce(new Error('boom'));

    const { result } = renderHook(() => useReconnectSession());
    await result.current('s1');

    const session = useTerminalStore.getState().sessions[0];
    expect(session?.status).toBe('error');
    expect(session?.statusMessage).toBe((await import('@/locales')).t('error.operationFailed'));
  });

  it('keeps the replacement session when native password storage is unavailable', async () => {
    const startAutoForOwner = vi.fn().mockResolvedValue(undefined);
    usePortForwardStore.setState({ startAutoForOwner });
    useProfileStore.setState({
      profiles: [
        {
          id: 'p1',
          name: 'Alpha',
          host: 'h',
          port: 22,
          username: 'u',
          authMethod: 'password',
          portForwards: [{
            id: 'forward-1',
            name: 'Database',
            kind: 'local',
            localPort: 15432,
            remoteHost: '127.0.0.1',
            remotePort: 5432,
            autoStart: true,
          }],
          createdAt: 0,
          updatedAt: 0,
        },
      ],
    });
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' },
      'p1',
    );
    const controller = terminalRegistry.create(
      's1',
      vi.fn(),
      vi.fn(),
      () => 'disconnected',
      vi.fn(),
    );
    controller.write('existing history\r\n');
    const terminal = controller.terminal;

    const { invokeCreateSession, invokeCloseSession } = await import('@/lib/ipc/tauri');
    const { result } = renderHook(() => useReconnectSession());
    await result.current('s1');

    expect(invokeCreateSession).toHaveBeenCalledTimes(1);
    expect(ensureKeychainKeyForProfile).toHaveBeenCalledWith(expect.objectContaining({
      id: 'p1',
      password: 'mock-pass',
    }));
    expect(invokeCloseSession).toHaveBeenCalledWith('s1');
    expect(useTerminalStore.getState().sessions[0]?.sessionId).toBe('s2');
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
    expect(terminalRegistry.get('s2')?.terminal).toBe(terminal);
    expect((await import('@/stores/toastStore')).useToastStore.getState().toasts).toEqual(
      expect.arrayContaining([expect.objectContaining({
        message: (await import('@/locales')).t('error.secretStoreFailed'),
      })]),
    );
    expect(startAutoForOwner).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p1', password: 'mock-pass' }),
      'terminal:s2',
    );

    // Native storage fails outside Tauri. Closing the new tab as that real
    // failure is reported must prevent forwarding after the await resumes.
    useTerminalStore.getState().removeSession('s2');
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' }, 'p1',
    );
    startAutoForOwner.mockClear();
    const { useToastStore } = await import('@/stores/toastStore');
    const unsubscribe = useToastStore.subscribe(() => {
      useTerminalStore.getState().removeSession('s2');
    });
    try {
      await result.current('s1');
      expect(useTerminalStore.getState().sessions).toHaveLength(0);
      expect(startAutoForOwner).not.toHaveBeenCalled();
      expect(invokeCloseSession).toHaveBeenCalledWith('s1');
    } finally {
      unsubscribe();
    }
  });

  it('restored pre-broker sessions reconnect as fresh logical broker sessions', async () => {
    const profile = {
      id: 'p1', name: 'Alpha', host: 'h', port: 22, username: 'u',
      authMethod: 'password' as const, createdAt: 0, updatedAt: 0,
    };
    useProfileStore.setState({ profiles: [profile] });
    useTerminalStore.getState().addRestoredSessions([{
      sessionId: 'restored-before-broker',
      title: 'Alpha',
      host: 'h',
      port: 22,
      username: 'u',
      profileId: 'p1',
    }]);

    const { buildSessionCreateRequest, invokeCreateSession } =
      await import('@/lib/ipc/tauri');
    const { result } = renderHook(() => useReconnectSession());
    await result.current('restored-before-broker');

    expect(buildSessionCreateRequest).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p1' }),
      120,
      30,
      undefined,
    );
    expect(invokeCreateSession).toHaveBeenCalledWith(expect.not.objectContaining({
      replacesSessionId: expect.anything(),
    }), undefined, expect.any(Function));
  });

  it('requests rollover only for a valid process-local broker identity', async () => {
    useTerminalStore.getState().addSession({
      sessionId: 'transport-1',
      terminalSessionId: 'terminal-stable',
      terminalGeneration: 3,
      title: 'powershell',
      host: 'local',
      port: 0,
      username: 'u',
    });

    const { invokeCreateLocalSession } = await import('@/lib/ipc/tauri');
    const { result } = renderHook(() => useReconnectSession());
    await result.current('transport-1');

    expect(invokeCreateLocalSession).toHaveBeenCalledWith(120, 30, 'transport-1');
  });

  it('does not request rollover for incomplete or invalid broker identity', async () => {
    useTerminalStore.getState().addSession({
      sessionId: 'transport-1',
      terminalSessionId: 'invalid broker id',
      terminalGeneration: 0,
      title: 'powershell',
      host: 'local',
      port: 0,
      username: 'u',
    });

    const { invokeCreateLocalSession } = await import('@/lib/ipc/tauri');
    const { result } = renderHook(() => useReconnectSession());
    await result.current('transport-1');

    expect(invokeCreateLocalSession).toHaveBeenCalledWith(120, 30, undefined);
  });

  it('closes a replacement created after the source session was removed', async () => {
    const profile = {
      id: 'p1',
      name: 'Alpha',
      host: 'h',
      port: 22,
      username: 'u',
      authMethod: 'password' as const,
      createdAt: 0,
      updatedAt: 0,
    };
    useProfileStore.setState({ profiles: [profile] });
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' },
      'p1',
    );

    const { invokeCreateSession, invokeCloseSession } = await import('@/lib/ipc/tauri');
    let resolveCreate!: (summary: {
      sessionId: string;
      title: string;
      host: string;
      port: number;
      username: string;
    }) => void;
    vi.mocked(invokeCreateSession).mockImplementationOnce(() => new Promise((resolve) => {
      resolveCreate = resolve;
    }));

    const { result } = renderHook(() => useReconnectSession());
    const reconnectPromise = result.current('s1');
    await vi.waitFor(() => expect(invokeCreateSession).toHaveBeenCalledTimes(1));
    useTerminalStore.getState().removeSession('s1');
    resolveCreate({ sessionId: 's2', title: 'New', host: 'h', port: 22, username: 'u' });
    await reconnectPromise;

    expect(invokeCloseSession).toHaveBeenCalledWith('s2');
    expect(useTerminalStore.getState().sessions).toHaveLength(0);
    expect(terminalRegistry.get('s2')).toBeUndefined();
  });

  it('sets status to error when create session fails', async () => {
    useProfileStore.setState({
      profiles: [
        {
          id: 'p1',
          name: 'Alpha',
          host: 'h',
          port: 22,
          username: 'u',
          authMethod: 'password',
          createdAt: 0,
          updatedAt: 0,
        },
      ],
    });
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' },
      'p1',
    );

    const { invokeCreateSession } = await import('@/lib/ipc/tauri');
    vi.mocked(invokeCreateSession).mockRejectedValueOnce(new Error('boom'));

    const { result } = renderHook(() => useReconnectSession());
    await result.current('s1');

    const session = useTerminalStore.getState().sessions[0];
    expect(session?.status).toBe('error');
    expect(session?.statusMessage).toBe((await import('@/locales')).t('error.operationFailed'));
  });

  it('prompts for a replacement key and retries when reconnecting with a missing keychain key', async () => {
    const keyProfile = {
      id: 'p1',
      name: 'Alpha',
      host: 'h',
      port: 22,
      username: 'u',
      authMethod: 'key' as const,
      keychainKeyId: 'old-key',
      createdAt: 0,
      updatedAt: 0,
    };
    const recoveredProfile = {
      ...keyProfile,
      keychainKeyId: 'new-key',
    };
    useProfileStore.setState({ profiles: [keyProfile] });
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' },
      'p1',
    );

    const { invokeCreateSession } = await import('@/lib/ipc/tauri');
    vi.mocked(invokeCreateSession).mockClear();
    vi.mocked(invokeCreateSession)
      .mockRejectedValueOnce({
        type: 'Other',
        payload: { message: 'keychain key not found: old-key' },
      })
      .mockResolvedValueOnce({
        sessionId: 's2',
        title: 'New',
        host: 'h',
        port: 22,
        username: 'u',
      });
    vi.mocked(getMissingKeychainKeyTarget).mockReturnValueOnce('main');
    vi.mocked(promptForMissingKeychainKey).mockResolvedValueOnce(recoveredProfile);

    const { result } = renderHook(() => useReconnectSession());
    await result.current('s1');

    expect(promptForMissingKeychainKey).toHaveBeenCalledWith(expect.objectContaining({
      id: 'p1',
      keychainKeyId: 'old-key',
    }), 'main');
    expect(invokeCreateSession).toHaveBeenCalledTimes(2);
    expect(useTerminalStore.getState().sessions[0]?.sessionId).toBe('s2');
  });

  it('retries an automatic network reconnect with bounded backoff', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    useAppStore.setState({ terminalAutoReconnect: true });
    useProfileStore.setState({ profiles: [{
      id: 'p1', name: 'Alpha', host: 'h', port: 22, username: 'u',
      authMethod: 'password', password: 'saved-pass', createdAt: 0, updatedAt: 0,
    }] });
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' }, 'p1',
    );
    const { invokeCreateSession } = await import('@/lib/ipc/tauri');
    vi.mocked(invokeCreateSession)
      .mockRejectedValueOnce(new Error('Connection reset'))
      .mockRejectedValueOnce(new Error('Network unreachable'))
      .mockResolvedValueOnce({ sessionId: 's2', title: 'New', host: 'h', port: 22, username: 'u' });
    const { result } = renderHook(() => useReconnectSession());
    let reconnect!: Promise<void>;
    await act(async () => { reconnect = result.current('s1', true); await Promise.resolve(); });
    expect(invokeCreateSession).toHaveBeenCalledTimes(1);
    expect(useTerminalStore.getState().sessions[0]?.statusMessage).toContain('3');
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(invokeCreateSession).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); await reconnect; });
    expect(invokeCreateSession).toHaveBeenCalledTimes(3);
    expect(useTerminalStore.getState().sessions[0]?.sessionId).toBe('s2');
  });

  it('clears screen, scrollback, and buffered output when resetBuffer is requested', async () => {
    useProfileStore.setState({
      profiles: [{
        id: 'p1',
        name: 'Alpha',
        host: 'h',
        port: 22,
        username: 'u',
        authMethod: 'password',
        createdAt: 0,
        updatedAt: 0,
      }],
    });
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'Alpha', host: 'h', port: 22, username: 'u' },
      'p1',
    );
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    useTerminalStore.getState().togglePin('s1');
    useTerminalStore.getState().setTabColor('s1', '#10b981');
    const controller = terminalRegistry.create(
      's1',
      vi.fn(),
      vi.fn(),
      () => 'connected',
      vi.fn(),
    );
    const resetSpy = vi.spyOn(controller.terminal, 'reset');
    const clearSelectionSpy = vi.spyOn(controller.terminal, 'clearSelection');
    controller.write('previous session output\r\n');
    appendTerminalOutput('s1', 'previous session output\n');

    const { result } = renderHook(() => useReconnectSession());
    await act(async () => {
      await result.current('s1', false, { resetBuffer: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(clearSelectionSpy).toHaveBeenCalledTimes(1);
    expect(getRecentTerminalOutput('s2', 20)).toBe('');
    const replaced = useTerminalStore.getState().sessions[0];
    expect(replaced?.sessionId).toBe('s2');
    expect(replaced?.pinned).toBe(true);
    expect(replaced?.color).toBe('#10b981');
    expect(replaced?.title).toBe('Alpha');
  });

  it('keeps a connected local session intact and toasts when fresh reconnect fails', async () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'u',
    });
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });

    const { invokeCreateLocalSession } = await import('@/lib/ipc/tauri');
    vi.mocked(invokeCreateLocalSession).mockRejectedValueOnce(new Error('spawn failed'));

    const { result } = renderHook(() => useReconnectSession());
    await act(async () => {
      await result.current('s1', false, { resetBuffer: true });
    });

    expect(useTerminalStore.getState().sessions[0]?.status).toBe('connected');
  });

  it('skips automatic reconnect without prompting when credentials are not saved', async () => {
    useProfileStore.setState({ profiles: [{
      id: 'p1', name: 'Alpha', host: 'h', port: 22, username: 'u',
      authMethod: 'password', createdAt: 0, updatedAt: 0,
    }] });
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' }, 'p1',
    );
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'error', message: 'transport read' });

    const { invokeCreateSession } = await import('@/lib/ipc/tauri');
    const { result } = renderHook(() => useReconnectSession());
    await act(async () => {
      await result.current('s1', true);
    });

    expect(promptForMissingPassword).not.toHaveBeenCalled();
    expect(invokeCreateSession).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().sessions[0]?.reconnecting).toBe(false);
  });

  it('skips automatic reconnect when native recovery is required or terminal is read-only', async () => {
    useProfileStore.setState({ profiles: [{
      id: 'p1', name: 'Alpha', host: 'h', port: 22, username: 'u',
      authMethod: 'password', password: 'saved-pass', createdAt: 0, updatedAt: 0,
    }] });
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' }, 'p1',
    );
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => (
        session.sessionId === 's1'
          ? { ...session, status: 'error', nativeRecoveryRequired: true }
          : session
      )),
    }));

    const { invokeCreateSession } = await import('@/lib/ipc/tauri');
    const { result } = renderHook(() => useReconnectSession());
    await act(async () => {
      await result.current('s1', true);
    });
    expect(invokeCreateSession).not.toHaveBeenCalled();

    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => (
        session.sessionId === 's1'
          ? { ...session, nativeRecoveryRequired: false, readOnly: true }
          : session
      )),
    }));
    await act(async () => {
      await result.current('s1', true);
    });
    expect(invokeCreateSession).not.toHaveBeenCalled();
  });

  it('preserves currentDirectory on reconnect and writes a reconnected notice', async () => {
    useProfileStore.setState({ profiles: [{
      id: 'p1', name: 'Alpha', host: 'h', port: 22, username: 'u',
      authMethod: 'password', password: 'saved-pass', createdAt: 0, updatedAt: 0,
    }] });
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' }, 'p1',
    );
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => (
        session.sessionId === 's1'
          ? { ...session, status: 'error', currentDirectory: '/root/apps/for-you/logs' }
          : session
      )),
    }));
    const controller = terminalRegistry.create('s1', vi.fn(), vi.fn(), () => 'error', vi.fn());
    const noticeSpy = vi.spyOn(controller, 'writeReconnectedNotice');

    const { buildSessionCreateRequest } = await import('@/lib/ipc/tauri');
    const { result } = renderHook(() => useReconnectSession());
    await act(async () => {
      await result.current('s1', true);
    });

    expect(buildSessionCreateRequest).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p1' }),
      controller.terminal.cols,
      controller.terminal.rows,
      undefined,
      '/root/apps/for-you/logs',
    );
    expect(noticeSpy).toHaveBeenCalledWith('/root/apps/for-you/logs');
  });

  it('discards replacement local session when the tab is already closing', async () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'u',
    });
    terminalRegistry.create('s1', vi.fn(), vi.fn(), () => 'disconnected', vi.fn());

    let resolveClose!: () => void;
    let resolveCreate!: (summary: {
      sessionId: string;
      title: string;
      host: string;
      port: number;
      username: string;
    }) => void;

    const { invokeCloseSession, invokeCreateLocalSession } = await import('@/lib/ipc/tauri');
    vi.mocked(invokeCloseSession).mockImplementation((id: string) => {
      if (id === 's1') {
        return new Promise<void>((resolve) => { resolveClose = resolve; });
      }
      return Promise.resolve();
    });
    vi.mocked(invokeCreateLocalSession).mockImplementationOnce(() => (
      new Promise((resolve) => { resolveCreate = resolve; })
    ));

    const reconnectHook = renderHook(() => useReconnectSession());
    const closeHook = renderHook(() => useCloseTerminal());

    const reconnectPromise = reconnectHook.result.current('s1');
    const closePromise = closeHook.result.current('s1');

    resolveCreate({
      sessionId: 's-resurrected',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'u',
    });
    await reconnectPromise;

    resolveClose();
    await closePromise;

    expect(invokeCloseSession).toHaveBeenCalledWith('s-resurrected');
    expect(useTerminalStore.getState().sessions).toHaveLength(0);
  });

  it('opens HostKeyDialog on HostKeyUnknown during reconnect without writing error status and reconnects the real session after trusting', async () => {
    const profile = {
      id: 'p1',
      name: 'Prod',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      authMethod: 'password' as const,
      password: 'secret',
      createdAt: 0,
      updatedAt: 0,
    };
    useProfileStore.setState({ profiles: [profile] });
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'Prod', host: '175.178.66.45', port: 22, username: 'root' },
      'p1',
    );
    useTerminalStore.setState((state) => ({
      sessions: state.sessions.map((session) => (
        session.sessionId === 's1' ? { ...session, status: 'disconnected' } : session
      )),
    }));

    const { invokeCreateSession, invokeTrustHost } = await import('@/lib/ipc/tauri');
    const staleEventReconnect = vi.fn(async () => undefined);
    vi.mocked(invokeCreateSession)
      .mockImplementationOnce(async () => {
        // Simulate backend emitting ssh-session-error with the ephemeral failed session ID first.
        handleSessionErrorEvent(
          {
            type: 'HostKeyUnknown',
            payload: {
              sessionId: 'ephemeral-failed-id',
              host: '175.178.66.45',
              port: 22,
              fingerprint: 'ECDSA SHA256:abc123',
            },
          },
          staleEventReconnect,
        );
        throw {
          type: 'HostKeyUnknown',
          payload: {
            host: '175.178.66.45',
            port: 22,
            fingerprint: 'ECDSA SHA256:abc123',
          },
        };
      })
      .mockResolvedValueOnce({
        sessionId: 's2',
        title: 'Prod',
        host: '175.178.66.45',
        port: 22,
        username: 'root',
      });

    const { result } = renderHook(() => useReconnectSession());
    await act(async () => {
      await result.current('s1');
    });

    // Must stay cleanly disconnected instead of entering error state with a truncated colon message.
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      sessionId: 's1',
      status: 'disconnected',
    });
    const dialog = useHostKeyDialogStore.getState().dialog;
    expect(dialog).toMatchObject({
      open: true,
      host: '175.178.66.45',
      port: 22,
      fingerprint: 'ECDSA SHA256:abc123',
      mismatch: false,
    });
    expect(useHostKeyDialogStore.getState().errorSessionId).toBeNull();

    // Trusting must invoke trust_host and reconnect the existing s1 tab (not the stale ephemeral ID).
    await act(async () => {
      await dialog.onTrust();
    });

    expect(invokeTrustHost).toHaveBeenCalledWith('175.178.66.45', 22, 'ECDSA SHA256:abc123');
    expect(staleEventReconnect).not.toHaveBeenCalled();
    expect(useHostKeyDialogStore.getState().dialog.open).toBe(false);
    await vi.waitFor(() => {
      expect(useTerminalStore.getState().sessions[0]).toMatchObject({
        sessionId: 's2',
        replacesSessionId: 's1',
      });
    });
  });

  it('restores a workspace local session with saved directory and localProfile without closing synthetic id', async () => {
    useTerminalStore.getState().addRestoredSessions([{
      sessionId: 'restored-local-1',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'alice',
      currentDirectory: '/Users/alice/work',
      localProfile: 'shellSpanBash',
    }]);
    terminalRegistry.create('restored-local-1', vi.fn(), vi.fn(), () => 'disconnected', vi.fn());

    const { invokeCreateLocalSession, invokeCloseSession } = await import('@/lib/ipc/tauri');
    const { result } = renderHook(() => useReconnectSession());
    await result.current('restored-local-1');

    expect(invokeCreateLocalSession).toHaveBeenCalledTimes(1);
    expect(invokeCreateLocalSession).toHaveBeenCalledWith(
      80,
      24,
      undefined,
      undefined,
      'shellSpanBash',
      '/Users/alice/work',
    );
    expect(invokeCloseSession).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      sessionId: 's3',
      localProfile: 'shellSpanBash',
      status: 'connecting',
    });
  });

  it('falls back to default directory when a saved local working directory no longer exists', async () => {
    useTerminalStore.getState().addRestoredSessions([{
      sessionId: 'restored-local-missing-dir',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'alice',
      currentDirectory: '/Users/alice/deleted-dir',
      localProfile: 'shellSpanBash',
    }]);
    terminalRegistry.create('restored-local-missing-dir', vi.fn(), vi.fn(), () => 'disconnected', vi.fn());

    const { invokeCreateLocalSession } = await import('@/lib/ipc/tauri');
    vi.mocked(invokeCreateLocalSession)
      .mockRejectedValueOnce(new Error('working directory must be an existing absolute directory'))
      .mockResolvedValueOnce({
        sessionId: 'live-fallback',
        title: 'bash',
        host: 'local',
        port: 0,
        username: 'alice',
      });

    const { result } = renderHook(() => useReconnectSession());
    await result.current('restored-local-missing-dir');

    expect(invokeCreateLocalSession).toHaveBeenNthCalledWith(
      1,
      80,
      24,
      undefined,
      undefined,
      'shellSpanBash',
      '/Users/alice/deleted-dir',
    );
    expect(invokeCreateLocalSession).toHaveBeenNthCalledWith(
      2,
      80,
      24,
      undefined,
      undefined,
      'shellSpanBash',
      undefined,
    );
    expect(useTerminalStore.getState().sessions[0]?.sessionId).toBe('live-fallback');
  });

  it('clears pendingLocalRestore and enters error state when a restored local shell fails to launch', async () => {
    useTerminalStore.getState().addRestoredSessions([{
      sessionId: 'restored-local-bad-shell',
      title: 'bash',
      host: 'local',
      port: 0,
      username: 'alice',
      localProfile: 'shellSpanBash',
    }]);

    const { invokeCreateLocalSession } = await import('@/lib/ipc/tauri');
    vi.mocked(invokeCreateLocalSession).mockRejectedValueOnce(new Error('TERMINAL_NATIVE_PROFILE_UNSUPPORTED'));

    const { result } = renderHook(() => useReconnectSession());
    await result.current('restored-local-bad-shell');

    expect(invokeCreateLocalSession).toHaveBeenCalledTimes(1);
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      sessionId: 'restored-local-bad-shell',
      status: 'error',
      pendingLocalRestore: undefined,
    });
  });
});
