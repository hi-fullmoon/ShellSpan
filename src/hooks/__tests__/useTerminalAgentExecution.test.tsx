import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const invokeGetProfileSandbox = vi.fn().mockResolvedValue({ policy: null });
const invokeLocalSandboxStatus = vi.fn();
const isLocalAgentSandboxPreview = vi.fn().mockResolvedValue(false);

vi.mock('@/hooks/usePlatform', () => ({
  usePlatform: () => 'macos',
}));

vi.mock('@/lib/ipc/tauri', () => ({
  invokeGetProfileSandbox: (...args: unknown[]) => invokeGetProfileSandbox(...args),
  invokeLocalSandboxStatus: (...args: unknown[]) => invokeLocalSandboxStatus(...args),
  isLocalAgentSandboxPreview: (...args: unknown[]) => isLocalAgentSandboxPreview(...args),
  isTauriRuntime: () => true,
}));

import { useTerminalAgentExecution } from '../useTerminalAgentExecution';
import { useAgentPermissionStore } from '@/stores/agentPermissionStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';

const originalTerminalState = useTerminalStore.getState();
const originalAiSettings = useAiSettingsStore.getState();
const originalPermissionState = useAgentPermissionStore.getState();

afterEach(() => {
  vi.clearAllMocks();
  useTerminalStore.setState(originalTerminalState, true);
  useAiSettingsStore.setState(originalAiSettings, true);
  useAgentPermissionStore.setState(originalPermissionState, true);
});

