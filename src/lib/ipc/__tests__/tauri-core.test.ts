import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());
const loggerDebugMock = vi.hoisted(() => vi.fn());
const loggerErrorMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    debug: loggerDebugMock,
    info: vi.fn(),
    error: loggerErrorMock,
    warn: vi.fn(),
  }),
}));

import {
  buildRemoteConnectionRequest,
  buildSessionCreateRequest,
  decodePreviewIpcResponse,
  invokeAgentTerminalLeaseReady,
  invokeCancelRemoteFileRead,
  invokeCleanupStorage,
  invokeCreateAgentRuntimeSession,
  invokeCreateLocalSession,
  invokeGetAiRouteApiKey,
  invokeGetStorageOverview,
  invokeGetTerminalBrokerSnapshot,
  invokeListKeyCredentials,
  invokeListLogFiles,
  invokeListRemoteDirectory,
  invokeOpenRemoteFile,
  invokeReadLogFile,
  invokeRespondTerminalPromptOrigin,
  invokeRevealPath,
  invokePreflightConnection,
  invokePreviewRemoteFile,
  invokeStoreKeyCredential,
  invokeTakeoverAgentTerminal,
  invokeTrustHost,
  invokeWriteSessionBytes,
} from '@/lib/ipc/tauri';
import type { ConnectionProfile } from '@/types';

beforeEach(() => {
  invokeMock.mockReset();
  loggerDebugMock.mockReset();
  loggerErrorMock.mockReset();
});

describe('log file reads', () => {
  it('does not write successful log reads back into the log', async () => {
    invokeMock.mockResolvedValueOnce([]).mockResolvedValueOnce('existing entry');

    await expect(invokeListLogFiles()).resolves.toEqual([]);
    await expect(invokeReadLogFile('frontend.log')).resolves.toBe('existing entry');

    expect(invokeMock).toHaveBeenNthCalledWith(1, 'list_log_files', undefined);
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'read_log_file', {
      name: 'frontend.log',
    });
    expect(loggerDebugMock).not.toHaveBeenCalled();
  });

  it('still records a failed log read', async () => {
    const failure = new Error('file unavailable');
    invokeMock.mockRejectedValueOnce(failure);

    await expect(invokeReadLogFile('frontend.log')).rejects.toBe(failure);

    expect(loggerDebugMock).not.toHaveBeenCalled();
    expect(loggerErrorMock).toHaveBeenCalledOnce();
  });
});

describe('storage maintenance IPC logging', () => {
  it('does not write lifecycle debug logs when inspecting storage overview or clearing logs', async () => {
    const tauriWindow = window as Window & { __TAURI_INTERNALS__?: Record<string, unknown> };
    const hadInternals = '__TAURI_INTERNALS__' in tauriWindow;
    const prevInternals = tauriWindow.__TAURI_INTERNALS__;
    tauriWindow.__TAURI_INTERNALS__ = {};

    try {
      const overview = {
        dataDir: '/tmp/.shellspan-dev',
        totalBytes: 1024,
        reclaimableBytes: 256,
        categories: [],
        aiSessionsBytes: 0,
        aiSessionsCount: 0,
        aiArchivedSessionsCount: 0,
        coreDataBytes: 0,
      };
      const report = {
        freedBytes: 256,
        removedCount: 1,
        skippedCount: 0,
        failedCount: 0,
        results: [],
      };
      invokeMock.mockResolvedValueOnce(overview).mockResolvedValueOnce(report);

      await expect(invokeGetStorageOverview()).resolves.toEqual(overview);
      await expect(invokeCleanupStorage(['logs'])).resolves.toEqual(report);

      expect(invokeMock).toHaveBeenNthCalledWith(1, 'storage_get_overview', undefined);
      expect(invokeMock).toHaveBeenNthCalledWith(2, 'storage_cleanup', { categories: ['logs'] });
      expect(loggerDebugMock).not.toHaveBeenCalled();
      expect(loggerErrorMock).not.toHaveBeenCalled();
    } finally {
      if (hadInternals) {
        tauriWindow.__TAURI_INTERNALS__ = prevInternals;
      } else {
        delete tauriWindow.__TAURI_INTERNALS__;
      }
    }
  });

  it('keeps lifecycle debug logs for non-log storage cleanup and records overview failures', async () => {
    const tauriWindow = window as Window & { __TAURI_INTERNALS__?: Record<string, unknown> };
    const hadInternals = '__TAURI_INTERNALS__' in tauriWindow;
    const prevInternals = tauriWindow.__TAURI_INTERNALS__;
    tauriWindow.__TAURI_INTERNALS__ = {};

    try {
      const report = {
        freedBytes: 128,
        removedCount: 1,
        skippedCount: 0,
        failedCount: 0,
        results: [],
      };
      const failure = new Error('scan failed');
      invokeMock.mockResolvedValueOnce(report).mockRejectedValueOnce(failure);

      await expect(invokeCleanupStorage(['remoteOpenCache'])).resolves.toEqual(report);
      expect(loggerDebugMock).toHaveBeenCalledTimes(2);

      loggerDebugMock.mockReset();
      await expect(invokeGetStorageOverview()).rejects.toBe(failure);
      expect(loggerDebugMock).not.toHaveBeenCalled();
      expect(loggerErrorMock).toHaveBeenCalledOnce();
    } finally {
      if (hadInternals) {
        tauriWindow.__TAURI_INTERNALS__ = prevInternals;
      } else {
        delete tauriWindow.__TAURI_INTERNALS__;
      }
    }
  });
});

