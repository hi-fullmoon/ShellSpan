import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RemotePortsPopoverMenu } from '../remote-ports-popover';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import { usePortForwardStore } from '@/stores/portForwardStore';
import { useProfileStore } from '@/stores/profileStore';
import { useToastStore } from '@/stores/toastStore';
import { notifyNewDetectedRemotePort } from '@/lib/terminal/detected-port-actions';
import type { ConnectionProfile } from '@/types';

const { invokeOpenUrl, invokeStartPortForward, invokeStopPortForward } = vi.hoisted(() => ({
  invokeOpenUrl: vi.fn().mockResolvedValue(undefined),
  invokeStartPortForward: vi.fn(),
  invokeStopPortForward: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ipc/tauri')>();
  return {
    ...actual,
    invokeOpenUrl,
    invokeStartPortForward,
    invokeStopPortForward,
  };
});

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => (
      params ? `${key}:${JSON.stringify(params)}` : key
    ),
    locale: 'zh-CN',
  }),
}));

const testProfile: ConnectionProfile = {
  id: 'profile-1',
  name: 'Tencent VM',
  host: '175.178.66.45',
  port: 22,
  username: 'root',
  authMethod: 'key',
  transportMode: 'systemOpenSsh',
  createdAt: 1,
  updatedAt: 1,
};

const connectedSession: TerminalSession = {
  sessionId: 'session-1',
  title: 'root@175.178.66.45',
  host: '175.178.66.45',
  port: 22,
  username: 'root',
  profileId: testProfile.id,
  status: 'connected',
};