describe('useTerminalAgentExecution', () => {
  it('ignores stale local sandbox status responses after the last local terminal closes', async () => {
    let resolveFirst!: (value: { supported: boolean; kind?: 'macNono' }) => void;
    invokeLocalSandboxStatus
      .mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValueOnce({ supported: false });

    useAiSettingsStore.setState({ agentSandboxEnabled: true });

    const firstSession: TerminalSession = {
      sessionId: 'local-1',
      title: 'Local',
      host: 'local',
      port: 0,
      username: 'user',
      status: 'connected',
    };
    useTerminalStore.setState({ sessions: [firstSession], activeSessionId: 'local-1' });

    const { result, rerender } = renderHook(
      ({ terminal }: { terminal: TerminalSession | undefined }) => useTerminalAgentExecution(terminal),
      { initialProps: { terminal: firstSession as TerminalSession | undefined } },
    );

    await waitFor(() => {
      expect(invokeLocalSandboxStatus).toHaveBeenCalledTimes(1);
      expect(result.current.sandboxChecking).toBe(true);
    });

    // Close the last local session while the first probe is still in-flight.
    act(() => {
      useTerminalStore.setState({ sessions: [], activeSessionId: null });
    });
    rerender({ terminal: undefined });

    // Resolve the stale first probe after the local terminal was removed.
    await act(async () => {
      resolveFirst({ supported: true, kind: 'macNono' });
      await Promise.resolve();
    });

    // Open a new local session and verify a fresh probe runs and its result wins.
    const secondSession: TerminalSession = {
      ...firstSession,
      sessionId: 'local-2',
    };
    act(() => {
      useTerminalStore.setState({ sessions: [secondSession], activeSessionId: 'local-2' });
    });
    rerender({ terminal: secondSession });

    await waitFor(() => {
      expect(invokeLocalSandboxStatus).toHaveBeenCalledTimes(2);
      expect(result.current.sandboxChecking).toBe(false);
    });
    expect(result.current.localSandboxKind).toBeUndefined();
  });

  it('defaults macOS local sandbox with visible PTY support to direct while respecting an explicit visible command choice', async () => {
    invokeLocalSandboxStatus.mockResolvedValue({
      supported: true,
      supportsVisiblePty: true,
      kind: 'macNono',
    });
    useAiSettingsStore.setState({
      agentSandboxEnabled: true,
      agentExecutionSurface: 'boundTerminal',
    });

    const session: TerminalSession = {
      sessionId: 'local-mac-sandbox',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'user',
      status: 'connected',
    };
    useTerminalStore.setState({ sessions: [session], activeSessionId: session.sessionId });

    const { result } = renderHook(() => useTerminalAgentExecution(session));

    await waitFor(() => {
      expect(result.current.sandboxChecking).toBe(false);
      expect(result.current.localSandboxSupportsVisiblePty).toBe(true);
    });
    expect(result.current.creationSurface).toBe('direct');
    expect(result.current.executionSurface).toBe('direct');

    act(() => {
      useAgentPermissionStore.getState().setExecutionSurface(session.sessionId, 'boundTerminal');
    });
    expect(result.current.creationSurface).toBe('boundTerminal');
    expect(result.current.executionSurface).toBe('boundTerminal');
  });

  it('allows opting out of local sandbox for a new session while preserving canToggleLocalSandbox', async () => {
    invokeLocalSandboxStatus.mockResolvedValue({
      supported: true,
      supportsVisiblePty: true,
      kind: 'macNono',
    });
    useAiSettingsStore.setState({
      agentSandboxEnabled: true,
      agentExecutionSurface: 'direct',
    });

    const session: TerminalSession = {
      sessionId: 'local-opt-out',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'user',
      status: 'connected',
    };
    useTerminalStore.setState({ sessions: [session], activeSessionId: session.sessionId });

    const { result, rerender } = renderHook(
      ({ optOut }: { optOut: boolean }) => useTerminalAgentExecution(session, { localSandboxOptOut: optOut }),
      { initialProps: { optOut: false } },
    );

    await waitFor(() => {
      expect(result.current.sandboxChecking).toBe(false);
      expect(result.current.localSandboxKind).toBe('macNono');
    });
    expect(result.current.canToggleLocalSandbox).toBe(true);
    expect(result.current.localSandbox).toBe(true);

    rerender({ optOut: true });
    expect(result.current.canToggleLocalSandbox).toBe(true);
    expect(result.current.localSandbox).toBe(false);
    expect(result.current.localSandboxKind).toBeUndefined();
    expect(result.current.creationSurface).toBe('direct');
  });

  it('falls back new sessions to direct when connected terminal integration is unavailable or degraded', () => {
    useAiSettingsStore.setState({ agentExecutionSurface: 'boundTerminal' });
    const baseSession: TerminalSession = {
      sessionId: 'ssh-unavailable',
      title: 'Remote',
      host: 'example.test',
      port: 22,
      username: 'root',
      status: 'connected',
      integrationState: 'initializing',
    };
    useTerminalStore.setState({ sessions: [baseSession], activeSessionId: baseSession.sessionId });

    const { result, rerender } = renderHook(
      ({ terminal }: { terminal: TerminalSession }) => useTerminalAgentExecution(terminal),
      { initialProps: { terminal: baseSession } },
    );

    expect(result.current.creationSurface).toBe('boundTerminal');
    expect(result.current.executionSurface).toBe('boundTerminal');

    const unavailableSession: TerminalSession = {
      ...baseSession,
      integrationState: 'unavailable',
      integrationReason: 'nativeStartupTimedOut',
    };
    rerender({ terminal: unavailableSession });
    expect(result.current.creationSurface).toBe('direct');
    expect(result.current.executionSurface).toBe('direct');

    const degradedSession: TerminalSession = {
      ...baseSession,
      integrationState: 'degraded',
      integrationReason: 'unsupportedShell',
    };
    rerender({ terminal: degradedSession });
    expect(result.current.creationSurface).toBe('direct');
    expect(result.current.executionSurface).toBe('direct');
  });

  it('retains local sandbox readiness for Focus Project localWorkspace even when only remote terminals exist', async () => {
    invokeLocalSandboxStatus.mockResolvedValue({
      supported: true,
      supportsVisiblePty: true,
      kind: 'macNono',
    });
    useAiSettingsStore.setState({ agentSandboxEnabled: true });

    const remoteSession: TerminalSession = {
      sessionId: 'ssh-only-1',
      title: 'Remote',
      host: '10.0.0.10',
      port: 22,
      username: 'root',
      status: 'connected',
    };
    useTerminalStore.setState({ sessions: [remoteSession], activeSessionId: remoteSession.sessionId });

    const { result } = renderHook(() => useTerminalAgentExecution(undefined, { localWorkspace: true }));

    await waitFor(() => {
      expect(result.current.sandboxChecking).toBe(false);
      expect(result.current.localSandbox).toBe(true);
      expect(result.current.localSandboxKind).toBe('macNono');
    });

    // Mutating terminal store with another remote session must not wipe the local workspace probe.
    act(() => {
      useTerminalStore.setState({
        sessions: [
          remoteSession,
          { ...remoteSession, sessionId: 'ssh-only-2', title: 'Remote 2' },
        ],
      });
    });

    expect(result.current.sandboxChecking).toBe(false);
    expect(result.current.localSandbox).toBe(true);
    expect(result.current.localSandboxKind).toBe('macNono');
  });

  it('probes remoteProfileId without enabling local sandbox and retains it across terminal store updates', async () => {
    invokeGetProfileSandbox.mockResolvedValueOnce({
      profileId: 'prof-remote-1',
      policy: { mode: 'workspaceWrite', workspace: '/srv/app' },
    });
    invokeLocalSandboxStatus.mockResolvedValue({
      supported: true,
      supportsVisiblePty: true,
      kind: 'macNono',
    });
    useAiSettingsStore.setState({ agentSandboxEnabled: true });

    const { result } = renderHook(() => useTerminalAgentExecution(undefined, {
      localWorkspace: false,
      remoteProfileId: 'prof-remote-1',
    }));

    await waitFor(() => {
      expect(result.current.sandboxChecking).toBe(false);
      expect(result.current.profileSandboxResolved).toBe(true);
      expect(result.current.profileSandbox).toBe(true);
    });
    expect(result.current.localSandbox).toBe(false);
    expect(result.current.canToggleLocalSandbox).toBe(false);

    // Unrelated terminal store updates must not evict the active remote project profile check.
    act(() => {
      useTerminalStore.setState({
        sessions: [
          {
            sessionId: 'ssh-other-1',
            title: 'Other',
            host: '10.0.0.99',
            port: 22,
            username: 'ops',
            status: 'connected',
          },
        ],
      });
    });

    expect(result.current.profileSandboxResolved).toBe(true);
    expect(result.current.profileSandbox).toBe(true);
  });
});
