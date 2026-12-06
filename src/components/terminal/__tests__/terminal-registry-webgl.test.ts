import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableRealCanvas } from '@/tests/real-canvas';
import { useAppStore } from '@/stores/appStore';
import { useTerminalBroadcastStore } from '@/stores/terminalBroadcastStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useToastStore } from '@/stores/toastStore';
import { terminalRegistry, type TerminalDisplayPreferences } from '../registry/terminal-registry';

class RO {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = (globalThis.ResizeObserver ?? RO) as typeof ResizeObserver;

interface MockWebglAddonInstance {
  id: number;
  activated: boolean;
  disposed: boolean;
  triggerContextLoss: () => void;
  activate: () => void;
  dispose: () => void;
  onContextLoss: (listener: () => void) => { dispose: () => void };
}

const mockWebglState = vi.hoisted(() => ({
  nextId: 1,
  instances: [] as MockWebglAddonInstance[],
}));

vi.mock('@xterm/addon-webgl', () => {
  class MockWebglAddon {
    readonly id: number;
    activated = false;
    disposed = false;
    private readonly contextLossListeners = new Set<() => void>();

    constructor() {
      this.id = mockWebglState.nextId++;
      mockWebglState.instances.push(this);
    }

    activate(): void {
      this.activated = true;
    }

    onContextLoss(listener: () => void): { dispose: () => void } {
      this.contextLossListeners.add(listener);
      return { dispose: () => this.contextLossListeners.delete(listener) };
    }

    triggerContextLoss(): void {
      for (const listener of [...this.contextLossListeners]) {
        listener();
      }
    }

    dispose(): void {
      this.disposed = true;
    }
  }
  return { WebglAddon: MockWebglAddon };
});

vi.mock('@/lib/ipc/tauri', () => ({
  invokeGetSessionStatus: vi.fn().mockResolvedValue({
    sessionId: 's1',
    status: 'connected',
    message: 'ready',
  }),
  invokeGetTerminalDisplaySnapshot: vi.fn().mockResolvedValue({
    throughSequence: 0,
    rows: 24,
    columns: 80,
    contents: '',
  }),
  listenToTerminalDisplay: vi.fn().mockResolvedValue(() => {}),
  invokeMarkSessionReady: vi.fn().mockResolvedValue(undefined),
  invokeSetSessionOutputPaused: vi.fn().mockResolvedValue(undefined),
  invokeWriteSession: vi.fn().mockResolvedValue(undefined),
  invokeWriteSessionBytes: vi.fn().mockResolvedValue(undefined),
  invokeResizeSession: vi.fn().mockResolvedValue(undefined),
  invokeOpenUrl: vi.fn().mockResolvedValue(undefined),
  invokeRevealPath: vi.fn().mockResolvedValue(undefined),
  listenToSshData: vi.fn().mockResolvedValue(() => {}),
  listenToSshStatus: vi.fn().mockResolvedValue(() => {}),
  listenToSshClosed: vi.fn().mockResolvedValue(() => {}),
  listenToTerminalPromptOrigin: vi.fn().mockResolvedValue(() => {}),
  invokeRespondTerminalPromptOrigin: vi.fn().mockResolvedValue(undefined),
}));

const BASE_PREFERENCES: TerminalDisplayPreferences = {
  fontSize: 14,
  fontFamily: 'system',
  webglRenderer: false,
  cursorBlink: true,
  cursorStyle: 'block',
  scrollback: 10000,
  colorScheme: 'app',
  autoReconnect: false,
  lineHeight: 1,
  letterSpacing: 0,
  urlDetection: true,
  bellStyle: 'none',
};

function createController(sessionId: string) {
  return terminalRegistry.create(
    sessionId,
    vi.fn(),
    vi.fn(),
    () => 'connected',
    vi.fn(),
  );
}

describe('terminalRegistry WebGL lifecycle', () => {
  beforeAll(enableRealCanvas);

  beforeEach(() => {
    useTerminalBroadcastStore.getState().configure('off');
    useTerminalStore.setState({ sessions: [] });
    useToastStore.setState({ toasts: [] });
    useAppStore.getState().setActiveSection('terminal');
    terminalRegistry.disposeAll();
    terminalRegistry.updateOptions(BASE_PREFERENCES);
    mockWebglState.instances.length = 0;
    mockWebglState.nextId = 1;
    vi.clearAllMocks();
  });

  it('keeps WebGL addons alive across detach and reattach during tab switches', async () => {
    terminalRegistry.updateOptions({ ...BASE_PREFERENCES, webglRenderer: true });

    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      const first = createController('tab-1');
      const second = createController('tab-2');

      first.attach(host);
      await vi.waitFor(() => {
        expect(mockWebglState.instances).toHaveLength(1);
        expect(mockWebglState.instances[0].activated).toBe(true);
      });

      first.detach();
      second.attach(host);
      // Cached constructor activates synchronously inside attach(), before paint.
      expect(mockWebglState.instances).toHaveLength(2);
      expect(mockWebglState.instances[0].disposed).toBe(false);
      expect(mockWebglState.instances[1].activated).toBe(true);

      second.detach();
      first.attach(host);
      expect(mockWebglState.instances).toHaveLength(2);
      expect(mockWebglState.instances[0].disposed).toBe(false);
      expect(mockWebglState.instances[1].disposed).toBe(false);
    } finally {
      host.remove();
    }
  });

  it('evicts the least-recently-used detached WebGL addon above the pool limit and recreates it synchronously on reattach', async () => {
    terminalRegistry.updateOptions({ ...BASE_PREFERENCES, webglRenderer: true });

    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      const controllers = Array.from({ length: 7 }, (_, index) => createController(`tab-${index + 1}`));
      controllers[0].attach(host);
      await vi.waitFor(() => expect(mockWebglState.instances).toHaveLength(1));

      for (let index = 1; index < controllers.length; index++) {
        controllers[index - 1].detach();
        controllers[index].attach(host);
      }

      const live = mockWebglState.instances.filter((instance) => !instance.disposed);
      expect(live).toHaveLength(6);
      expect(mockWebglState.instances[0].disposed).toBe(true);

      // Switching back to the evicted tab recreates WebGL synchronously inside attach()
      // and evicts the next oldest detached tab (tab-2).
      controllers[6].detach();
      controllers[0].attach(host);
      expect(mockWebglState.instances).toHaveLength(8);
      expect(mockWebglState.instances[7].activated).toBe(true);
      expect(mockWebglState.instances[1].disposed).toBe(true);
      expect(mockWebglState.instances.filter((instance) => !instance.disposed)).toHaveLength(6);
    } finally {
      host.remove();
    }
  });