describe('RemotePortsPopoverMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTerminalStore.setState({
      sessions: [connectedSession],
      activeSessionId: connectedSession.sessionId,
      detectedPortsBySession: {},
      dismissedPortsBySession: {},
      helperPortBaselineBySession: {},
    });
    usePortForwardStore.setState({ runtimes: [], initialized: true });
    useProfileStore.setState({ profiles: [testProfile], initialized: true });
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    cleanup();
  });

  it('lists newly started ports before baseline ports, forwards, opens, and stops without whack-a-mole', async () => {
    const user = userEvent.setup();
    useTerminalStore.setState({
      detectedPortsBySession: {
        [connectedSession.sessionId]: [
          { port: 42263, scheme: 'http', detectedAt: 100, processName: 'MainThread', source: 'helper', isBaseline: true },
          { port: 18080, scheme: 'http', detectedAt: 200, processName: 'python3', source: 'helper', isBaseline: false },
        ],
      },
    });
    invokeStartPortForward.mockImplementation(async (request) => ({
      operationId: request.operationId,
      profileId: request.profileId,
      configId: request.forward.id,
      name: request.forward.name,
      kind: request.forward.kind,
      mode: request.mode,
      status: 'running',
      startedAt: 1000,
      bytesSent: 0,
      bytesReceived: 0,
    }));
    invokeStopPortForward.mockImplementation(async (operationId: string) => ({
      operationId,
      profileId: testProfile.id,
      configId: 'detected-port:18080',
      name: 'Port 18080',
      kind: 'local',
      mode: 'manual',
      status: 'stopped',
      stoppedAt: 2000,
      bytesSent: 0,
      bytesReceived: 0,
    }));

    const view = render(<RemotePortsPopoverMenu session={connectedSession} layout="top" />);
    const trigger = view.container.querySelector<HTMLButtonElement>('[data-remote-ports-trigger]');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('title')).toBeNull();

    await user.click(trigger!);
    const popover = await screen.findByText('terminal.detectedPort.popoverTitle');
    expect(popover).toBeInTheDocument();

    const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-remote-port-row]'));
    expect(rows.map((row) => row.getAttribute('data-remote-port-row'))).toEqual(['18080', '42263']);

    const forwardButtons = screen.getAllByRole('button', { name: 'terminal.detectedPort.forwardShort' });
    await user.click(forwardButtons[0]);

    await waitFor(() => {
      expect(document.querySelector('[data-remote-ports-forwarded]')).not.toBeNull();
    });
    expect(invokeStartPortForward).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'terminal.detectedPort.openShort' }));
    expect(invokeOpenUrl).toHaveBeenCalledWith('http://127.0.0.1:18080');

    await user.click(screen.getByRole('button', { name: 'terminal.detectedPort.stopShort' }));
    await waitFor(() => {
      expect(document.querySelector('[data-remote-ports-forwarded]')).toBeNull();
    });
    expect(invokeStopPortForward).toHaveBeenCalledTimes(1);
  });

  it('emits a one-shot toast only for non-baseline new ports and deduplicates identical notices', () => {
    notifyNewDetectedRemotePort(connectedSession, {
      port: 42263,
      scheme: 'http',
      detectedAt: 100,
      processName: 'MainThread',
      source: 'helper',
      isBaseline: true,
    });
    expect(useToastStore.getState().toasts).toHaveLength(0);

    notifyNewDetectedRemotePort(connectedSession, {
      port: 5173,
      scheme: 'http',
      detectedAt: 200,
      processName: 'vite',
      source: 'output',
      isBaseline: false,
    });
    notifyNewDetectedRemotePort(connectedSession, {
      port: 5173,
      scheme: 'http',
      detectedAt: 201,
      processName: 'vite',
      source: 'helper',
      isBaseline: false,
    });
    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(useToastStore.getState().toasts[0]?.variant).toBe('info');
    expect(useToastStore.getState().toasts[0]?.action).toBeDefined();
  });

  it('keeps starting ports in listening until running so failed forwards never flash in forwarded', async () => {
    const user = userEvent.setup();
    useTerminalStore.setState({
      detectedPortsBySession: {
        [connectedSession.sessionId]: [
          { port: 18080, scheme: 'http', detectedAt: 200, processName: 'python3', source: 'helper', isBaseline: false },
          { port: 80, scheme: 'http', detectedAt: 100, processName: 'nginx', source: 'helper', isBaseline: true },
        ],
      },
    });
    usePortForwardStore.setState({
      runtimes: [
        {
          operationId: 'pf-18080',
          profileId: testProfile.id,
          configId: 'detected-port:18080',
          name: 'Port 18080',
          kind: 'local',
          mode: 'manual',
          status: 'running',
          startedAt: 1000,
          bytesSent: 0,
          bytesReceived: 0,
          ownerIds: [`terminal:${connectedSession.sessionId}`],
        },
      ],
      initialized: true,
    });

    let startedOperationId = '';
    invokeStartPortForward.mockImplementation(async (request) => {
      startedOperationId = request.operationId;
      return {
        operationId: request.operationId,
        profileId: request.profileId,
        configId: request.forward.id,
        name: request.forward.name,
        kind: request.forward.kind,
        mode: request.mode,
        status: 'starting',
        bytesSent: 0,
        bytesReceived: 0,
      };
    });

    const view = render(<RemotePortsPopoverMenu session={connectedSession} layout="top" />);
    const trigger = view.container.querySelector<HTMLButtonElement>('[data-remote-ports-trigger]');
    await user.click(trigger!);
    await screen.findByText('terminal.detectedPort.popoverTitle');

    const forwardButton = screen.getByRole('button', { name: 'terminal.detectedPort.forwardShort' });
    await user.click(forwardButton);

    await waitFor(() => {
      expect(invokeStartPortForward).toHaveBeenCalledTimes(1);
    });

    const forwardedSection = document.querySelector('[data-remote-ports-forwarded]');
    const listeningSection = document.querySelector('[data-remote-ports-listening]');
    expect(forwardedSection?.querySelector('[data-remote-port-row="80"]')).toBeNull();
    expect(forwardedSection?.querySelector('[data-remote-port-row="18080"]')).not.toBeNull();

    const startingRow = listeningSection?.querySelector('[data-remote-port-row="80"]');
    expect(startingRow?.getAttribute('data-remote-port-state')).toBe('starting');
    expect(startingRow?.querySelector('button')).toBeDisabled();
    expect(
      screen.getByText('terminal.detectedPort.summary:{"forwarded":1,"total":2}'),
    ).toBeInTheDocument();

    act(() => {
      usePortForwardStore.getState().applyRuntime({
        operationId: startedOperationId,
        profileId: testProfile.id,
        configId: 'detected-port:80',
        name: 'Port 80',
        kind: 'local',
        mode: 'manual',
        status: 'failed',
        stoppedAt: 2000,
        bytesSent: 0,
        bytesReceived: 0,
        lastError: 'address already in use',
        errorCategory: 'portInUse',
      });
    });

    await waitFor(() => {
      const row = document.querySelector('[data-remote-ports-listening] [data-remote-port-row="80"]');
      expect(row?.getAttribute('data-remote-port-state')).toBe('listening');
      expect(row?.querySelector('button')).not.toBeDisabled();
    });
    expect(document.querySelector('[data-remote-ports-forwarded] [data-remote-port-row="80"]')).toBeNull();

    // Retry and verify it moves into forwarded only after reaching running
    await user.click(screen.getByRole('button', { name: 'terminal.detectedPort.forwardShort' }));
    await waitFor(() => {
      expect(invokeStartPortForward).toHaveBeenCalledTimes(2);
    });
    expect(document.querySelector('[data-remote-ports-forwarded] [data-remote-port-row="80"]')).toBeNull();

    act(() => {
      usePortForwardStore.getState().applyRuntime({
        operationId: startedOperationId,
        profileId: testProfile.id,
        configId: 'detected-port:80',
        name: 'Port 80',
        kind: 'local',
        mode: 'manual',
        status: 'running',
        startedAt: 3000,
        bytesSent: 0,
        bytesReceived: 0,
      });
    });

    await waitFor(() => {
      expect(document.querySelector('[data-remote-ports-forwarded] [data-remote-port-row="80"]')).not.toBeNull();
    });
    expect(
      screen.getByText('terminal.detectedPort.summary:{"forwarded":2,"total":2}'),
    ).toBeInTheDocument();
  });

  it('renders cleanly in side-collapsed layout without native title attributes', () => {
    useTerminalStore.setState({
      detectedPortsBySession: {
        [connectedSession.sessionId]: [
          { port: 18080, scheme: 'http', detectedAt: 100, processName: 'python3', source: 'helper', isBaseline: false },
        ],
      },
    });
    const { container } = render(
      <RemotePortsPopoverMenu session={connectedSession} layout="side-collapsed" />,
    );
    const trigger = container.querySelector('[data-remote-ports-trigger]');
    expect(trigger).not.toBeNull();
    expect(container.querySelector('[title]')).toBeNull();
  });
});
