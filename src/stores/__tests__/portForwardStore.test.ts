import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePortForwardStore } from '../portForwardStore';
import { useToastStore } from '../toastStore';
import { useProfileStore } from '../profileStore';
import type { ConnectionProfile, PortForwardRule, PortForwardRuntime } from '@/types';

const {
  invokeListPortForwards,
  invokeStartPortForward,
  invokeStopAllPortForwards,
  invokeStopPortForward,
  promptForPasswordFallback,
  persistPromptedPassword,
} = vi.hoisted(() => ({
  invokeListPortForwards: vi.fn().mockResolvedValue([]),
  invokeStartPortForward: vi.fn(),
  invokeStopAllPortForwards: vi.fn().mockResolvedValue([]),
  invokeStopPortForward: vi.fn(),
  promptForPasswordFallback: vi.fn(),
  persistPromptedPassword: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/ipc/tauri', () => ({
  buildRemoteConnectionRequest: (profile: ConnectionProfile) => ({
    host: profile.host,
    port: profile.port,
    username: profile.username,
    authMethod: profile.authMethod,
    password: profile.password,
  }),
  invokeListPortForwards,
  invokeStartPortForward,
  invokeStopAllPortForwards,
  invokeStopPortForward,
}));

vi.mock('@/lib/connections/password-prompt', () => ({
  isPasswordRequiredError: (error: unknown) => (
    typeof error === 'string'
      ? error.toLowerCase().startsWith('password authentication required for ')
      : error instanceof Error && error.message.toLowerCase().startsWith('password authentication required for ')
  ),
  promptForMissingPassword: vi.fn(async (profile: ConnectionProfile) => profile),
  promptForPasswordFallback,
  persistPromptedPassword,
}));

vi.mock('@/lib/connections/keychain-key-prompt', () => ({
  ensureKeychainKeyForProfile: vi.fn(async (profile: ConnectionProfile) => profile),
}));

const profile: ConnectionProfile = {
  id: 'profile-1',
  name: 'Production',
  host: 'prod.example.com',
  port: 22,
  username: 'alice',
  authMethod: 'password',
  password: 'secret',
  createdAt: 1,
  updatedAt: 1,
};

const rule: PortForwardRule = {
  id: 'rule-1',
  name: 'Database',
  kind: 'local',
  localPort: 15432,
  remoteHost: '127.0.0.1',
  remotePort: 5432,
  autoStart: true,
};

function runtime(
  operationId: string,
  status: PortForwardRuntime['status'],
): PortForwardRuntime {
  return {
    operationId,
    profileId: profile.id,
    configId: rule.id,
    name: rule.name,
    kind: rule.kind,
    mode: 'auto',
    status,
    bytesSent: 0,
    bytesReceived: 0,
  };
}