  it('never evicts attached split panes when trimming detached WebGL addons', async () => {
    terminalRegistry.updateOptions({ ...BASE_PREFERENCES, webglRenderer: true });

    const hosts = Array.from({ length: 7 }, () => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      return host;
    });
    try {
      const controllers = hosts.map((host, index) => {
        const controller = createController(`split-${index + 1}`);
        controller.attach(host);
        return controller;
      });
      await vi.waitFor(() => expect(mockWebglState.instances).toHaveLength(7));
      expect(mockWebglState.instances.every((instance) => !instance.disposed)).toBe(true);

      // Detaching one pane trims only detached panes down to the cap.
      controllers[0].detach();
      expect(mockWebglState.instances[0].disposed).toBe(true);
      expect(mockWebglState.instances.slice(1).every((instance) => !instance.disposed)).toBe(true);
    } finally {
      hosts.forEach((host) => host.remove());
    }
  });

  it('disposes both attached and detached WebGL addons when disabled and recovers after context loss', async () => {
    terminalRegistry.updateOptions({ ...BASE_PREFERENCES, webglRenderer: true });

    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      const first = createController('ctx-1');
      const second = createController('ctx-2');

      first.attach(host);
      await vi.waitFor(() => expect(mockWebglState.instances).toHaveLength(1));
      first.detach();
      second.attach(host);
      expect(mockWebglState.instances).toHaveLength(2);

      // Context loss disposes the lost addon; reattaching later cleanly recreates it.
      mockWebglState.instances[0].triggerContextLoss();
      expect(mockWebglState.instances[0].disposed).toBe(true);
      second.detach();
      first.attach(host);
      expect(mockWebglState.instances).toHaveLength(3);
      expect(mockWebglState.instances[2].activated).toBe(true);

      // Disabling WebGL disposes both attached (first) and detached (second) addons.
      terminalRegistry.updateOptions({ ...BASE_PREFERENCES, webglRenderer: false });
      expect(mockWebglState.instances.every((instance) => instance.disposed)).toBe(true);
    } finally {
      host.remove();
    }
  });
});