it('passes a local path unchanged to the reveal command', async () => {
  invokeMock.mockResolvedValue(undefined);
  const path = 'C:\\Users\\tester\\a,b & c.html';
  await invokeRevealPath(path);
  expect(invokeMock).toHaveBeenCalledWith('reveal_path', { path });
});

it('replies with the bound numeric display observation and explicit pending-wrap flag without logging it', async () => {
  invokeMock.mockResolvedValue(undefined);
  const request = {sessionId:'ui',terminalSessionId:'terminal',terminalGeneration:2,requestId:'request',requestIndex:3,timeoutMs:1000,
    geometry:{columns:40,rows:30,cursorX:39,cursorY:4}};
  await invokeRespondTerminalPromptOrigin(request, {...request.geometry,requestId:3,cellWidths:[1,2,1],wrapPending:true});
  expect(invokeMock).toHaveBeenCalledExactlyOnceWith('respond_terminal_prompt_origin', {
    response:{request,cellWidths:[1,2,1],wrapPending:true},
  });
  expect(loggerDebugMock).not.toHaveBeenCalled();expect(loggerErrorMock).not.toHaveBeenCalled();
});

describe('AI route credentials', () => {
  it('requests a saved API key by route id', async () => {
    invokeMock.mockResolvedValue('stored-secret');
    await expect(invokeGetAiRouteApiKey('route-kimi')).resolves.toBe('stored-secret');
    expect(invokeMock).toHaveBeenCalledWith('ai_get_route_api_key', { routeId: 'route-kimi' });
  });
});

describe('remote directory supersession', () => {
  const request = {
    host: 'server.example.com',
    port: 22,
    username: 'root',
    authMethod: 'password' as const,
    requestKey: 'epoch:pane:remote',
    requestId: 2,
  };

  it('does not log an expected stale directory request as an IPC failure', async () => {
    const superseded = { type: 'Other', payload: { message: 'remote directory request superseded' } };
    invokeMock.mockRejectedValueOnce(superseded);
    await expect(invokeListRemoteDirectory(request)).rejects.toBe(superseded);
    expect(loggerErrorMock).not.toHaveBeenCalled();
  });

  it('continues to log real directory failures', async () => {
    const failure = { type: 'Other', payload: { message: 'permission denied' } };
    invokeMock.mockRejectedValueOnce(failure);
    await expect(invokeListRemoteDirectory(request)).rejects.toBe(failure);
    expect(loggerErrorMock).toHaveBeenCalledOnce();
  });
});

describe('remote file read cancellation', () => {
  const request = {
    host: 'server.example.com',
    port: 22,
    username: 'root',
    authMethod: 'password' as const,
    path: '/var/log/large.log',
    operationId: 'remote-preview-test',
  };

  it('does not log an expected open or preview cancellation as an IPC failure', async () => {
    const cancelled = { type: 'Other', payload: { message: 'remote file read cancelled' } };
    invokeMock.mockRejectedValue(cancelled);
    await expect(invokeOpenRemoteFile(request)).rejects.toBe(cancelled);
    await expect(invokePreviewRemoteFile(request)).rejects.toBe(cancelled);
    expect(loggerErrorMock).not.toHaveBeenCalled();
  });

  it('keeps real remote file read failures visible and sends idempotent cancellation', async () => {
    const failure = { type: 'Other', payload: { message: 'permission denied' } };
    invokeMock.mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);
    await expect(invokePreviewRemoteFile(request)).rejects.toBe(failure);
    await invokeCancelRemoteFileRead(request.operationId);
    expect(loggerErrorMock).toHaveBeenCalledOnce();
    expect(invokeMock).toHaveBeenLastCalledWith('cancel_remote_file_read', {
      operationId: request.operationId,
    });
  });
});