describe('portForwardStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invokeListPortForwards.mockResolvedValue([]);
    invokeStopAllPortForwards.mockResolvedValue([]);
    usePortForwardStore.setState({ runtimes: [], initialized: false });
    useToastStore.setState({ toasts: [] });
  });

  it('deduplicates auto starts and stops after the last owner closes', async () => {
    invokeStartPortForward.mockImplementation(async (request) => runtime(request.operationId, 'starting'));
    invokeStopPortForward.mockImplementation(async (operationId) => runtime(operationId, 'stopping'));

    await usePortForwardStore.getState().startRule(profile, rule, 'auto', 'terminal:one', true);
    await usePortForwardStore.getState().startRule(profile, rule, 'auto', 'sftp:two:remote', true);

    expect(invokeStartPortForward).toHaveBeenCalledTimes(1);
    expect(usePortForwardStore.getState().runtimes[0].ownerIds).toEqual([
      'terminal:one',
      'sftp:two:remote',
    ]);

    await usePortForwardStore.getState().stopOwner('terminal:one');
    expect(invokeStopPortForward).not.toHaveBeenCalled();

    await usePortForwardStore.getState().stopOwner('sftp:two:remote');
    expect(invokeStopPortForward).toHaveBeenCalledTimes(1);
    expect(usePortForwardStore.getState().runtimes[0].status).toBe('stopping');
  });

  it('turns an occupied local port into visible failed state', async () => {
    invokeStartPortForward.mockRejectedValue(
      new Error('local port 127.0.0.1:15432 is already in use or unavailable'),
    );

    const result = await usePortForwardStore
      .getState()
      .startRule(profile, rule, 'manual', undefined, true);

    expect(result).toMatchObject({
      status: 'failed',
      errorCategory: 'portInUse',
      lastError: expect.stringContaining('already in use'),
    });
  });

  it('hydrates backend lifecycle history while preserving frontend owners', async () => {
    usePortForwardStore.setState({
      runtimes: [{ ...runtime('op-1', 'starting'), ownerIds: ['terminal:one'] }],
    });
    invokeListPortForwards.mockResolvedValue([{ ...runtime('op-1', 'running'), startedAt: 10 }]);

    await usePortForwardStore.getState().hydrate();

    expect(usePortForwardStore.getState().runtimes[0]).toMatchObject({
      status: 'running',
      ownerIds: ['terminal:one'],
      startedAt: 10,
    });
  });

  it('stops a forward whose only owner closes while native startup is in flight', async () => {
    let resolveStart!: (value: PortForwardRuntime) => void;
    invokeStartPortForward.mockImplementationOnce((request) => new Promise((resolve) => {
      resolveStart = (value) => resolve(value);
      expect(request.profileId).toBe(profile.id);
    }));
    invokeStopPortForward.mockImplementation(async (operationId) => runtime(operationId, 'stopping'));

    const starting = usePortForwardStore
      .getState()
      .startRule(profile, rule, 'auto', 'terminal:short-lived', true);
    await vi.waitFor(() => expect(invokeStartPortForward).toHaveBeenCalledTimes(1));
    const operationId = usePortForwardStore.getState().runtimes[0].operationId;

    await usePortForwardStore.getState().stopOwner('terminal:short-lived');
    resolveStart(runtime(operationId, 'starting'));
    await starting;

    expect(invokeStopPortForward).toHaveBeenCalledWith(operationId);
    expect(usePortForwardStore.getState().runtimes[0]).toMatchObject({
      status: 'stopping',
      ownerIds: [],
    });
  });

  it('waits for a stopping listener before starting the same rule again', async () => {
    usePortForwardStore.setState({
      runtimes: [{ ...runtime('op-old', 'stopping'), ownerIds: [] }],
    });
    invokeStartPortForward.mockImplementation(async (request) => runtime(request.operationId, 'starting'));

    const starting = usePortForwardStore
      .getState()
      .startRule(profile, rule, 'auto', 'sftp:new:remote:summary', true);
    await Promise.resolve();
    expect(invokeStartPortForward).not.toHaveBeenCalled();

    usePortForwardStore.getState().applyRuntime(runtime('op-old', 'stopped'));
    await starting;

    expect(invokeStartPortForward).toHaveBeenCalledTimes(1);
    expect(usePortForwardStore.getState().runtimes[0].ownerIds).toContain(
      'sftp:new:remote:summary',
    );
  });

  it('surfaces an error toast once when a started forward fails asynchronously', async () => {
    invokeStartPortForward.mockImplementation(async (request) => runtime(request.operationId, 'starting'));

    const started = await usePortForwardStore
      .getState()
      .startRule(profile, rule, 'manual', 'terminal:one', true);
    expect(started).toBeDefined();

    const failedRuntime: PortForwardRuntime = {
      ...runtime(started!.operationId, 'failed'),
      mode: 'manual',
      lastError: 'SSH authentication failed',
      errorCategory: 'authentication',
    };
    usePortForwardStore.getState().applyRuntime(failedRuntime);
    usePortForwardStore.getState().applyRuntime(failedRuntime);

    expect(usePortForwardStore.getState().runtimes[0]).toMatchObject({
      operationId: started!.operationId,
      status: 'failed',
      lastError: 'SSH authentication failed',
    });
    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(useToastStore.getState().toasts[0]).toMatchObject({
      variant: 'error',
      message: 'SSH authentication failed',
    });
  });

  it('prompts for fallback password on async PasswordRequired failure for auto auth and persists on running', async () => {
    const autoProfile: ConnectionProfile = {
      ...profile,
      authMethod: 'auto',
      password: undefined,
    };
    vi.spyOn(useProfileStore.getState(), 'ensurePassword').mockResolvedValue(autoProfile);
    promptForPasswordFallback.mockResolvedValue({ ...autoProfile, password: 'entered-password' });
    invokeStartPortForward.mockImplementation(async (request) => ({
      ...runtime(request.operationId, 'starting'),
      mode: 'manual',
    }));

    const first = await usePortForwardStore
      .getState()
      .startRule(autoProfile, rule, 'manual', 'terminal:one');
    expect(first).toBeDefined();

    usePortForwardStore.getState().applyRuntime({
      ...runtime(first!.operationId, 'failed'),
      mode: 'manual',
      lastError: 'password authentication required for alice@prod.example.com:22',
      errorCategory: 'authentication',
    });

    await vi.waitFor(() => expect(invokeStartPortForward).toHaveBeenCalledTimes(2));
    expect(promptForPasswordFallback).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(invokeStartPortForward.mock.calls[1]?.[0].connection.password).toBe('entered-password');

    const retriedOperationId = invokeStartPortForward.mock.calls[1]?.[0].operationId as string;
    usePortForwardStore.getState().applyRuntime({
      ...runtime(retriedOperationId, 'running'),
      mode: 'manual',
      startedAt: 42,
    });

    expect(persistPromptedPassword).toHaveBeenCalledWith(
      autoProfile,
      expect.objectContaining({ password: 'entered-password' }),
    );
  });

  it('ignores a stale starting response after an earlier running event arrived', async () => {
    let resolveStart!: (value: PortForwardRuntime) => void;
    let capturedOpId = '';
    invokeStartPortForward.mockImplementationOnce((request) => new Promise((resolve) => {
      capturedOpId = request.operationId;
      resolveStart = resolve;
    }));

    const starting = usePortForwardStore
      .getState()
      .startRule(profile, rule, 'manual', 'terminal:one', true);
    await vi.waitFor(() => expect(capturedOpId).not.toBe(''));

    usePortForwardStore.getState().applyRuntime({
      ...runtime(capturedOpId, 'running'),
      mode: 'manual',
      startedAt: 99,
    });
    resolveStart({ ...runtime(capturedOpId, 'starting'), mode: 'manual' });
    await starting;

    expect(usePortForwardStore.getState().runtimes[0]).toMatchObject({
      operationId: capturedOpId,
      status: 'running',
      startedAt: 99,
    });
  });

  it('retries a failed temporary runtime that is not saved in profile.portForwards', async () => {
    useProfileStore.setState({ profiles: [{ ...profile, portForwards: [] }], initialized: true });
    invokeStartPortForward.mockImplementation(async (request) => ({
      operationId: request.operationId,
      profileId: request.profileId,
      configId: request.forward.id,
      name: request.forward.name,
      kind: request.forward.kind,
      localPort: request.forward.localPort,
      remoteHost: request.forward.remoteHost,
      remotePort: request.forward.remotePort,
      mode: request.mode,
      status: 'starting',
      bytesSent: 0,
      bytesReceived: 0,
    }));
    usePortForwardStore.setState({
      runtimes: [
        {
          operationId: 'op-temp-failed',
          profileId: profile.id,
          configId: 'detected-port:18080',
          name: 'Port 18080',
          kind: 'local',
          mode: 'manual',
          status: 'failed',
          bytesSent: 0,
          bytesReceived: 0,
          lastError: 'local port 127.0.0.1:18080 is already in use',
          errorCategory: 'portInUse',
          ownerIds: [],
        },
      ],
    });

    await usePortForwardStore.getState().retry('op-temp-failed');

    expect(invokeStartPortForward).toHaveBeenCalledTimes(1);
    expect(invokeStartPortForward).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: profile.id,
        mode: 'manual',
        forward: expect.objectContaining({
          id: 'detected-port:18080',
          name: 'Port 18080',
          kind: 'local',
          localPort: 18080,
          remoteHost: '127.0.0.1',
          remotePort: 18080,
        }),
      }),
    );
  });
});
