import { describe, expect, it, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { enableRealCanvas } from '@/tests/real-canvas';
import { render, act, cleanup as cleanupReact } from '@testing-library/react';
import {
  createAgentTerminalLeaseCoordinator,
  TAKEOVER_CONFIRMATION_TIMEOUT_MS,
  TerminalControllerLayer,
} from '../terminal-controller-layer';
import { terminalRegistry } from '../registry/terminal-registry';
import { agentTerminalLeaseState } from '../agent-terminal-lease-state';
import { useTerminalStore } from '@/stores/terminalStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useAppStore } from '@/stores/appStore';
import { t } from '@/locales';
import type { Event } from '@tauri-apps/api/event';
import type {
  AgentSessionEvent,
  AgentSessionSnapshot,
  AgentTerminalLeaseEvent,
} from '@/types/agent-session';
import type { SessionPtyInfo, TerminalIntegrationStateEvent } from '@/types';
import {
  invokeGetAgentRuntimeSession,
  invokeAgentTerminalLeaseReady,
  invokeGetTerminalBrokerSnapshot,
  invokeInterruptAgentRuntime,
  invokeTakeoverAgentTerminal,
  listenToAgentRuntimeSession,
  listenToAgentTerminalLease,
  listenToTerminalIntegrationState,
} from '@/lib/ipc/tauri';

let leaseListener: ((event: Event<AgentTerminalLeaseEvent>) => void) | undefined;
let sessionListener: ((event: Event<AgentSessionEvent>) => void) | undefined;
let integrationListener: ((event: Event<TerminalIntegrationStateEvent>) => void) | undefined;

class RO {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = (globalThis.ResizeObserver ?? RO) as typeof ResizeObserver;

vi.mock('@/lib/ipc/tauri', () => ({
  invokeGetSessionStatus: vi.fn().mockResolvedValue({
    sessionId: 's1',
    status: 'connected',
    message: 'ready',
  }),
  invokeMarkSessionReady: vi.fn().mockResolvedValue(undefined),
  invokeGetTerminalBrokerSnapshot: vi.fn().mockResolvedValue({
    rollout: { enabled: false },
  }),
  invokeSetSessionOutputPaused: vi.fn().mockResolvedValue(undefined),
  invokeWriteSession: vi.fn().mockResolvedValue(undefined),
  invokeResizeSession: vi.fn().mockResolvedValue(undefined),
  listenToSshData: vi.fn().mockResolvedValue(() => {}),
  listenToSshStatus: vi.fn().mockResolvedValue(() => {}),
  listenToSshClosed: vi.fn().mockResolvedValue(() => {}),
  invokeAgentTerminalLeaseReady: vi.fn().mockResolvedValue(true),
  invokeGetAgentRuntimeSession: vi.fn().mockResolvedValue({
    header: { executionSurface: 'direct' },
  }),
  invokeInterruptAgentRuntime: vi.fn().mockResolvedValue(undefined),
  invokeTakeoverAgentTerminal: vi.fn().mockResolvedValue(true),
  listenToAgentRuntimeSession: vi.fn().mockImplementation(async (listener) => {
    sessionListener = listener;
    return () => {
      if (sessionListener === listener) sessionListener = undefined;
    };
  }),
  listenToAgentTerminalLease: vi.fn().mockImplementation(async (listener) => {
    leaseListener = listener;
    return () => {
      if (leaseListener === listener) leaseListener = undefined;
    };
  }),
  listenToTerminalIntegrationState: vi.fn().mockImplementation(async (listener) => {
    integrationListener = listener;
    return () => {
      if (integrationListener === listener) integrationListener = undefined;
    };
  }),
}));

const mockReconnectSession = vi.fn().mockResolvedValue(undefined);
vi.mock('@/hooks/useReconnectSession', () => ({
  useReconnectSession: () => mockReconnectSession,
}));

const initialState = useTerminalStore.getState();
beforeAll(enableRealCanvas);
const terminalHosts = new Set<HTMLElement>();

function attachTerminal(id: string): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  terminalHosts.add(host);
  terminalRegistry.get(id)!.attach(host);
}

function addSession(id: string): void {
  useTerminalStore.getState().addSession({
    sessionId: id,
    title: id,
    host: 'h',
    port: 22,
    username: 'u',
  });
}

function seedController(id = 's1') {
  return terminalRegistry.create(
    id,
    vi.fn(),
    vi.fn(),
    () => 'connected',
    vi.fn(),
  );
}

function leaseEvent(
  operationId: string,
  state: AgentTerminalLeaseEvent['state'] = 'acquired',
  overrides: Partial<AgentTerminalLeaseEvent> = {},
): Event<AgentTerminalLeaseEvent> {
  return {
    payload: {
      sessionId: 's1',
      agentSessionId: 'agent-1',
      taskId: 'task-1',
      operationId,
      acquiredAtUnixMs: 1,
      state,
      ...(state === 'released' ? { reason: 'completed' as const } : {}),
      ...overrides,
    },
  } as Event<AgentTerminalLeaseEvent>;
}

function turnEvent(type: 'turn/start' | 'turn/end', turnId = 'turn-1'): AgentSessionEvent {
  return {
    version: 5,
    sessionId: 'agent-1',
    seq: type === 'turn/start' ? 1 : 2,
    timeUnixMs: 1,
    turnId,
    type,
    ...(type === 'turn/end' ? { data: { reason: 'completed' } } : {}),
  } as AgentSessionEvent;
}

describe('TerminalControllerLayer', () => {
  beforeEach(() => {
    cleanupReact();
    terminalRegistry.disposeAll();
    vi.clearAllMocks();
    vi.mocked(invokeAgentTerminalLeaseReady).mockResolvedValue(true);
    vi.mocked(invokeGetAgentRuntimeSession).mockResolvedValue({
      header: { executionSurface: 'direct' },
    } as AgentSessionSnapshot);
    vi.mocked(invokeInterruptAgentRuntime).mockResolvedValue({} as AgentSessionSnapshot);
    vi.mocked(invokeTakeoverAgentTerminal).mockResolvedValue(true);
    vi.mocked(invokeGetTerminalBrokerSnapshot).mockResolvedValue({
      rollout: { enabled: false },
    } as Awaited<ReturnType<typeof invokeGetTerminalBrokerSnapshot>>);
    vi.mocked(listenToAgentRuntimeSession).mockImplementation(async (listener) => {
      sessionListener = listener;
      return () => {
        if (sessionListener === listener) sessionListener = undefined;
      };
    });
    vi.mocked(listenToAgentTerminalLease).mockImplementation(async (listener) => {
      leaseListener = listener;
      return () => {
        if (leaseListener === listener) leaseListener = undefined;
      };
    });
    vi.mocked(listenToTerminalIntegrationState).mockImplementation(async (listener) => {
      integrationListener = listener;
      return () => {
        if (integrationListener === listener) integrationListener = undefined;
      };
    });
    useTerminalStore.setState({
      ...initialState,
      sessions: [],
      activeSessionId: null,
    }, true);
    agentTerminalLeaseState.clearAll();
  });

  afterEach(() => {
    cleanupReact();
    terminalRegistry.disposeAll();
    for (const host of terminalHosts) host.remove();
    terminalHosts.clear();
    agentTerminalLeaseState.clearAll();
  });

  it('creates a controller when a session is added', () => {
    render(<TerminalControllerLayer />);
    expect(terminalRegistry.get('s1')).toBeUndefined();
    act(() => {
      addSession('s1');
    });
    expect(terminalRegistry.get('s1')).toBeDefined();
  });

  it('projects authenticated integration state only onto its matching generation', async () => {
    render(<TerminalControllerLayer />);
    act(() => {
      useTerminalStore.getState().addSession({
        sessionId: 's1',
        terminalSessionId: 'terminal-1',
        terminalGeneration: 2,
        title: 'zsh',
        host: 'local',
        port: 0,
        username: 'user',
      });
    });
    await vi.waitFor(() => expect(integrationListener).toBeDefined());
    act(() => integrationListener?.({
      id: 1,
      event: 'terminal-integration-state',
      payload: {
        sessionId: 's1',
        terminalSessionId: 'terminal-1',
        terminalGeneration: 2,
        integrationStateRevision: 4,
        state: 'ready',
        promptReady: true,
        shell: 'zsh',
      },
    }));
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      integrationState: 'ready',
      promptReady: true,
    });
  });

  it('recovers a prompt event missed while the integration listener was attaching', async () => {
    const snapshot = (revision: number, promptReady: boolean) => ({
      terminalExecuteRollout: { enabled: true },
      remoteBoundTerminalRollout: { enabled: true },
      session: {
        terminalSessionId: 'terminal-1',
        terminalGeneration: 1,
        transportKind: 'windowsConPty',
        integrationState: 'ready',
        integrationStateRevision: revision,
        promptReady,
      },
    }) as Awaited<ReturnType<typeof invokeGetTerminalBrokerSnapshot>>;
    vi.mocked(invokeGetTerminalBrokerSnapshot)
      .mockResolvedValueOnce(snapshot(2, false))
      .mockResolvedValue(snapshot(3, true));
    let finishSubscription: (() => void) | undefined;
    vi.mocked(listenToTerminalIntegrationState).mockImplementation(() => new Promise((resolve) => {
      finishSubscription = () => resolve(() => {});
    }));

    render(<TerminalControllerLayer />);
    act(() => {
      useTerminalStore.getState().addSession({
        sessionId: 's1',
        terminalSessionId: 'terminal-1',
        terminalGeneration: 1,
        title: 'powershell',
        host: 'local',
        port: 0,
        username: 'user',
      });
    });
    await vi.waitFor(() => expect(useTerminalStore.getState().sessions[0]?.promptReady).toBe(false));
    await act(async () => finishSubscription?.());
    await vi.waitFor(() => expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      integrationState: 'ready',
      integrationStateRevision: 3,
      promptReady: true,
    }));
  });

  it('does not present dedicatedAgentPtyRequired as visible-command ready', async () => {
    vi.mocked(invokeGetTerminalBrokerSnapshot).mockResolvedValue({
      terminalExecuteRollout: { enabled: true },
      remoteBoundTerminalRollout: { enabled: true },
      session: {
        terminalSessionId: 'terminal-ssh',
        terminalGeneration: 1,
        transportKind: 'sshPty',
        integrationState: 'degraded',
        integrationReason: 'dedicatedAgentPtyRequired',
        integrationEventSequence: 3,
        integrationStateRevision: 4,
        promptReady: false,
      },
    } as Awaited<ReturnType<typeof invokeGetTerminalBrokerSnapshot>>);
    render(<TerminalControllerLayer />);

    act(() => {
      useTerminalStore.getState().addSession({
        sessionId: 'user-ssh',
        terminalSessionId: 'terminal-ssh',
        terminalGeneration: 1,
        title: 'remote',
        host: 'example.test',
        port: 22,
        username: 'user',
      });
    });

    await vi.waitFor(() => expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      integrationState: 'unavailable',
      integrationReason: 'dedicatedAgentPtyRequired',
      promptReady: false,
    }));
  });

  it('does not create a controller until a placeholder resolves to a real session', () => {
    render(<TerminalControllerLayer />);
    act(() => {
      useTerminalStore.getState().beginConnectionAttempt({
        title: 'Pending', host: 'h', port: 22, username: 'u',
      }, 'attempt-1');
    });
    expect(terminalRegistry.get('attempt-1')).toBeUndefined();

    act(() => {
      useTerminalStore.getState().resolveConnectionAttempt('attempt-1', {
        sessionId: 's1', title: 'Connected', host: 'h', port: 22, username: 'u',
      });
    });

    expect(terminalRegistry.get('attempt-1')).toBeUndefined();
    expect(terminalRegistry.get('s1')).toBeDefined();
  });

  it('disposes the controller when a session is removed', () => {
    render(<TerminalControllerLayer />);
    act(() => {
      addSession('s1');
    });
    expect(terminalRegistry.get('s1')).toBeDefined();
    act(() => {
      useTerminalStore.getState().removeSession('s1');
    });
    expect(terminalRegistry.get('s1')).toBeUndefined();
  });

  it('keeps a rebound controller when reconnect replaces the session id', () => {
    render(<TerminalControllerLayer />);
    act(() => {
      addSession('s1');
    });
    const controller = terminalRegistry.get('s1');
    expect(controller).toBeDefined();

    act(() => {
      terminalRegistry.rebindSession('s1', 's2');
      useTerminalStore.getState().reconnectSession('s1', {
        sessionId: 's2',
        title: 's2',
        host: 'h',
        port: 22,
        username: 'u',
      });
    });

    expect(terminalRegistry.get('s2')).toBe(controller);
    expect(terminalRegistry.get('s1')).toBeUndefined();
  });

  it('writes a disconnected hint into restored sessions', async () => {
    render(<TerminalControllerLayer />);
    act(() => {
      useTerminalStore.getState().addRestoredSessions([
        {
          sessionId: 's1',
          title: 's1',
          host: 'h',
          port: 22,
          username: 'u',
          profileId: 'p1',
        },
      ]);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const controller = terminalRegistry.get('s1');
    expect(controller).toBeDefined();
    const buffer = controller!.terminal.buffer.active;
    const content = Array.from(
      { length: buffer.length },
      (_, index) => buffer.getLine(index)?.translateToString(true) ?? '',
    ).join('\n');
    expect(content).toContain(t('terminal.notice.disconnectedHint'));
  });

  it('keeps restored local sessions free of the disconnected hint until launch fails', async () => {
    render(<TerminalControllerLayer />);
    act(() => {
      useTerminalStore.getState().addRestoredSessions([
        {
          sessionId: 'local-restored',
          title: 'zsh',
          host: 'local',
          port: 0,
          username: 'alice',
          currentDirectory: '/Users/alice',
        },
      ]);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const controller = terminalRegistry.get('local-restored');
    expect(controller).toBeDefined();
    // Stray keystrokes before the auto-start completes must not print a disconnected hint.
    controller!.terminal.input('l', true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const buffer = controller!.terminal.buffer.active;
    const content = Array.from(
      { length: buffer.length },
      (_, index) => buffer.getLine(index)?.translateToString(true) ?? '',
    ).join('\n');
    expect(content).not.toContain(t('terminal.notice.disconnectedHint'));
  });

  it('does not write a disconnected hint for fresh connecting sessions', () => {
    render(<TerminalControllerLayer />);
    act(() => {
      addSession('s1');
    });
    const controller = terminalRegistry.get('s1');
    expect(controller).toBeDefined();
    const buffer = controller!.terminal.buffer.active;
    const content = Array.from(
      { length: buffer.length },
      (_, index) => buffer.getLine(index)?.translateToString(true) ?? '',
    ).join('\n');
    expect(content).not.toContain('terminal.notice.disconnectedHint');
  });

  it('renders null', () => {
    const { container } = render(<TerminalControllerLayer />);
    expect(container.firstChild).toBeNull();
  });

  it('refreshes app terminal colors when the resolved app theme changes', async () => {
    const refreshTheme = vi.spyOn(terminalRegistry, 'refreshTheme');
    render(<TerminalControllerLayer />);

    document.documentElement.setAttribute('data-theme', 'dark');
    await vi.waitFor(() => expect(refreshTheme).toHaveBeenCalled());
    refreshTheme.mockRestore();
  });

  it('wires the setStatus callback from registry.create to the store', () => {
    const createSpy = vi.spyOn(terminalRegistry, 'create');
    render(<TerminalControllerLayer />);
    act(() => {
      addSession('s1');
    });
    const setStatusArg = createSpy.mock.calls[0][1];
    act(() => {
      setStatusArg('s1', { sessionId: 's1', status: 'connected' });
    });
    expect(useTerminalStore.getState().sessions[0].status).toBe('connected');
    createSpy.mockRestore();
  });

  it('wires the setClosed callback from registry.create to the store', () => {
    const createSpy = vi.spyOn(terminalRegistry, 'create');
    render(<TerminalControllerLayer />);
    act(() => {
      addSession('s1');
    });
    const setClosedArg = createSpy.mock.calls[0][2];
    act(() => {
      setClosedArg('s1', {
        sessionId: 's1',
        reasonKind: 'local_close',
        retryable: false,
      });
    });
    expect(useTerminalStore.getState().sessions[0].closed).toEqual({
      sessionId: 's1',
      reasonKind: 'local_close',
      retryable: false,
    });
    createSpy.mockRestore();
  });

  it('locks input and sends bounded frontend preflight before a PTY write', async () => {
    render(<TerminalControllerLayer />);
    act(() => {
      addSession('s1');
      useTerminalStore.getState().setStatus('s1', {
        sessionId: 's1',
        status: 'connected',
      });
    });
    const controller = terminalRegistry.get('s1')!;
    attachTerminal('s1');
    const release = vi.fn();
    const suppressInput = controller.suppressUserInput.bind(controller);
    vi.spyOn(controller, 'suppressUserInput').mockImplementation((onBlocked) => {
      const unlock = suppressInput(onBlocked);
      return () => { release(); unlock(); };
    });

    await vi.waitFor(() => expect(leaseListener).toBeDefined());
    await act(async () => {
      leaseListener?.({
        payload: {
          sessionId: 's1',
          agentSessionId: 'agent-1',
          taskId: 'task-1',
          operationId: 'operation-1',
          acquiredAtUnixMs: 1,
          state: 'acquired',
        },
      } as Event<AgentTerminalLeaseEvent>);
    });
    await vi.waitFor(() => expect(invokeAgentTerminalLeaseReady).toHaveBeenCalledWith({
      sessionId: 's1',
      agentSessionId: 'agent-1',
      operationId: 'operation-1',
      terminalConnected: true,
      outputListenerReady: true,
      reducedMotion: false,
      hasPendingUserInput: false,
      hasUnverifiedUserSubmission: false,
      hasCredentialPrompt: false,
    }));

    act(() => {
      leaseListener?.({
        payload: {
          sessionId: 's1',
          agentSessionId: 'agent-1',
          taskId: 'task-1',
          operationId: 'operation-1',
          acquiredAtUnixMs: 1,
          state: 'released',
          reason: 'completed',
        },
      } as Event<AgentTerminalLeaseEvent>);
    });
    expect(release).not.toHaveBeenCalled();
    expect(agentTerminalLeaseState.get('s1')).toMatchObject({ terminalOwned: false });
    await expect(controller.writeUserInput('blocked between commands')).resolves.toBe(false);
    act(() => sessionListener?.({ payload: turnEvent('turn/end') } as Event<AgentSessionEvent>));
    expect(release).toHaveBeenCalledOnce();
    await expect(controller.writeUserInput('accepted after turn')).resolves.toBe(true);
  });

  it('keeps the bound terminal unlocked on turn start until the first command acquires a lease', async () => {
    const controller = seedController();
    act(() => {
      addSession('s1');
      useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    });
    vi.mocked(invokeGetAgentRuntimeSession).mockResolvedValue({
      header: {
        taskId: 'task-1',
        executionSurface: 'boundTerminal',
        target: { sessionId: 's1' },
      },
    } as AgentSessionSnapshot);
    const coordinator = createAgentTerminalLeaseCoordinator();

    coordinator.handleSession(turnEvent('turn/start'));
    await vi.waitFor(() => expect(invokeGetAgentRuntimeSession).toHaveBeenCalledWith({ sessionId: 'agent-1' }));
    // Pure chat turns do not lock the terminal or show the lease overlay before a command runs.
    expect(agentTerminalLeaseState.get('s1')).toBeUndefined();
    await expect(controller.writeUserInput('allowed before first command')).resolves.toBe(true);

    // Once a visible command acquires the lease, input is locked and stays locked between commands until turn/end.
    await coordinator.handle(leaseEvent('operation-1').payload);
    expect(agentTerminalLeaseState.get('s1')).toMatchObject({
      terminalOwned: true,
      operationId: 'operation-1',
    });
    await expect(controller.writeUserInput('blocked during command')).resolves.toBe(false);
    await coordinator.handle(leaseEvent('operation-1', 'released', { reason: 'failed' }).payload);
    expect(agentTerminalLeaseState.get('s1')).toMatchObject({
      terminalOwned: false,
      operationId: 'operation-1',
    });
    await expect(controller.writeUserInput('blocked between commands')).resolves.toBe(false);
    coordinator.handleSession(turnEvent('turn/end'));
    await expect(controller.writeUserInput('accepted after turn')).resolves.toBe(true);
    coordinator.dispose();
  });

  it('binds a macOS sandbox turn to its managed sandbox terminal instead of the source terminal', async () => {
    const sourceController = seedController('source-local');
    const sandboxController = seedController('sandbox-pty');
    act(() => {
      addSession('source-local');
      useTerminalStore.getState().addSession({
        sessionId: 'sandbox-pty', title: 'sandbox-pty', host: 'local', port: 0, username: 'u',
        ptyInfo: {
          sandboxBinding: { agentSessionId: 'agent-1' },
        } as SessionPtyInfo,
      });
      useTerminalStore.getState().setStatus('source-local', { sessionId: 'source-local', status: 'connected' });
      useTerminalStore.getState().setStatus('sandbox-pty', { sessionId: 'sandbox-pty', status: 'connected' });
    });
    vi.mocked(invokeGetAgentRuntimeSession).mockResolvedValue({
      header: {
        taskId: 'task-1',
        executionSurface: 'boundTerminal',
        target: { sessionId: 'source-local', localSandboxRequired: 'macNono' },
      },
    } as AgentSessionSnapshot);
    const coordinator = createAgentTerminalLeaseCoordinator();

    coordinator.handleSession(turnEvent('turn/start'));
    await vi.waitFor(() => expect(invokeGetAgentRuntimeSession).toHaveBeenCalledWith({ sessionId: 'agent-1' }));
    expect(agentTerminalLeaseState.get('source-local')).toBeUndefined();
    expect(agentTerminalLeaseState.get('sandbox-pty')).toBeUndefined();
    await expect(sourceController.writeUserInput('source stays usable')).resolves.toBe(true);

    await coordinator.handle(leaseEvent('operation-1', 'acquired', { sessionId: 'sandbox-pty' }).payload);
    expect(invokeAgentTerminalLeaseReady).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sandbox-pty',
      operationId: 'operation-1',
      terminalConnected: true,
    }));
    expect(agentTerminalLeaseState.get('source-local')).toBeUndefined();
    expect(agentTerminalLeaseState.get('sandbox-pty')).toMatchObject({ operationId: 'operation-1' });
    await expect(sourceController.writeUserInput('source stays usable during command')).resolves.toBe(true);
    await expect(sandboxController.writeUserInput('sandbox locked for the command')).resolves.toBe(false);

    coordinator.handleSession(turnEvent('turn/end'));
    await expect(sandboxController.writeUserInput('sandbox unlocked after turn')).resolves.toBe(true);
    coordinator.dispose();
  });

  it('moves a macOS sandbox turn to the replacement PTY after a mid-turn restart', async () => {
    seedController('source-local');
    seedController('sandbox-pty');
    const replacementController = seedController('sandbox-pty-2');
    const addSandbox = (id: string) => {
      useTerminalStore.getState().addSession({
        sessionId: id, title: id, host: 'local', port: 0, username: 'u',
        ptyInfo: { sandboxBinding: { agentSessionId: 'agent-1' } } as SessionPtyInfo,
      });
      useTerminalStore.getState().setStatus(id, { sessionId: id, status: 'connected' });
    };
    act(() => {
      addSession('source-local');
      addSandbox('sandbox-pty');
    });
    vi.mocked(invokeGetAgentRuntimeSession).mockResolvedValue({
      header: {
        taskId: 'task-1',
        executionSurface: 'boundTerminal',
        target: { sessionId: 'source-local', localSandboxRequired: 'macNono' },
      },
    } as AgentSessionSnapshot);
    const coordinator = createAgentTerminalLeaseCoordinator();
    coordinator.handleSession(turnEvent('turn/start'));
    await vi.waitFor(() => expect(invokeGetAgentRuntimeSession).toHaveBeenCalledWith({ sessionId: 'agent-1' }));
    await coordinator.handle(leaseEvent('operation-1', 'acquired', { sessionId: 'sandbox-pty' }).payload);
    expect(agentTerminalLeaseState.get('sandbox-pty')).toBeDefined();

    act(() => {
      addSandbox('sandbox-pty-2');
      useTerminalStore.getState().removeSession('sandbox-pty');
    });
    await coordinator.handle(leaseEvent('operation-2', 'acquired', { sessionId: 'sandbox-pty-2' }).payload);

    expect(invokeAgentTerminalLeaseReady).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sandbox-pty-2',
      operationId: 'operation-2',
      terminalConnected: true,
    }));
    expect(agentTerminalLeaseState.get('sandbox-pty-2')).toMatchObject({ operationId: 'operation-2' });
    expect(agentTerminalLeaseState.get('sandbox-pty')).toBeUndefined();
    await coordinator.handle(leaseEvent('operation-2', 'released', { sessionId: 'sandbox-pty-2' }).payload);
    await expect(replacementController.writeUserInput('still locked until turn end')).resolves.toBe(false);
    coordinator.handleSession(turnEvent('turn/end'));
    await expect(replacementController.writeUserInput('accepted after turn')).resolves.toBe(true);
    coordinator.dispose();
  });

  it('accepts a macOS sandbox lease when the sandbox PTY opened after turn start', async () => {
    seedController('source-local');
    seedController('sandbox-pty');
    act(() => addSession('source-local'));
    vi.mocked(invokeGetAgentRuntimeSession).mockResolvedValue({
      header: {
        taskId: 'task-1',
        executionSurface: 'boundTerminal',
        target: { sessionId: 'source-local', localSandboxRequired: 'macNono' },
      },
    } as AgentSessionSnapshot);
    const coordinator = createAgentTerminalLeaseCoordinator();
    coordinator.handleSession(turnEvent('turn/start'));
    await vi.waitFor(() => expect(invokeGetAgentRuntimeSession).toHaveBeenCalled());
    expect(agentTerminalLeaseState.get('source-local')).toBeUndefined();

    act(() => {
      useTerminalStore.getState().addSession({
        sessionId: 'sandbox-pty', title: 'sandbox-pty', host: 'local', port: 0, username: 'u',
        ptyInfo: { sandboxBinding: { agentSessionId: 'agent-1' } } as SessionPtyInfo,
      });
      useTerminalStore.getState().setStatus('sandbox-pty', { sessionId: 'sandbox-pty', status: 'connected' });
    });
    await coordinator.handle(leaseEvent('operation-1', 'acquired', { sessionId: 'sandbox-pty' }).payload);

    expect(invokeAgentTerminalLeaseReady).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sandbox-pty',
      operationId: 'operation-1',
      terminalConnected: true,
    }));
    coordinator.handleSession(turnEvent('turn/end'));
    coordinator.dispose();
  });

  it('rejects a lease for another terminal outside the frozen source target while keeping source unlocked until its own command runs', async () => {
    const sourceController = seedController('source-ssh');
    const agentController = seedController('agent-ssh');
    vi.mocked(invokeGetAgentRuntimeSession).mockResolvedValue({
      header: {
        taskId: 'task-1',
        executionSurface: 'boundTerminal',
        target: { sessionId: 'source-ssh' },
      },
    } as AgentSessionSnapshot);
    const coordinator = createAgentTerminalLeaseCoordinator();

    coordinator.handleSession(turnEvent('turn/start'));
    await vi.waitFor(() => expect(invokeGetAgentRuntimeSession).toHaveBeenCalledWith({ sessionId: 'agent-1' }));
    expect(agentTerminalLeaseState.get('source-ssh')).toBeUndefined();
    await expect(sourceController.writeUserInput('usable before first command')).resolves.toBe(true);

    await coordinator.handle(leaseEvent('operation-1', 'acquired', {
      sessionId: 'agent-ssh',
    }).payload);
    expect(agentTerminalLeaseState.get('source-ssh')).toBeUndefined();
    expect(agentTerminalLeaseState.get('agent-ssh')).toBeUndefined();
    await expect(agentController.writeUserInput('never locked on rejected target')).resolves.toBe(true);
    expect(invokeAgentTerminalLeaseReady).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'agent-ssh',
      operationId: 'operation-1',
      terminalConnected: false,
      outputListenerReady: false,
    }));

    await coordinator.handle(leaseEvent('operation-2', 'acquired', {
      sessionId: 'source-ssh',
    }).payload);
    expect(agentTerminalLeaseState.get('source-ssh')).toMatchObject({
      terminalOwned: true,
      operationId: 'operation-2',
    });
    await expect(sourceController.writeUserInput('blocked on frozen source command')).resolves.toBe(false);

    coordinator.handleSession(turnEvent('turn/end'));
    expect(agentTerminalLeaseState.get('source-ssh')).toBeUndefined();
    expect(agentTerminalLeaseState.get('agent-ssh')).toBeUndefined();
    await expect(sourceController.writeUserInput('accepted after turn')).resolves.toBe(true);
    coordinator.dispose();
  });

  it('restores input immediately after takeover and fences late Agent leases', async () => {
    vi.mocked(invokeInterruptAgentRuntime).mockReturnValue(new Promise<AgentSessionSnapshot>(() => {}));
    const controller = seedController();
    act(() => {
      addSession('s1');
      useTerminalStore.getState().setStatus('s1', {
        sessionId: 's1',
        status: 'connected',
      });
    });
    const release = vi.fn();
    vi.spyOn(controller, 'suppressUserInput').mockReturnValue(release);
    const coordinator = createAgentTerminalLeaseCoordinator();

    await coordinator.handle(leaseEvent('operation-1').payload);
    act(() => {
      agentTerminalLeaseState.get('s1')?.requestTakeover();
      agentTerminalLeaseState.get('s1')?.requestTakeover();
    });
    await vi.waitFor(() => expect(invokeInterruptAgentRuntime).toHaveBeenCalledOnce());
    expect(invokeTakeoverAgentTerminal).toHaveBeenCalledOnce();
    expect(invokeTakeoverAgentTerminal).toHaveBeenCalledWith({
      sessionId: 's1',
      agentSessionId: 'agent-1',
      operationId: 'operation-1',
    });
    expect(invokeInterruptAgentRuntime).toHaveBeenCalledWith({ sessionId: 'agent-1' });
    expect(release).toHaveBeenCalledOnce();
    expect(agentTerminalLeaseState.get('s1')).toBeUndefined();

    await coordinator.handle(leaseEvent('operation-late').payload);
    expect(invokeAgentTerminalLeaseReady).toHaveBeenLastCalledWith(expect.objectContaining({
      operationId: 'operation-late',
      terminalConnected: false,
      outputListenerReady: false,
    }));
    expect(release).toHaveBeenCalledOnce();
    expect(agentTerminalLeaseState.get('s1')).toBeUndefined();
    coordinator.dispose();
  });

  it('does not leak inherited userInputSuppression when retainedInputs coexists with an active lease handoff', async () => {
    const controller = seedController();
    act(() => {
      addSession('s1');
      useTerminalStore.getState().setStatus('s1', {
        sessionId: 's1',
        status: 'connected',
      });
    });
    const coordinator = createAgentTerminalLeaseCoordinator();

    // Active lease 1 suppresses user input on s1.
    await coordinator.handle(leaseEvent('operation-1').payload);
    await expect(controller.writeUserInput('blocked-1')).resolves.toBe(false);

    // A turn/start retains input without an active suppression handle (release: undefined)
    // while operation-1 is still active, then operation-2 supersedes operation-1 on s1.
    coordinator.handleSession(turnEvent('turn/start'));
    await coordinator.handle(leaseEvent('operation-2').payload);
    await expect(controller.writeUserInput('blocked-2')).resolves.toBe(false);

    // Releasing operation-2 and ending the turn must fully unlock user input.
    await coordinator.handle({
      ...leaseEvent('operation-2').payload,
      state: 'released',
      reason: 'completed',
    });
    coordinator.handleSession(turnEvent('turn/end'));

    await expect(controller.writeUserInput('unlocked-after-handoff')).resolves.toBe(true);
    coordinator.dispose();
  });

  it('allows turn cancellation to be retried after a rejected request', async () => {
    vi.mocked(invokeTakeoverAgentTerminal).mockResolvedValue(false);
    vi.mocked(invokeInterruptAgentRuntime)
      .mockRejectedValueOnce(new Error('cancel rejected'))
      .mockResolvedValueOnce({} as AgentSessionSnapshot);
    const controller = seedController();
    const release = vi.fn();
    vi.spyOn(controller, 'suppressUserInput').mockReturnValue(release);
    const coordinator = createAgentTerminalLeaseCoordinator();

    await coordinator.handle(leaseEvent('operation-1').payload);
    act(() => agentTerminalLeaseState.get('s1')?.requestTakeover());
    await vi.waitFor(() => {
      expect(agentTerminalLeaseState.get('s1')).toMatchObject({
        takeoverRequested: false,
        takeoverFailed: true,
      });
    });

    act(() => agentTerminalLeaseState.get('s1')?.requestTakeover());
    await vi.waitFor(() => expect(invokeInterruptAgentRuntime).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(agentTerminalLeaseState.get('s1')).toBeUndefined();
    coordinator.dispose();
  });

  it('recovers from an unconfirmed turn cancellation and ignores its late response', async () => {
    vi.useFakeTimers();
    vi.mocked(invokeTakeoverAgentTerminal).mockResolvedValue(false);
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    vi.mocked(invokeInterruptAgentRuntime)
      .mockReturnValueOnce(new Promise<AgentSessionSnapshot>((resolve) => {
        resolveFirst = () => resolve({} as AgentSessionSnapshot);
      }))
      .mockReturnValueOnce(new Promise<AgentSessionSnapshot>((resolve) => {
        resolveSecond = () => resolve({} as AgentSessionSnapshot);
      }));
    const controller = seedController();
    const release = vi.fn();
    vi.spyOn(controller, 'suppressUserInput').mockReturnValue(release);
    const coordinator = createAgentTerminalLeaseCoordinator();

    try {
      await coordinator.handle(leaseEvent('operation-1').payload);
      act(() => agentTerminalLeaseState.get('s1')?.requestTakeover());
      await act(async () => vi.advanceTimersByTimeAsync(TAKEOVER_CONFIRMATION_TIMEOUT_MS));
      expect(agentTerminalLeaseState.get('s1')).toMatchObject({
        takeoverRequested: false,
        takeoverFailed: true,
      });

      act(() => agentTerminalLeaseState.get('s1')?.requestTakeover());
      resolveFirst();
      await act(async () => Promise.resolve());
      expect(agentTerminalLeaseState.get('s1')?.takeoverRequested).toBe(true);
      expect(release).not.toHaveBeenCalled();

      resolveSecond();
      await act(async () => Promise.resolve());
      expect(invokeInterruptAgentRuntime).toHaveBeenCalledTimes(2);
      expect(release).toHaveBeenCalledOnce();
      expect(agentTerminalLeaseState.get('s1')).toBeUndefined();
    } finally {
      coordinator.dispose();
      vi.useRealTimers();
    }
  });

  it('replaces resources by operation and ignores duplicate acquire and stale release events', async () => {
    const controller = seedController();
    vi.mocked(invokeGetAgentRuntimeSession).mockResolvedValue({
      header: {
        taskId: 'task-1',
        executionSurface: 'boundTerminal',
        target: { sessionId: 's1' },
      },
    } as AgentSessionSnapshot);
    act(() => {
      addSession('s1');
      useTerminalStore.getState().setStatus('s1', {
        sessionId: 's1',
        status: 'connected',
      });
    });
    const releaseFirst = vi.fn();
    const suppress = vi.spyOn(controller, 'suppressUserInput').mockReturnValue(releaseFirst);
    const subscribeFilter = vi.spyOn(controller, 'subscribeOutputFilter');
    const coordinator = createAgentTerminalLeaseCoordinator();

    coordinator.handleSession(turnEvent('turn/start'));
    await coordinator.handle(leaseEvent('operation-1').payload);
    await coordinator.handle(leaseEvent('operation-1').payload);
    expect(suppress).toHaveBeenCalledOnce();
    expect(subscribeFilter).not.toHaveBeenCalled();

    await coordinator.handle(leaseEvent('operation-2', 'acquired', {
      commandDisplay: '[Agent] $ safe command',
    }).payload);
    expect(releaseFirst).not.toHaveBeenCalled();
    expect(subscribeFilter).not.toHaveBeenCalled();
    expect(agentTerminalLeaseState.get('s1')).toMatchObject({
      operationId: 'operation-2',
      commandDisplay: '[Agent] $ safe command',
    });

    await coordinator.handle(leaseEvent('operation-1', 'released').payload);
    expect(releaseFirst).not.toHaveBeenCalled();
    expect(agentTerminalLeaseState.get('s1')?.operationId).toBe('operation-2');

    await coordinator.handle(leaseEvent('operation-2', 'released').payload);
    expect(releaseFirst).not.toHaveBeenCalled();
    expect(subscribeFilter).not.toHaveBeenCalled();
    expect(agentTerminalLeaseState.get('s1')).toMatchObject({
      operationId: 'operation-2',
      terminalOwned: false,
      inputBlocked: false,
    });
    coordinator.handleSession(turnEvent('turn/end'));
    expect(releaseFirst).toHaveBeenCalledOnce();
    expect(agentTerminalLeaseState.get('s1')).toBeUndefined();
    coordinator.dispose();
  });

  it('reports every bounded ready preflight guard', async () => {
    const controller = seedController();
    attachTerminal('s1');
    act(() => {
      addSession('s1');
      useTerminalStore.getState().setStatus('s1', {
        sessionId: 's1',
        status: 'connected',
      });
    });
    vi.spyOn(controller, 'hasPendingUserInput').mockReturnValue(true);
    vi.spyOn(controller, 'hasUnverifiedUserSubmission').mockReturnValue(true);
    vi.spyOn(controller, 'hasKnownCredentialPrompt').mockReturnValue(true);
    const coordinator = createAgentTerminalLeaseCoordinator();

    await coordinator.handle(leaseEvent('operation-guarded').payload);
    await vi.waitFor(() => expect(invokeAgentTerminalLeaseReady).toHaveBeenCalledWith({
      sessionId: 's1',
      agentSessionId: 'agent-1',
      operationId: 'operation-guarded',
      terminalConnected: true,
      outputListenerReady: true,
      reducedMotion: false,
      hasPendingUserInput: true,
      hasUnverifiedUserSubmission: true,
      hasCredentialPrompt: true,
    }));
    coordinator.dispose();
  });

  it('preserves editor focus and locks terminal input until takeover is confirmed', async () => {
    const previousSection = useAppStore.getState().activeSection;
    const controller = seedController();
    attachTerminal('s1');
    addSession('s1');
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    await controller.whenOutputReady();
    const input = document.createElement('textarea');
    document.body.appendChild(input);
    useAppStore.getState().setActiveSection('terminal');
    input.focus();
    const coordinator = createAgentTerminalLeaseCoordinator();
    try {
      await coordinator.handle(leaseEvent('operation-focused').payload);
      expect(document.activeElement).toBe(input);
      expect(invokeAgentTerminalLeaseReady).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 's1', operationId: 'operation-focused',
        terminalConnected: true, outputListenerReady: true,
      }));
      await coordinator.handle(leaseEvent('operation-focused', 'activity', { commandPhase: 'typing' }).payload);
      expect(document.activeElement).toBe(input);
      await expect(controller.writeUserInput('blocked')).resolves.toBe(false);

      agentTerminalLeaseState.get('s1')?.requestTakeover();
      expect(document.activeElement).toBe(input);
      await vi.waitFor(() => expect(document.activeElement).toBe(controller.terminal.textarea));
      await expect(controller.writeUserInput('accepted after takeover')).resolves.toBe(true);
    } finally {
      coordinator.dispose();
      input.remove();
      useAppStore.getState().setActiveSection(previousSection);
    }
  });

  it('keeps Terminal selected across Focus command leases after leaving Focus', async () => {
    const previousFocus = useAgentWorkspaceStore.getState();
    const previousSection = useAppStore.getState().activeSection;
    const controller = seedController();
    attachTerminal('s1');
    addSession('s1');
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    await controller.whenOutputReady();
    const coordinator = createAgentTerminalLeaseCoordinator();
    try {
      useAgentWorkspaceStore.getState().enterForTerminal('s1');
      expect(useAgentWorkspaceStore.getState().targetSessionId).toBe('s1');
      useAgentWorkspaceStore.getState().leave();
      useAppStore.getState().setActiveSection('terminal');
      for (const operationId of ['focus-command-1', 'focus-command-2']) {
        await coordinator.handle(leaseEvent(operationId, 'acquired', {
          agentSessionId: 'agent-workspace-agent-1',
        }).payload);
        expect(useAgentWorkspaceStore.getState().enabled).toBe(false);
        expect(useAgentWorkspaceStore.getState().targetSessionId).toBe('s1');
        expect(useTerminalStore.getState().workspace).toBe('terminal');
        expect(useAppStore.getState().activeSection).toBe('terminal');
        expect(document.activeElement).toBe(document.body);
        expect(invokeAgentTerminalLeaseReady).toHaveBeenCalledWith(expect.objectContaining({
          operationId, terminalConnected: true, outputListenerReady: true,
        }));
        await coordinator.handle(leaseEvent(operationId, 'released', {
          agentSessionId: 'agent-workspace-agent-1',
        }).payload);
      }
    } finally {
      coordinator.dispose();
      useAgentWorkspaceStore.setState(previousFocus);
      useAppStore.getState().setActiveSection(previousSection);
    }
  });

  it('does not pull Workbench/SFTP or Focus project lane away when a terminal lease is acquired with body focus', async () => {
    const previousFocus = useAgentWorkspaceStore.getState();
    const previousSection = useAppStore.getState().activeSection;
    const controller = seedController();
    attachTerminal('s1');
    addSession('s1');
    addSession('s2');
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    useTerminalStore.getState().setStatus('s2', { sessionId: 's2', status: 'connected' });
    await controller.whenOutputReady();
    const coordinator = createAgentTerminalLeaseCoordinator();
    try {
      // User switched to Workbench with no focused input (activeElement === document.body).
      useAgentWorkspaceStore.setState({ enabled: false, terminalOpen: true, activeLane: 'terminal' });
      useTerminalStore.getState().setActiveSession('s2');
      useAppStore.getState().setActiveSection('workbench');
      await coordinator.handle(leaseEvent('bg-workbench-lease', 'acquired', {
        agentSessionId: 'agent-bg-1',
      }).payload);
      expect(useAppStore.getState().activeSection).toBe('workbench');
      expect(useTerminalStore.getState().activeSessionId).toBe('s2');
      await coordinator.handle(leaseEvent('bg-workbench-lease', 'released', {
        agentSessionId: 'agent-bg-1',
      }).payload);

      // User is in Focus Mode project lane with terminal pane collapsed.
      useAppStore.getState().setActiveSection('terminal');
      useAgentWorkspaceStore.setState({
        enabled: true,
        activeLane: 'project',
        terminalOpen: false,
        conversationSessionId: 'agent-workspace-project-1',
      });
      useTerminalStore.getState().setActiveSession('s2');
      await coordinator.handle(leaseEvent('bg-agent-workspace-project-lease', 'acquired', {
        agentSessionId: 'agent-workspace-agent-bg-2',
      }).payload);
      expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
      expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
      expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);
      expect(useTerminalStore.getState().activeSessionId).toBe('s2');
      await coordinator.handle(leaseEvent('bg-agent-workspace-project-lease', 'released', {
        agentSessionId: 'agent-workspace-agent-bg-2',
      }).payload);

      // User is in Focus Mode terminal lane on a different conversation.
      useAgentWorkspaceStore.setState({
        enabled: true,
        activeLane: 'terminal',
        terminalOpen: true,
        conversationSessionId: 'agent-workspace-agent-active',
      });
      useTerminalStore.getState().setActiveSession('s2');
      await coordinator.handle(leaseEvent('bg-focus-other-session-lease', 'acquired', {
        agentSessionId: 'agent-workspace-agent-other',
      }).payload);
      expect(useTerminalStore.getState().activeSessionId).toBe('s2');
      await coordinator.handle(leaseEvent('bg-focus-other-session-lease', 'released', {
        agentSessionId: 'agent-workspace-agent-other',
      }).payload);
    } finally {
      coordinator.dispose();
      useAgentWorkspaceStore.setState(previousFocus);
      useAppStore.getState().setActiveSection(previousSection);
    }
  });

  it.each(['detached', 'redirected'] as const)(
    'acknowledges transport readiness and keeps input locked when target focus is %s', async (failure) => {
      const controller = seedController();
      attachTerminal('s1');
      addSession('s1');
      useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
      await controller.whenOutputReady();
      const input = document.createElement('textarea');
      document.body.appendChild(input);
      input.focus();
      const redirectFocus = (): void => input.focus();
      if (failure === 'detached') controller.detach();
      else controller.terminal.textarea!.addEventListener('focus', redirectFocus);
      const coordinator = createAgentTerminalLeaseCoordinator();
      try {
        await coordinator.handle(leaseEvent('operation-focus-failed').payload);
        expect(document.activeElement).toBe(input);
        expect(invokeAgentTerminalLeaseReady).toHaveBeenCalledWith(expect.objectContaining({
          operationId: 'operation-focus-failed', terminalConnected: true, outputListenerReady: true,
        }));
        expect(agentTerminalLeaseState.get('s1')).toMatchObject({
          operationId: 'operation-focus-failed', terminalOwned: true,
        });
        await expect(controller.writeUserInput('must remain blocked')).resolves.toBe(false);
      } finally {
        controller.terminal.textarea!.removeEventListener('focus', redirectFocus);
        coordinator.dispose();
        input.remove();
      }
    },
  );

  it('rejects readiness when the terminal controller and output listener are unavailable', async () => {
    const coordinator = createAgentTerminalLeaseCoordinator();
    await coordinator.handle(leaseEvent('operation-missing', 'acquired', {
      sessionId: 'missing-terminal',
    }).payload);

    expect(invokeAgentTerminalLeaseReady).toHaveBeenCalledWith({
      sessionId: 'missing-terminal',
      agentSessionId: 'agent-1',
      operationId: 'operation-missing',
      terminalConnected: false,
      outputListenerReady: false,
      reducedMotion: false,
      hasPendingUserInput: false,
      hasUnverifiedUserSubmission: false,
      hasCredentialPrompt: false,
    });
    coordinator.dispose();
  });

  it('does not acknowledge an operation after it is superseded while listeners initialize', async () => {
    const controller = seedController();
    attachTerminal('s1');
    act(() => {
      addSession('s1');
      useTerminalStore.getState().setStatus('s1', {
        sessionId: 's1',
        status: 'connected',
      });
    });
    let resolveReady!: () => void;
    vi.spyOn(controller, 'whenOutputReady').mockReturnValue(new Promise<void>((resolve) => {
      resolveReady = resolve;
    }));
    const coordinator = createAgentTerminalLeaseCoordinator();

    const first = coordinator.handle(leaseEvent('operation-1').payload);
    const second = coordinator.handle(leaseEvent('operation-2').payload);
    await act(async () => resolveReady());
    await Promise.all([first, second]);

    expect(invokeAgentTerminalLeaseReady).not.toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'operation-1' }),
    );
    expect(invokeAgentTerminalLeaseReady).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'operation-2' }),
    );
    coordinator.dispose();
  });

  it.each(['rebound', 'disposed'] as const)(
    'cleans operation resources when the controller is %s',
    async (lifecycle) => {
      const controller = seedController();
      act(() => {
        addSession('s1');
        useTerminalStore.getState().setStatus('s1', {
          sessionId: 's1',
          status: 'connected',
        });
      });
      const release = vi.fn();
      vi.spyOn(controller, 'suppressUserInput').mockReturnValue(release);
      const subscribeFilter = vi.spyOn(controller, 'subscribeOutputFilter');
      const coordinator = createAgentTerminalLeaseCoordinator();

      await coordinator.handle(leaseEvent(`operation-${lifecycle}`).payload);
      act(() => {
        if (lifecycle === 'rebound') terminalRegistry.rebindSession('s1', 's2');
        else terminalRegistry.dispose('s1');
      });

      expect(release).toHaveBeenCalledOnce();
      expect(subscribeFilter).not.toHaveBeenCalled();
      expect(agentTerminalLeaseState.get('s1')).toBeUndefined();
      coordinator.dispose();
    },
  );

  it('clears a retained between-command lock when its terminal closes', async () => {
    seedController();
    const coordinator = createAgentTerminalLeaseCoordinator();
    await coordinator.handle(leaseEvent('operation-1').payload);
    await coordinator.handle(leaseEvent('operation-1', 'released').payload);
    expect(agentTerminalLeaseState.get('s1')?.terminalOwned).toBe(false);

    act(() => terminalRegistry.dispose('s1'));
    expect(agentTerminalLeaseState.get('s1')).toBeUndefined();
    coordinator.dispose();
  });

  it('cleans a lease when its terminal is removed and does not carry it into a rebuild', async () => {
    seedController();
    act(() => {
      addSession('s1');
      useTerminalStore.getState().setStatus('s1', {
        sessionId: 's1',
        status: 'connected',
      });
    });
    const coordinator = createAgentTerminalLeaseCoordinator();
    await coordinator.handle(leaseEvent('operation-removed').payload);

    act(() => terminalRegistry.dispose('s1'));
    expect(agentTerminalLeaseState.get('s1')).toBeUndefined();

    seedController();
    expect(terminalRegistry.get('s1')).toBeDefined();
    expect(agentTerminalLeaseState.get('s1')).toBeUndefined();
    coordinator.dispose();
  });

  it('keeps direct terminals free of lease UI state and filters', () => {
    const controller = seedController();
    render(<TerminalControllerLayer />);
    act(() => addSession('s1'));
    const suppress = vi.spyOn(controller, 'suppressUserInput');
    const subscribeFilter = vi.spyOn(controller, 'subscribeOutputFilter');

    expect(agentTerminalLeaseState.get('s1')).toBeUndefined();
    expect(suppress).not.toHaveBeenCalled();
    expect(subscribeFilter).not.toHaveBeenCalled();
  });

  it('tracks the root parent session as rootAgentSessionId when a subagent acquires a delegated terminal lease', async () => {
    seedController('s1');
    addSession('s1');
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    vi.mocked(invokeGetAgentRuntimeSession).mockImplementation(async ({ sessionId }) => {
      if (sessionId === 'agent-parent') {
        return {
          header: {
            sessionId: 'agent-parent',
            taskId: 'task-parent',
            executionSurface: 'boundTerminal',
            target: { sessionId: 's1' },
          },
        } as unknown as AgentSessionSnapshot;
      }
      if (sessionId === 'subagent-child') {
        return {
          header: {
            sessionId: 'subagent-child',
            parentSessionId: 'agent-parent',
            taskId: 'task-child',
            executionSurface: 'boundTerminal',
            target: { sessionId: 's1' },
          },
        } as unknown as AgentSessionSnapshot;
      }
      return { header: { executionSurface: 'direct' } } as unknown as AgentSessionSnapshot;
    });

    const coordinator = createAgentTerminalLeaseCoordinator();
    coordinator.handleSession({
      ...turnEvent('turn/start', 'turn-parent'),
      sessionId: 'agent-parent',
      timeUnixMs: 1000,
    });
    await vi.waitFor(() => {
      expect(invokeGetAgentRuntimeSession).toHaveBeenCalledWith({ sessionId: 'agent-parent' });
    });
    expect(agentTerminalLeaseState.get('s1')).toBeUndefined();

    // Child acquires the command lease even before its own turn/start finishes resolving.
    await coordinator.handle(leaseEvent('op-child', 'acquired', {
      sessionId: 's1',
      agentSessionId: 'subagent-child',
      taskId: 'task-child',
    }).payload);
    expect(agentTerminalLeaseState.get('s1')?.agentSessionId).toBe('subagent-child');
    expect(agentTerminalLeaseState.get('s1')?.rootAgentSessionId).toBe('agent-parent');

    // Child turn/start resolves and preserves the root parent owner.
    coordinator.handleSession({
      ...turnEvent('turn/start', 'turn-child'),
      sessionId: 'subagent-child',
      timeUnixMs: 1100,
    });
    await vi.waitFor(() => {
      expect(invokeGetAgentRuntimeSession).toHaveBeenCalledWith({ sessionId: 'subagent-child' });
    });
    expect(agentTerminalLeaseState.get('s1')?.rootAgentSessionId).toBe('agent-parent');

    coordinator.dispose();
  });

  it('re-arms user input suppression after waitingForUserAction and honors foregroundHandoffActive', async () => {
    const { invokeGetAgentRuntimeSession } = await import('@/lib/ipc/tauri');
    useTerminalStore.getState().addSession({ sessionId: 's1', title: 's1', host: 'local', port: 0, username: 'u' });
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    const suppressSpy = vi.fn((_onBlocked?: () => void, shouldBlock?: () => boolean) => {
      suppressSpy.mock.calls;
      return vi.fn();
    });
    const controller = {
      sessionId: 's1',
      terminal: { textarea: null },
      suppressUserInput: suppressSpy,
      subscribeLifecycle: vi.fn(() => vi.fn()),
      whenOutputReady: vi.fn().mockResolvedValue(undefined),
      fit: vi.fn(),
      focus: vi.fn(),
      hasPendingUserInput: () => false,
      hasUnconfirmedLineBreak: () => false,
      hasUnverifiedUserSubmission: () => false,
      hasKnownCredentialPrompt: () => false,
    };
    const getSpy = vi.spyOn(terminalRegistry, 'get').mockImplementation((id) => (
      id === 's1' ? controller as never : undefined
    ));
    vi.mocked(invokeGetAgentRuntimeSession).mockResolvedValue({
      header: {
        sessionId: 'agent-1',
        taskId: 'task-1',
        executionSurface: 'boundTerminal',
        target: { sessionId: 's1' },
      },
    } as unknown as AgentSessionSnapshot);

    const coordinator = createAgentTerminalLeaseCoordinator();
    try {
      coordinator.handleSession({ ...turnEvent('turn/start', 'turn-1'), sessionId: 'agent-1', timeUnixMs: 1000 });
      await vi.waitFor(() => expect(invokeGetAgentRuntimeSession).toHaveBeenCalledWith({ sessionId: 'agent-1' }));
      expect(agentTerminalLeaseState.get('s1')).toBeUndefined();
      expect(suppressSpy).not.toHaveBeenCalled();

      // Enter waitingForUserAction directly from a turn without a prior command -> banner activates without locking input.
      coordinator.handleSession({
        ...turnEvent('turn/start', 'turn-1'),
        type: 'agent/status',
        sessionId: 'agent-1',
        data: { reason: 'waitingForUserAction' },
      } as unknown as AgentSessionEvent);
      expect(agentTerminalLeaseState.get('s1')?.waitingForUserAction).toBe(true);
      expect(suppressSpy).not.toHaveBeenCalled();

      // Next lease acquired directly must install suppression and pass the foregroundHandoffActive predicate.
      await coordinator.handle(leaseEvent('op-next', 'acquired', {
        sessionId: 's1',
        agentSessionId: 'agent-1',
        taskId: 'task-1',
      }).payload);
      expect(suppressSpy).toHaveBeenCalledTimes(1);
      const shouldBlock = suppressSpy.mock.calls[0][1];
      expect(typeof shouldBlock).toBe('function');
      expect(shouldBlock?.()).toBe(true);
      useTerminalStore.setState((state) => ({
        sessions: state.sessions.map((s) => s.sessionId === 's1' ? { ...s, foregroundHandoffActive: true } : s),
      }));
      expect(shouldBlock?.()).toBe(false);
    } finally {
      coordinator.dispose();
      getSpy.mockRestore();
    }
  });

  it('clears takeoverRequested on the active operation when takeover fails after operationId changes', async () => {
    const { invokeTakeoverAgentTerminal, invokeInterruptAgentRuntime } = await import('@/lib/ipc/tauri');
    useTerminalStore.getState().addSession({ sessionId: 's1', title: 's1', host: 'local', port: 0, username: 'u' });
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    let rejectInterrupt!: (error: Error) => void;
    vi.mocked(invokeTakeoverAgentTerminal).mockResolvedValue(false);
    vi.mocked(invokeInterruptAgentRuntime).mockImplementationOnce(
      () => new Promise<AgentSessionSnapshot>((_, reject) => { rejectInterrupt = reject; }),
    );

    const coordinator = createAgentTerminalLeaseCoordinator();
    try {
      await coordinator.handle(leaseEvent('op-1', 'acquired', {
        sessionId: 's1',
        agentSessionId: 'agent-1',
        taskId: 'task-1',
      }).payload);
      agentTerminalLeaseState.get('s1')?.requestTakeover();
      expect(agentTerminalLeaseState.get('s1')?.takeoverRequested).toBe(true);

      // A newer command starts before interrupt settles and inherits takeoverRequested: true.
      await coordinator.handle(leaseEvent('op-2', 'acquired', {
        sessionId: 's1',
        agentSessionId: 'agent-1',
        taskId: 'task-1',
      }).payload);
      expect(agentTerminalLeaseState.get('s1')?.operationId).toBe('op-2');
      expect(agentTerminalLeaseState.get('s1')?.takeoverRequested).toBe(true);

      rejectInterrupt(new Error('interrupt failed'));
      await vi.waitFor(() => {
        expect(agentTerminalLeaseState.get('s1')?.takeoverFailed).toBe(true);
      });
      expect(agentTerminalLeaseState.get('s1')?.takeoverRequested).toBe(false);
    } finally {
      coordinator.dispose();
    }
  });

  it('restores suspended parent turn after child enters waitingForUserAction and completes', async () => {
    const { invokeGetAgentRuntimeSession } = await import('@/lib/ipc/tauri');
    useTerminalStore.getState().addSession({ sessionId: 's1', title: 's1', host: 'local', port: 0, username: 'u' });
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    const suppressSpy = vi.fn(() => vi.fn());
    const controller = {
      sessionId: 's1',
      terminal: { textarea: null },
      suppressUserInput: suppressSpy,
      subscribeLifecycle: vi.fn(() => vi.fn()),
      whenOutputReady: vi.fn().mockResolvedValue(undefined),
      fit: vi.fn(),
      focus: vi.fn(),
      hasPendingUserInput: () => false,
      hasUnconfirmedLineBreak: () => false,
      hasUnverifiedUserSubmission: () => false,
      hasKnownCredentialPrompt: () => false,
    };
    const getSpy = vi.spyOn(terminalRegistry, 'get').mockImplementation((id) => (
      id === 's1' ? controller as never : undefined
    ));
    vi.mocked(invokeGetAgentRuntimeSession).mockImplementation(async ({ sessionId }) => ({
      header: {
        sessionId,
        parentSessionId: sessionId === 'subagent-child' ? 'agent-parent' : undefined,
        taskId: sessionId === 'subagent-child' ? 'task-child' : 'task-parent',
        executionSurface: 'boundTerminal',
        target: { sessionId: 's1' },
      },
    } as unknown as AgentSessionSnapshot));

    const coordinator = createAgentTerminalLeaseCoordinator();
    try {
      coordinator.handleSession({ ...turnEvent('turn/start', 'turn-parent'), sessionId: 'agent-parent', timeUnixMs: 1000 });
      await vi.waitFor(() => expect(invokeGetAgentRuntimeSession).toHaveBeenCalledWith({ sessionId: 'agent-parent' }));
      await coordinator.handle(leaseEvent('op-parent', 'acquired', {
        sessionId: 's1',
        agentSessionId: 'agent-parent',
        taskId: 'task-parent',
      }).payload);
      await coordinator.handle(leaseEvent('op-parent', 'released', {
        sessionId: 's1',
        agentSessionId: 'agent-parent',
        taskId: 'task-parent',
      }).payload);
      expect(agentTerminalLeaseState.get('s1')?.agentSessionId).toBe('agent-parent');

      await coordinator.handle(leaseEvent('op-child', 'acquired', {
        sessionId: 's1',
        agentSessionId: 'subagent-child',
        taskId: 'task-child',
      }).payload);
      coordinator.handleSession({ ...turnEvent('turn/start', 'turn-child'), sessionId: 'subagent-child', timeUnixMs: 1100 });
      await vi.waitFor(() => expect(invokeGetAgentRuntimeSession).toHaveBeenCalledWith({ sessionId: 'subagent-child' }));

      // Child enters waitingForUserAction, then finishes its turn.
      coordinator.handleSession({
        ...turnEvent('turn/start', 'turn-child'),
        type: 'agent/status',
        sessionId: 'subagent-child',
        data: { reason: 'waitingForUserAction' },
      } as unknown as AgentSessionEvent);
      coordinator.handleSession({ ...turnEvent('turn/end', 'turn-child'), sessionId: 'subagent-child', timeUnixMs: 1200 });

      expect(agentTerminalLeaseState.get('s1')?.agentSessionId).toBe('agent-parent');
    } finally {
      coordinator.dispose();
      getSpy.mockRestore();
    }
  });

  it('triggers active-tab reconnect on online and visibility resume with cooldown', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-02T10:00:00Z'));
      useAppStore.setState({ terminalAutoReconnect: true });
      render(<TerminalControllerLayer />);
      act(() => {
        addSession('s1');
        useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'error', message: 'transport read' });
        useTerminalStore.getState().setClosed('s1', {
          sessionId: 's1',
          reasonKind: 'transport_disconnect',
          retryable: true,
        });
      });

      act(() => {
        window.dispatchEvent(new Event('online'));
      });
      expect(mockReconnectSession).toHaveBeenCalledTimes(1);
      expect(mockReconnectSession).toHaveBeenCalledWith('s1', true);

      // Within the 5s cooldown, a second resume event is ignored.
      act(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(mockReconnectSession).toHaveBeenCalledTimes(1);

      // Once cooldown elapses, returning to foreground triggers another reconnect attempt.
      act(() => {
        vi.advanceTimersByTime(5_000);
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(mockReconnectSession).toHaveBeenCalledTimes(2);
      expect(mockReconnectSession).toHaveBeenLastCalledWith('s1', true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lazily reconnects a background transport-disconnected tab when switched to active, while skipping non-eligible sessions', () => {
    useAppStore.setState({ terminalAutoReconnect: true });
    render(<TerminalControllerLayer />);
    act(() => {
      addSession('s-active');
      addSession('s-bg-drop');
      addSession('s-bg-exit');
      addSession('s-bg-recovery');
      useTerminalStore.getState().setActiveSession('s-active');

      useTerminalStore.getState().setStatus('s-bg-drop', { sessionId: 's-bg-drop', status: 'error', message: 'transport read' });
      useTerminalStore.getState().setClosed('s-bg-drop', {
        sessionId: 's-bg-drop',
        reasonKind: 'transport_disconnect',
        retryable: true,
      });

      useTerminalStore.getState().setStatus('s-bg-exit', { sessionId: 's-bg-exit', status: 'disconnected' });
      useTerminalStore.getState().setClosed('s-bg-exit', {
        sessionId: 's-bg-exit',
        reasonKind: 'remote_exit',
        retryable: false,
      });

      useTerminalStore.getState().setStatus('s-bg-recovery', { sessionId: 's-bg-recovery', status: 'error' });
      useTerminalStore.getState().setClosed('s-bg-recovery', {
        sessionId: 's-bg-recovery',
        reasonKind: 'transport_disconnect',
        retryable: true,
      });
      useTerminalStore.setState((state) => ({
        sessions: state.sessions.map((session) => (
          session.sessionId === 's-bg-recovery' ? { ...session, nativeRecoveryRequired: true } : session
        )),
      }));
    });

    expect(mockReconnectSession).not.toHaveBeenCalled();

    act(() => {
      useTerminalStore.getState().setActiveSession('s-bg-exit');
    });
    expect(mockReconnectSession).not.toHaveBeenCalled();

    act(() => {
      useTerminalStore.getState().setActiveSession('s-bg-recovery');
    });
    expect(mockReconnectSession).not.toHaveBeenCalled();

    act(() => {
      useTerminalStore.getState().setActiveSession('s-bg-drop');
    });
    expect(mockReconnectSession).toHaveBeenCalledTimes(1);
    expect(mockReconnectSession).toHaveBeenCalledWith('s-bg-drop', true);
  });

  it('keeps workspace-restored remote tabs disconnected even when terminalAutoReconnect is enabled', () => {
    useAppStore.setState({ terminalAutoReconnect: true });
    act(() => {
      useTerminalStore.getState().addRestoredSessions([
        {
          sessionId: 'restored-remote-1',
          title: 'Prod 1',
          host: '175.178.66.45',
          port: 22,
          username: 'root',
          profileId: 'profile-1',
        },
        {
          sessionId: 'restored-remote-2',
          title: 'Prod 2',
          host: '175.178.66.45',
          port: 22,
          username: 'root',
          profileId: 'profile-2',
        },
      ]);
    });
    render(<TerminalControllerLayer />);

    act(() => {
      useTerminalStore.getState().setActiveSession('restored-remote-2');
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(mockReconnectSession).not.toHaveBeenCalled();
  });

});