describe('keychain kind serialization', () => {
  it('sends keyFile as lowercase keyfile to the backend', async () => {
    invokeMock.mockResolvedValue(undefined);
    await invokeStoreKeyCredential({
      id: 'key-1', label: 'My Key', kind: 'keyFile', privateKey: 'private-key-data',
    });
    expect(invokeMock).toHaveBeenCalledWith('store_key_credential', {
      request: { id: 'key-1', label: 'My Key', kind: 'keyfile', privateKey: 'private-key-data' },
    });
  });

  it('maps lowercase keyfile from the backend to keyFile', async () => {
    invokeMock.mockResolvedValue([
      { id: 'key-1', label: 'My Key', keyType: 'rsa', kind: 'keyfile', service: 'com.shellspan.key' },
    ]);
    const result = await invokeListKeyCredentials();
    expect(result[0].kind).toBe('keyFile');
  });
});

describe('host key trust serialization', () => {
  it('binds trust to the fingerprint shown by the confirmation prompt', async () => {
    invokeMock.mockResolvedValue(undefined);
    await invokeTrustHost('server.example.com', 2222, 'ED25519 SHA256:confirmed');
    expect(invokeMock).toHaveBeenCalledWith('trust_host', {
      request: {
        host: 'server.example.com', port: 2222, expectedFingerprint: 'ED25519 SHA256:confirmed',
      },
    });
  });
});

describe('Agent Session execution surface serialization', () => {
  it('passes the frozen execution surface through the IPC request unchanged', async () => {
    invokeMock.mockResolvedValue({});
    const request = {
      sessionId: 'agent-visible',
      taskId: 'task-visible',
      goal: 'Show command execution',
      permissionMode: 'requestApproval' as const,
      executionSurface: 'boundTerminal' as const,
    };
    await invokeCreateAgentRuntimeSession(request);
    expect(invokeMock).toHaveBeenCalledWith('agent_runtime_create_session', { request });
  });
});

describe('Agent terminal lease control serialization', () => {
  const input = { sessionId: 'terminal-1', agentSessionId: 'agent-1', operationId: 'operation-1' };

  it('binds ready and takeover commands to the same operation identity', async () => {
    invokeMock.mockResolvedValue(true);
    await expect(invokeAgentTerminalLeaseReady(input)).resolves.toBe(true);
    await expect(invokeTakeoverAgentTerminal(input)).resolves.toBe(true);
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'agent_runtime_terminal_lease_ready', { input });
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'agent_runtime_takeover_terminal', { input });
  });
});

describe('terminal binary input serialization', () => {
  it('preserves byte values instead of UTF-8 encoding the binary string', async () => {
    invokeMock.mockResolvedValue(undefined);

    await invokeWriteSessionBytes('terminal-1', new Uint8Array([0x1b, 0x5b, 0x80, 0xff]));

    expect(invokeMock).toHaveBeenCalledWith('write_session_bytes', {
      sessionId: 'terminal-1',
      bytes: [0x1b, 0x5b, 0x80, 0xff],
    });
  });
});

