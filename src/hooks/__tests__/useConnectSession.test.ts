import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useConnectSession } from '../useConnectSession';
import { useHostKeyDialogStore } from '@/stores/hostKeyDialogStore';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useRecentProfilesStore } from '@/stores/recentProfilesStore';
import { useKeychainKeyPromptStore } from '@/stores/keychainKeyPromptStore';
import { useToastStore } from '@/stores/toastStore';
import type { ConnectionProfile } from '@/types';

vi.mock('@/lib/ipc/tauri', () => ({
  invokeCreateSession: vi.fn(),
  invokeCreateLocalSession: vi.fn(),
  invokeTrustHost: vi.fn(),
  invokeStoreProfilePassword: vi.fn().mockResolvedValue(undefined),
  invokeRetrieveProfilePassword: vi.fn().mockResolvedValue(undefined),
  invokeRetrieveProfileSecret: vi.fn().mockResolvedValue(undefined),
  buildSessionCreateRequest: vi.fn((p: ConnectionProfile) => p),
  invokeWriteSession: vi.fn().mockResolvedValue(undefined),
  invokeResizeSession: vi.fn().mockResolvedValue(undefined),
  buildRemoteConnectionRequest: vi.fn(),
  invokeTouchRecentProfile: vi.fn().mockResolvedValue(undefined),
  invokeRemoveRecentProfile: vi.fn().mockResolvedValue(undefined),
  invokeListRecentProfiles: vi.fn().mockResolvedValue([]),
  listenToSessionError: vi.fn().mockResolvedValue(vi.fn()),
}));

vi.mock('@/locales', () => ({
  t: (key: string) => {
    if (key === 'error.keychainKeyNotFound') {
      return '该连接配置的已保存密钥已不存在，请选择其他密钥。';
    }
    if (key === 'error.authenticationFailed') {
      return '身份验证失败，请检查用户名、密码或 SSH 密钥。';
    }
    if (key === 'error.operationFailed') {
      return '操作失败，请重试；详细错误信息已记录到日志。';
    }
    return key;
  },
  changeLocale: vi.fn(),
  initI18n: vi.fn(),
}));

vi.mock('../useReconnectSession', () => ({
  useReconnectSession: vi.fn().mockReturnValue(vi.fn()),
}));

vi.mock('@/lib/connections/password-prompt', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/connections/password-prompt')>();
  return {
    ...actual,
    promptForMissingPassword: vi.fn((p: ConnectionProfile) => Promise.resolve(p)),
    promptForPasswordFallback: vi.fn((p: ConnectionProfile) => Promise.resolve(p)),
  };
});

vi.mock('@/lib/connections/keychain-key-prompt', () => ({
  promptForMissingKeychainKey: vi.fn().mockResolvedValue(null),
  getMissingKeychainKeyTarget: vi.fn().mockReturnValue(null),
  ensureKeychainKeyForProfile: vi.fn().mockImplementation((profile) => Promise.resolve(profile)),
}));

import {
  invokeCreateLocalSession,
  invokeCreateSession,
  invokeRetrieveProfilePassword,
  invokeRetrieveProfileSecret,
  invokeTrustHost,
  invokeStoreProfilePassword,
  invokeWriteSession,
} from '@/lib/ipc/tauri';
import {
  promptForMissingPassword,
  promptForPasswordFallback,
} from '@/lib/connections/password-prompt';
import {
  ensureKeychainKeyForProfile,
  getMissingKeychainKeyTarget,
  promptForMissingKeychainKey,
} from '@/lib/connections/keychain-key-prompt';

const SUMMARY = {
  sessionId: 's1',
  title: 'T',
  host: 'h',
  port: 22,
  username: 'u',
};

const profile: ConnectionProfile = {
  id: 'p1',
  name: 'P',
  host: 'h',
  port: 22,
  username: 'u',
  authMethod: 'key',
  createdAt: 0,
  updatedAt: 0,
};

const initialTerminal = useTerminalStore.getState();
const initialApp = useAppStore.getState();
const initialProfile = useProfileStore.getState();
const initialRecent = useRecentProfilesStore.getState();
const initialHostKeyDialog = useHostKeyDialogStore.getState();

const hostKeyDialog = () => useHostKeyDialogStore.getState().dialog;

describe('useConnectSession', () => {
  beforeEach(() => {
    useTerminalStore.setState(initialTerminal, true);
    useAppStore.setState(initialApp, true);
    useProfileStore.setState(initialProfile, true);
    useRecentProfilesStore.setState(initialRecent, true);
    useHostKeyDialogStore.setState(initialHostKeyDialog, true);
    vi.mocked(invokeCreateSession).mockReset();
    vi.mocked(invokeCreateLocalSession).mockReset();
    vi.mocked(invokeTrustHost).mockReset();
    vi.mocked(invokeTrustHost).mockResolvedValue(undefined);
    vi.mocked(invokeStoreProfilePassword).mockReset();
    vi.mocked(invokeStoreProfilePassword).mockResolvedValue(undefined);
    vi.mocked(invokeRetrieveProfilePassword).mockReset();
    vi.mocked(invokeRetrieveProfilePassword).mockResolvedValue(undefined);
    vi.mocked(invokeRetrieveProfileSecret).mockReset();
    vi.mocked(invokeRetrieveProfileSecret).mockResolvedValue(undefined);
    vi.mocked(invokeWriteSession).mockReset();
    vi.mocked(invokeWriteSession).mockResolvedValue(undefined);
    vi.mocked(promptForMissingPassword).mockReset();
    vi.mocked(promptForMissingPassword).mockImplementation((p) => Promise.resolve(p));
    vi.mocked(promptForMissingKeychainKey).mockReset();
    vi.mocked(promptForMissingKeychainKey).mockResolvedValue(null);
    vi.mocked(getMissingKeychainKeyTarget).mockReset();
    vi.mocked(getMissingKeychainKeyTarget).mockReturnValue(null);
    vi.mocked(ensureKeychainKeyForProfile).mockReset();
    vi.mocked(ensureKeychainKeyForProfile).mockImplementation((profile) => Promise.resolve(profile));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('on success calls invokeCreateSession, addSession with profileId and switches to terminal', async () => {
    vi.mocked(invokeCreateSession).mockResolvedValueOnce(SUMMARY);

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(profile);
    });

    expect(vi.mocked(invokeCreateSession)).toHaveBeenCalledTimes(1);
    const sessions = useTerminalStore.getState().sessions;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ sessionId: 's1', profileId: 'p1' });
    expect(useAppStore.getState().activeSection).toBe('terminal');
    expect(useRecentProfilesStore.getState().recentIds).toEqual(['p1']);
    expect(hostKeyDialog().open).toBe(false);
  });

  it('switches to terminal and starts loading before session creation resolves', async () => {
    let resolveSession!: (summary: typeof SUMMARY) => void;
    vi.mocked(invokeCreateSession).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSession = resolve;
      }),
    );
    const { result } = renderHook(() => useConnectSession());

    let connection!: Promise<void>;
    act(() => {
      connection = result.current.connect(profile);
    });

    await waitFor(() => expect(invokeCreateSession).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().activeSection).toBe('terminal');
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      title: 'P',
      profileId: 'p1',
      status: 'connecting',
      pendingConnection: true,
    });

    await act(async () => {
      resolveSession(SUMMARY);
      await connection;
    });

    expect(useTerminalStore.getState().sessions[0]?.sessionId).toBe('s1');
    expect(useTerminalStore.getState().sessions[0]?.pendingConnection).toBeUndefined();
  });

  it('switches to terminal immediately while a local session is being created', async () => {
    let resolveSession!: (summary: typeof SUMMARY) => void;
    vi.mocked(invokeCreateLocalSession).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSession = resolve;
      }),
    );
    const { result } = renderHook(() => useConnectSession());

    let connection!: Promise<void>;
    act(() => {
      connection = result.current.openLocal();
    });

    expect(useAppStore.getState().activeSection).toBe('terminal');
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      title: 'terminal.newSession.localTerminal',
      pendingConnection: true,
    });

    await waitFor(() => expect(invokeCreateLocalSession).toHaveBeenCalledTimes(1));

    await act(async () => {
      resolveSession(SUMMARY);
      await connection;
    });

    expect(useTerminalStore.getState().sessions[0]?.sessionId).toBe('s1');
    expect(useTerminalStore.getState().sessions[0]?.pendingConnection).toBeUndefined();
  });

  it('passes initialDirectory as workingDirectory when opening a local terminal', async () => {
    vi.mocked(invokeCreateLocalSession).mockResolvedValueOnce(SUMMARY);
    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.openLocal(undefined, { initialDirectory: '/Users/dev/project' });
    });

    expect(invokeCreateLocalSession).toHaveBeenCalledWith(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      '/Users/dev/project',
    );
  });

  it('passes the initial directory to shell startup without injecting terminal input', async () => {
    vi.mocked(invokeCreateSession).mockResolvedValueOnce(SUMMARY);
    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(profile, {
        initialDirectory: "/srv/Release Candidate/O'Brien",
      });
    });

    expect(invokeCreateSession).toHaveBeenCalledWith(expect.objectContaining({
      initialDirectory: "/srv/Release Candidate/O'Brien",
    }), undefined, expect.any(Function));
    expect(invokeWriteSession).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
  });

  it('opens dialog on HostKeyUnknown and trusts then retries', async () => {
    vi.mocked(invokeCreateSession)
      .mockRejectedValueOnce({
        type: 'HostKeyUnknown',
        payload: { host: 'h', port: 22, fingerprint: 'fp' },
      })
      .mockResolvedValueOnce(SUMMARY);

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(profile);
    });

    expect(hostKeyDialog()).toMatchObject({
      open: true,
      host: 'h',
      port: 22,
      fingerprint: 'fp',
      mismatch: false,
    });

    await act(async () => {
      hostKeyDialog().onTrust();
    });

    await waitFor(() =>
      expect(vi.mocked(invokeCreateSession)).toHaveBeenCalledTimes(2),
    );
    expect(vi.mocked(invokeTrustHost)).toHaveBeenCalledWith(
      'h',
      22,
      'fp',
    );
    expect(hostKeyDialog().open).toBe(false);
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      sessionId: 's1',
      profileId: 'p1',
    });
  });

  it('ignores repeated onTrust invocations while trusting is in flight and allows retry on failure', async () => {
    let resolveTrust!: () => void;
    let rejectTrust!: (error: Error) => void;
    vi.mocked(invokeCreateSession)
      .mockRejectedValueOnce({
        type: 'HostKeyUnknown',
        payload: { host: 'h', port: 22, fingerprint: 'fp' },
      })
      .mockResolvedValueOnce(SUMMARY);
    vi.mocked(invokeTrustHost)
      .mockImplementationOnce(() => new Promise<void>((_, reject) => {
        rejectTrust = reject;
      }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        resolveTrust = resolve;
      }));

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(profile);
    });

    const { onTrust } = hostKeyDialog();
    act(() => {
      onTrust();
      onTrust();
      onTrust();
    });
    expect(vi.mocked(invokeTrustHost)).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectTrust(new Error('network error'));
      await Promise.resolve();
    });
    expect(hostKeyDialog().open).toBe(true);

    act(() => {
      onTrust();
      onTrust();
    });
    expect(vi.mocked(invokeTrustHost)).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveTrust();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(vi.mocked(invokeCreateSession)).toHaveBeenCalledTimes(2),
    );
    // Repeated invocation on the already-completed prompt callback must remain a no-op.
    act(() => {
      onTrust();
    });
    expect(vi.mocked(invokeTrustHost)).toHaveBeenCalledTimes(2);
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
  });

  it('opens dialog with mismatch=true on HostKeyMismatch', async () => {
    vi.mocked(invokeCreateSession).mockRejectedValueOnce({
      type: 'HostKeyMismatch',
      payload: { host: 'h', port: 2222 },
    });

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(profile);
    });

    expect(hostKeyDialog()).toMatchObject({
      open: true,
      host: 'h',
      port: 2222,
      mismatch: true,
    });
    expect(hostKeyDialog().fingerprint).toBeUndefined();
  });

  it('shows a toast and keeps dialog closed on other errors', async () => {
    const addToast = vi.fn();
    vi.spyOn(
      (await import('@/stores/toastStore')).useToastStore,
      'getState',
    ).mockReturnValue({
      toasts: [],
      addToast,
      removeToast: vi.fn(),
    });
    vi.mocked(invokeCreateSession).mockRejectedValueOnce(new Error('boom'));

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(profile);
    });

    expect(addToast).toHaveBeenCalledWith(
      '操作失败，请重试；详细错误信息已记录到日志。',
      'error',
    );
    expect(hostKeyDialog().open).toBe(false);
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      status: 'error', pendingConnection: false, profileId: profile.id,
      statusMessage: '操作失败，请重试；详细错误信息已记录到日志。',
    });
  });

  it('shows the original message for non-recoverable Other errors', async () => {
    const passwordProfile: ConnectionProfile = { ...profile, authMethod: 'password', password: 'secret' };
    const addToast = vi.fn();
    vi.spyOn(
      (await import('@/stores/toastStore')).useToastStore,
      'getState',
    ).mockReturnValue({
      toasts: [],
      addToast,
      removeToast: vi.fn(),
    });
    vi.mocked(invokeCreateSession).mockRejectedValueOnce({
      type: 'Other',
      payload: { message: 'authentication failed' },
    });

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(passwordProfile);
    });

    expect(addToast).toHaveBeenCalledWith(
      '身份验证失败，请检查用户名、密码或 SSH 密钥。',
      'error',
    );
    expect(hostKeyDialog().open).toBe(false);
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      status: 'error', pendingConnection: false, profileId: passwordProfile.id,
      statusMessage: '身份验证失败，请检查用户名、密码或 SSH 密钥。',
    });
  });

  it('prompts for replacement key on keychain key not found and retries', async () => {
    const keychainProfile: ConnectionProfile = {
      ...profile,
      authMethod: 'key',
      keychainKeyId: 'old-key',
    };
    const recoveredProfile: ConnectionProfile = {
      ...keychainProfile,
      keychainKeyId: 'new-key',
    };

    vi.mocked(invokeCreateSession)
      .mockRejectedValueOnce({
        type: 'Other',
        payload: { message: 'keychain key not found: old-key' },
      })
      .mockResolvedValueOnce(SUMMARY);
    vi.mocked(getMissingKeychainKeyTarget).mockReturnValueOnce('main');
    vi.mocked(promptForMissingKeychainKey).mockResolvedValueOnce(recoveredProfile);

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(keychainProfile);
    });

    expect(promptForMissingKeychainKey).toHaveBeenCalledWith(keychainProfile, 'main');
    expect(invokeCreateSession).toHaveBeenCalledTimes(2);
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      sessionId: 's1',
      profileId: 'p1',
    });
  });

  it.each([false, true])('cancels key recovery and preserves newer navigation: %s', async (navigateDuringPrompt) => {
    useAppStore.setState({ activeSection: 'sftp' });
    for (const sessionId of ['session-a', 'session-b']) {
      useTerminalStore.getState().addSession({ ...SUMMARY, sessionId });
    }
    useTerminalStore.getState().setActiveSession('session-a');
    const originalSessions = useTerminalStore.getState().sessions;
    const keychainProfile: ConnectionProfile = {
      ...profile,
      authMethod: 'key',
      keychainKeyId: 'old-key',
    };
    const originalToasts = useToastStore.getState().toasts;
    const actualKeyPrompt = await vi.importActual<typeof import('@/lib/connections/keychain-key-prompt')>(
      '@/lib/connections/keychain-key-prompt',
    );
    vi.mocked(promptForMissingKeychainKey).mockImplementation(actualKeyPrompt.promptForMissingKeychainKey);
    vi.mocked(invokeCreateSession).mockRejectedValueOnce({
      type: 'Other',
      payload: { message: 'keychain key not found: old-key' },
    });
    vi.mocked(getMissingKeychainKeyTarget).mockReturnValueOnce('main');

    const { result } = renderHook(() => useConnectSession());

    let opening!: Promise<void>;
    act(() => { opening = result.current.connect(keychainProfile); });
    await waitFor(() => expect(useKeychainKeyPromptStore.getState().pending).not.toBeNull());
    expect(useAppStore.getState().activeSection).toBe('terminal');
    if (navigateDuringPrompt) {
      act(() => {
        useTerminalStore.getState().setActiveSession('session-b');
        useAppStore.getState().setActiveSection('workbench');
      });
    }
    await act(async () => {
      useKeychainKeyPromptStore.getState().resolveKey(null);
      await opening;
    });

    expect(promptForMissingKeychainKey).toHaveBeenCalledWith(keychainProfile, 'main');
    expect(useToastStore.getState().toasts).toEqual(originalToasts);
    expect(useTerminalStore.getState().sessions).toEqual(originalSessions);
    expect(useTerminalStore.getState().activeSessionId).toBe(navigateDuringPrompt ? 'session-b' : 'session-a');
    expect(useAppStore.getState().activeSection).toBe(navigateDuringPrompt ? 'workbench' : 'sftp');
  });

  it('recovers a missing jump-host key and retries', async () => {
    const jumpProfile: ConnectionProfile = {
      ...profile,
      authMethod: 'password',
      password: 'target-pass',
      jumpHost: {
        host: 'jump',
        port: 22,
        username: 'ju',
        authMethod: 'key',
        keychainKeyId: 'old-jump-key',
      },
    };
    const recoveredProfile: ConnectionProfile = {
      ...jumpProfile,
      jumpHost: {
        ...jumpProfile.jumpHost!,
        keychainKeyId: 'new-jump-key',
      },
    };

    vi.mocked(invokeCreateSession)
      .mockRejectedValueOnce({
        type: 'Other',
        payload: { message: 'keychain key not found: old-jump-key' },
      })
      .mockResolvedValueOnce(SUMMARY);
    vi.mocked(getMissingKeychainKeyTarget).mockReturnValueOnce('jump');
    vi.mocked(promptForMissingKeychainKey).mockResolvedValueOnce(recoveredProfile);

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(jumpProfile);
    });

    expect(promptForMissingKeychainKey).toHaveBeenCalledWith(jumpProfile, 'jump');
    expect(invokeCreateSession).toHaveBeenCalledTimes(2);
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
  });

  it('closeDialog resets to the closed default', async () => {
    vi.mocked(invokeCreateSession).mockRejectedValueOnce({
      type: 'HostKeyUnknown',
      payload: { host: 'h', port: 22, fingerprint: 'fp' },
    });

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(profile);
    });
    expect(hostKeyDialog().open).toBe(true);

    act(() => {
      useHostKeyDialogStore.getState().closeDialog();
    });

    expect(hostKeyDialog()).toMatchObject({
      open: false,
      host: '',
      port: 22,
      mismatch: false,
    });
    expect(hostKeyDialog().onTrust).toBeInstanceOf(Function);
  });

  it('persists a password entered via the prompt after a successful connection', async () => {
    const passwordProfile: ConnectionProfile = {
      ...profile,
      authMethod: 'password',
    };
    vi.mocked(promptForMissingPassword).mockResolvedValueOnce({
      ...passwordProfile,
      password: 'entered-secret',
    });
    vi.mocked(invokeCreateSession).mockResolvedValueOnce(SUMMARY);

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(passwordProfile);
    });

    expect(invokeStoreProfilePassword).toHaveBeenCalledWith('p1', 'entered-secret');
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
  });

  it('does not persist a password the profile already had', async () => {
    const passwordProfile: ConnectionProfile = {
      ...profile,
      authMethod: 'password',
      password: 'saved-secret',
    };
    vi.mocked(invokeCreateSession).mockResolvedValueOnce(SUMMARY);

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(passwordProfile);
    });

    expect(invokeStoreProfilePassword).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
  });

  it('does not re-persist a password loaded from the profile keychain', async () => {
    const passwordProfile: ConnectionProfile = {
      ...profile,
      authMethod: 'password',
    };
    useProfileStore.setState({ profiles: [passwordProfile] });
    vi.mocked(invokeRetrieveProfilePassword).mockResolvedValueOnce('saved-secret');
    vi.mocked(invokeCreateSession).mockResolvedValueOnce(SUMMARY);

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(passwordProfile);
    });

    expect(invokeRetrieveProfilePassword).toHaveBeenCalledWith('p1');
    expect(invokeCreateSession).toHaveBeenCalledWith(expect.objectContaining({
      password: 'saved-secret',
    }), undefined, expect.any(Function));
    expect(invokeStoreProfilePassword).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
  });

  it('keeps the connection when persisting the prompted password fails', async () => {
    const passwordProfile: ConnectionProfile = {
      ...profile,
      authMethod: 'password',
    };
    vi.mocked(promptForMissingPassword).mockResolvedValueOnce({
      ...passwordProfile,
      password: 'entered-secret',
    });
    vi.mocked(invokeStoreProfilePassword).mockRejectedValueOnce(new Error('keyring unavailable'));
    vi.mocked(invokeCreateSession).mockResolvedValueOnce(SUMMARY);

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(passwordProfile);
    });

    expect(invokeStoreProfilePassword).toHaveBeenCalledWith('p1', 'entered-secret');
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
    expect(useAppStore.getState().activeSection).toBe('terminal');
  });

  it('connects auto-auth profiles without upfront password prompt and falls back only on PasswordRequired', async () => {
    const autoProfile: ConnectionProfile = {
      ...profile,
      authMethod: 'auto',
      syncSource: { kind: 'sshConfig', alias: 'abu-server' },
    };
    vi.mocked(invokeCreateSession)
      .mockRejectedValueOnce({
        type: 'PasswordRequired',
        payload: { host: 'h', port: 22, username: 'u' },
      })
      .mockResolvedValueOnce(SUMMARY);
    vi.mocked(promptForPasswordFallback).mockResolvedValueOnce({
      ...autoProfile,
      password: 'fallback-password',
    });

    const { result } = renderHook(() => useConnectSession());

    await act(async () => {
      await result.current.connect(autoProfile);
    });

    expect(invokeCreateSession).toHaveBeenNthCalledWith(1, expect.objectContaining({
      authMethod: 'auto',
      password: undefined,
    }), undefined, expect.any(Function));
    expect(promptForPasswordFallback).toHaveBeenCalledOnce();
    expect(invokeCreateSession).toHaveBeenNthCalledWith(2, expect.objectContaining({
      authMethod: 'auto',
      password: 'fallback-password',
    }), undefined, expect.any(Function));
    expect(invokeStoreProfilePassword).toHaveBeenCalledWith('p1', 'fallback-password');
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
  });

  it('deduplicates concurrent connect calls for the same profile while password prompt is pending', async () => {
    let resolvePrompt!: (resolved: ConnectionProfile) => void;
    vi.mocked(promptForMissingPassword).mockImplementationOnce(() =>
      new Promise<ConnectionProfile>((resolve) => {
        resolvePrompt = resolve;
      }),
    );
    vi.mocked(invokeCreateSession).mockResolvedValueOnce(SUMMARY);

    const { result } = renderHook(() => useConnectSession());
    let first!: Promise<void>;
    let second!: Promise<void>;

    act(() => {
      first = result.current.connect(profile);
      second = result.current.connect(profile);
    });

    await act(async () => {
      await second;
    });

    await waitFor(() => {
      expect(promptForMissingPassword).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      resolvePrompt(profile);
      await first;
    });

    expect(promptForMissingPassword).toHaveBeenCalledTimes(1);
    expect(invokeCreateSession).toHaveBeenCalledTimes(1);
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
  });

  it('opens the Focus terminal pane when opening a local terminal in Focus Mode and preserves Focus when cancelling a prompt entered mid-connect', async () => {
    const previousFocus = useAgentWorkspaceStore.getState();
    try {
      useAppStore.setState({ activeSection: 'terminal' });
      useAgentWorkspaceStore.setState({ enabled: true, activeLane: 'project', terminalOpen: false });
      vi.mocked(invokeCreateLocalSession).mockResolvedValueOnce({
        sessionId: 'local-focus-1',
        title: 'zsh',
        host: '',
        port: 0,
        username: '',
      });

      const { result } = renderHook(() => useConnectSession());
      await act(async () => {
        await result.current.openLocal();
      });

      expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
      expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(true);
      expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');

      // Opening a local terminal while Focus right pane is already open on Changes switches to Terminal.
      useAgentWorkspaceStore.setState({ enabled: true, activeLane: 'project', terminalOpen: true, rightPaneTab: 'changes' });
      vi.mocked(invokeCreateLocalSession).mockResolvedValueOnce({
        sessionId: 'local-focus-2',
        title: 'zsh',
        host: '',
        port: 0,
        username: '',
      });
      await act(async () => {
        await result.current.openLocal();
      });
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(true);
      expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');

      // Start connecting from Workbench, enter Focus Mode during password prompt, then cancel.
      useAgentWorkspaceStore.setState({ enabled: false, terminalOpen: true });
      useAppStore.setState({ activeSection: 'workbench' });
      let resolveKey!: (resolved: ConnectionProfile | null) => void;
      vi.mocked(invokeCreateSession).mockRejectedValueOnce({
        type: 'Other',
        payload: { message: 'keychain key not found: old-key' },
      });
      vi.mocked(getMissingKeychainKeyTarget).mockReturnValueOnce('main');
      vi.mocked(promptForMissingKeychainKey).mockImplementationOnce(
        () => new Promise<ConnectionProfile | null>((resolve) => {
          resolveKey = resolve;
        }),
      );

      let connecting!: Promise<void>;
      act(() => {
        connecting = result.current.connect(profile);
      });
      await waitFor(() => expect(promptForMissingKeychainKey).toHaveBeenCalled());

      act(() => {
        useAgentWorkspaceStore.setState({ enabled: true, activeLane: 'project', terminalOpen: false });
        useAppStore.setState({ activeSection: 'terminal' });
      });

      await act(async () => {
        resolveKey(null);
        await connecting;
      });

      expect(useAppStore.getState().activeSection).toBe('terminal');
      expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
    } finally {
      useAgentWorkspaceStore.setState(previousFocus);
    }
  });
});