describe('connection request serialization', () => {
  const passwordProfile: ConnectionProfile = {
    id: 'p1',
    name: 'Server',
    host: 'h',
    port: 22,
    username: 'u',
    authMethod: 'password',
    password: 'secret',
    keychainKeyId: 'password-key',
    jumpHost: {
      host: 'jump',
      port: 22,
      username: 'ju',
      authMethod: 'password',
      password: 'jump-secret',
      keychainKeyId: 'jump-password-key',
    },
    createdAt: 0,
    updatedAt: 0,
  };

  it('omits keychain ids for password-authenticated session requests', () => {
    const request = buildSessionCreateRequest(passwordProfile, 120, 30);
    expect(request.keychainKeyId).toBeUndefined();
    expect(request.jumpHost?.keychainKeyId).toBeUndefined();
    expect(request.password).toBe('secret');
  });

  it('omits keychain ids for password-authenticated remote requests', () => {
    const request = buildRemoteConnectionRequest(passwordProfile);
    expect(request.keychainKeyId).toBeUndefined();
    expect(request.jumpHost?.keychainKeyId).toBeUndefined();
    expect(request.password).toBe('secret');
  });

  it('keeps keychain ids for key-authenticated requests', () => {
    const keyProfile: ConnectionProfile = {
      ...passwordProfile,
      authMethod: 'key',
      password: undefined,
      keychainKeyId: 'key-1',
      jumpHost: {
        ...passwordProfile.jumpHost!,
        authMethod: 'key',
        password: undefined,
        keychainKeyId: 'jump-key-1',
      },
    };
    const request = buildSessionCreateRequest(keyProfile, 120, 30);
    expect(request.keychainKeyId).toBe('key-1');
    expect(request.jumpHost?.keychainKeyId).toBe('jump-key-1');
  });

  it('carries only the ephemeral predecessor transport during reconnect', async () => {
    const request = buildSessionCreateRequest(passwordProfile, 100, 40, 'transport-before-reconnect');
    expect(request.replacesSessionId).toBe('transport-before-reconnect');
    invokeMock.mockResolvedValue({
      sessionId: 'transport-after-reconnect',
      title: 'Local',
      host: 'local',
      port: 0,
      username: 'tester',
      terminalSessionId: 'terminal-stable',
      terminalGeneration: 2,
    });
    await invokeCreateLocalSession(100, 40, 'transport-before-reconnect');
    expect(invokeMock).toHaveBeenCalledWith('create_local_session', {
      cols: 100, rows: 40, replacesSessionId: 'transport-before-reconnect',
      nativeInputProtocol: 'shellspan.native-input',
    });
  });

  it('exposes broker rollout and counters through a read-only IPC command', async () => {
    invokeMock.mockResolvedValue({
      rollout: {
        name: 'terminal_broker', enabled: false, defaultEnabled: false, source: 'default',
        persisted: false, mode: 'cooperative',
        rollback: 'disableDependentFlagsThenCloseBrokerGenerations',
      },
      remoteBoundTerminalRollout: {
        name: 'terminal_remote_bound_terminal', enabled: true, requested: true,
        defaultEnabled: true, prerequisiteSatisfied: true, source: 'environment',
        persisted: false, rollback: 'releaseAgentLeasesAndMarkIncompleteCommandsUncertain',
      },
      counters: {
        integrationReady: 3, lifecycleMatched: 12, uncertainty: 1, timeout: 2, takeover: 1,
        truncation: 1, backpressure: 1, transportLatencySamples: 8,
        transportLatencyTotalMicros: 80, transportLatencyMaxMicros: 20,
      },
    });
    const snapshot = await invokeGetTerminalBrokerSnapshot('transport-1');
    expect(snapshot.rollout.enabled).toBe(false);
    expect(snapshot.remoteBoundTerminalRollout).toEqual(expect.objectContaining({
      name: 'terminal_remote_bound_terminal', enabled: true, persisted: false,
    }));
    expect(snapshot.counters).toEqual(expect.objectContaining({
      integrationReady: 3, transportLatencySamples: 8,
    }));
    expect(invokeMock).toHaveBeenCalledWith('get_terminal_broker_snapshot', {
      sessionId: 'transport-1',
    });
  });

  it('wraps connection preflight fields for the native command', async () => {
    invokeMock.mockResolvedValue({
      operationId: 'connection-preflight-test', status: 'passed', checkedAt: 1, steps: [],
    });
    await invokePreflightConnection({
      operationId: 'connection-preflight-test',
      host: 'server.example.com',
      port: 22,
      username: 'root',
      authMethod: 'password',
      password: 'secret',
    });
    expect(invokeMock).toHaveBeenCalledWith('preflight_connection', {
      request: {
        operationId: 'connection-preflight-test',
        host: 'server.example.com',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret',
      },
    });
  });

  it('decodes raw binary IPC preview frames for binary, utf8, and none encodings', () => {
    const buildFrame = (meta: Record<string, unknown>, payload: Uint8Array): ArrayBuffer => {
      const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
      const frame = new Uint8Array(4 + metaBytes.length + payload.length);
      new DataView(frame.buffer).setUint32(0, metaBytes.length, false);
      frame.set(metaBytes, 4);
      frame.set(payload, 4 + metaBytes.length);
      return frame.buffer;
    };

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const binaryDecoded = decodePreviewIpcResponse(
      buildFrame(
        {
          path: '/srv/logo.png',
          name: 'logo.png',
          size: 4,
          isText: false,
          contentEncoding: 'binary',
          truncated: false,
        },
        pngBytes,
      ),
    );
    expect(binaryDecoded.contentEncoding).toBe('binary');
    expect(binaryDecoded.content).toBe('');
    expect(binaryDecoded.contentBytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(binaryDecoded.contentBytes!)).toEqual([0x89, 0x50, 0x4e, 0x47]);

    const utf8Decoded = decodePreviewIpcResponse(
      buildFrame(
        {
          path: '/etc/hosts',
          name: 'hosts',
          size: 10,
          isText: true,
          contentEncoding: 'utf8',
          truncated: false,
        },
        new TextEncoder().encode('127.0.0.1\n'),
      ),
    );
    expect(utf8Decoded.contentEncoding).toBe('utf8');
    expect(utf8Decoded.content).toBe('127.0.0.1\n');
    expect(utf8Decoded.contentBytes).toBeUndefined();

    const noneDecoded = decodePreviewIpcResponse(
      buildFrame(
        {
          path: '/srv/huge.mp4',
          name: 'huge.mp4',
          size: 50_000_000,
          isText: false,
          contentEncoding: 'none',
          truncated: true,
        },
        new Uint8Array(0),
      ),
    );
    expect(noneDecoded.contentEncoding).toBe('none');
    expect(noneDecoded.content).toBe('');
    expect(noneDecoded.truncated).toBe(true);
  });
});
