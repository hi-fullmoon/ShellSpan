import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import type { TerminalCommandPhase, TerminalInputObservation } from '@/types';
import { createPartialLinePromptWriter } from '@/lib/terminal/partial-line-prompt';
import { NATIVE_INPUT_DISPLAY } from '@/lib/terminal/native-input-display';
import { initI18n } from '@/locales';
import { createAgentTerminalLeaseCoordinator } from '../agent-terminal-lease-coordinator';
import { agentTerminalCommandMeta } from '../agent-terminal-command-meta';
import { agentTerminalLeaseState, type AgentTerminalLeaseView } from '../agent-terminal-lease-state';
import { renderAgentCommandRailTooltip } from '../agent-command-rail-tooltip';
import { installTerminalCommandDecorations } from '../registry/terminal-command-decorations';
import terminalCss from '../../../styles/terminal.css?raw';

const write = (terminal: Terminal, data: string) =>
  new Promise<void>((resolve) => terminal.write(data, resolve));

const flushFrames = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

function createLease(sessionId: string, operationId: string, overrides: Partial<AgentTerminalLeaseView> = {}): AgentTerminalLeaseView {
  return {
    sessionId,
    agentSessionId: 'agent-1',
    taskId: 'task-1',
    operationId,
    acquiredAtUnixMs: Date.now(),
    state: 'acquired',
    commandExecution: true,
    commandPhase: 'typing',
    terminalOwned: true,
    inputBlocked: true,
    takeoverRequested: false,
    takeoverFailed: false,
    requestTakeover() {},
    ...overrides,
  };
}

function createObservation(operationId: string, phase: TerminalCommandPhase, snapshotSequence: number): TerminalInputObservation {
  return {
    snapshotSequence,
    commandInputPending: false,
    nativeRecoveryRequired: false,
    nativeClearPending: false,
    commandObservationUnavailable: false,
    activeCommand: {
      agentSessionId: 'agent-1',
      taskId: 'task-1',
      operationId,
      commandId: `cmd-${operationId}`,
      phase,
      legacyState: 'submitted',
      legacyRevision: 1,
      mayHaveSubmitted: phase === 'submissionAttempted' || phase === 'running' || phase === 'completed',
      fullInputConfirmed: phase !== 'preparing' && phase !== 'typing',
      submissionIntentDurable: false,
      draftCleared: false,
      leaseGeneration: 1,
      sourceRevision: 1,
      safeActions: ['query'],
      sourceMayBeEnqueued: false,
      executionEvidence: phase === 'completed' ? 'endObserved' : 'unknown',
      noAutoReplay: true,
    },
  };
}

describe('installTerminalCommandDecorations', () => {
  let host: HTMLDivElement;
  let resizeCallbacks: Array<() => void>;
  let originalResizeObserver: typeof ResizeObserver | undefined;

  beforeEach(() => {
    agentTerminalLeaseState.clearAll();
    agentTerminalCommandMeta.clearAll();
    host = document.createElement('div');
    document.body.appendChild(host);
    resizeCallbacks = [];
    originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockResizeObserver {
      private callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        resizeCallbacks.push(() => this.callback([], this as unknown as ResizeObserver));
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => {
    agentTerminalLeaseState.clearAll();
    agentTerminalCommandMeta.clearAll();
    host.remove();
    if (originalResizeObserver) {
      globalThis.ResizeObserver = originalResizeObserver;
    } else {
      Reflect.deleteProperty(globalThis, 'ResizeObserver');
    }
    vi.restoreAllMocks();
  });

  it('aligns rail top and height directly to .xterm-rows boxes and updates on screen ResizeObserver without terminal.onResize', async () => {
    const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    terminal.open(host);
    const screen = terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;
    const rowsEl = terminal.element!.querySelector<HTMLElement>('.xterm-rows')!;

    // Simulate stale screen.clientHeight (e.g. 9 rows * 20px = 180px for 10 rows -> 18px/row)
    // while actual DOM rows are rendered at 20px each.
    Object.defineProperty(screen, 'clientHeight', { configurable: true, value: 180 });
    const rowTops = Array.from({ length: 10 }, (_, idx) => idx * 20);
    let rowHeight = 20;
    for (let idx = 0; idx < rowsEl.children.length; idx += 1) {
      const row = rowsEl.children[idx] as HTMLElement;
      Object.defineProperty(row, 'offsetTop', { configurable: true, get: () => rowTops[idx] });
      Object.defineProperty(row, 'offsetHeight', { configurable: true, get: () => rowHeight });
    }

    const decorations = installTerminalCommandDecorations(terminal, 'sess-align');
    try {
      await write(terminal, '\x1b]133;A\x07$ first\r\nline1\r\nline2\r\n\x1b]133;A\x07$ ');
      agentTerminalLeaseState.set(createLease('sess-align', 'op-1'));
      await write(terminal, '');
      await write(terminal, 'ps aux');
      await flushFrames();

      const rail = screen.querySelector<HTMLElement>('.terminal-agent-command');
      expect(rail).not.toBeNull();
      expect(rail?.dataset.state).toBe('typing');
      // Row 3 is at 3 * 20 = 60px (not stale 3 * 18 = 54px).
      expect(rail?.style.top).toBe('60px');
      expect(rail?.style.height).toBe('20px');

      // Font/lineHeight change grows rows to 24px without firing terminal.onResize.
      rowHeight = 24;
      for (let idx = 0; idx < 10; idx += 1) rowTops[idx] = idx * 24;
      resizeCallbacks.forEach((cb) => cb());
      await flushFrames();

      expect(rail?.style.top).toBe('72px');
      expect(rail?.style.height).toBe('24px');

      agentTerminalLeaseState.update('sess-align', 'op-1', (current) => ({ ...current, commandPhase: 'running' }));
      await write(terminal, '\r\n\x1b]133;C\x07output\r\n');
      agentTerminalLeaseState.clear('sess-align', 'op-1');
      await write(terminal, '');
      await flushFrames();

      expect(rail?.dataset.state).toBe('settled');
      expect(rail?.style.top).toBe('72px');
      expect(rail?.style.height).toBe('24px');
    } finally {
      decorations.dispose();
      terminal.dispose();
    }
  });

  it('retains the command rail when backendObservation reaches completed before lease release', async () => {
    const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    terminal.open(host);
    const screen = terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;
    Object.defineProperty(screen, 'clientHeight', { configurable: true, value: 200 });

    const decorations = installTerminalCommandDecorations(terminal, 'sess-fast', NATIVE_INPUT_DISPLAY);
    const enter = `\x1b]${NATIVE_INPUT_DISPLAY.oscIdentifier};${NATIVE_INPUT_DISPLAY.enterPayload}\x07`;
    const exit = `\x1b]${NATIVE_INPUT_DISPLAY.oscIdentifier};${NATIVE_INPUT_DISPLAY.exitPayload}\x07`;
    const capture = `\x1b]1337;ShellSpanCapture=${'a'.repeat(64)}\x07`;

    try {
      await write(terminal, '\x1b]133;A\x07[root@host ~]# ');
      agentTerminalLeaseState.set(createLease('sess-fast', 'op-fast'));
      await write(terminal, '');
      // Backend observation lands during typing, then fast command jumps straight to completed
      // without updating lease.commandPhase to 'running'.
      agentTerminalLeaseState.observe('sess-fast', 'term-1', 1, createObservation('op-fast', 'typing', 1));
      agentTerminalLeaseState.observe('sess-fast', 'term-1', 1, createObservation('op-fast', 'completed', 2));
      expect(agentTerminalLeaseState.get('sess-fast')?.commandPhase).toBe('typing');

      // Lease releases before delayed PTY bytes finish parsing.
      agentTerminalLeaseState.clear('sess-fast', 'op-fast');
      await write(terminal, `${enter}uptime\r\n${exit}${capture}up 10 days\r\n`);
      await flushFrames();

      const rails = screen.querySelectorAll<HTMLElement>('.terminal-agent-command');
      expect(rails).toHaveLength(1);
      expect(rails[0]?.dataset.state).toBe('settled');
    } finally {
      decorations.dispose();
      terminal.dispose();
    }
  });

  it('orders lease barriers through the supplied PartialLinePromptWriter behind queued OSC 133;A prompts', async () => {
    const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    terminal.open(host);
    const screen = terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;
    Object.defineProperty(screen, 'clientHeight', { configurable: true, value: 200 });

    const writer = createPartialLinePromptWriter(terminal);
    const decorations = installTerminalCommandDecorations(
      terminal,
      'sess-writer',
      NATIVE_INPUT_DISPLAY,
      (cb) => writer.write('', cb),
    );
    const enter = `\x1b]${NATIVE_INPUT_DISPLAY.oscIdentifier};${NATIVE_INPUT_DISPLAY.enterPayload}\x07`;
    const exit = `\x1b]${NATIVE_INPUT_DISPLAY.oscIdentifier};${NATIVE_INPUT_DISPLAY.exitPayload}\x07`;
    const capture = `\x1b]1337;ShellSpanCapture=${'b'.repeat(64)}\x07`;

    try {
      // Queue partial line + OSC 133;A prompt through PartialLinePromptWriter;
      // the lease arrives synchronously while the writer is paused at its OSC 133;A barrier.
      writer.write('partial-without-newline\x1b]133;A\x07[root@host ~]# ');
      agentTerminalLeaseState.set(createLease('sess-writer', 'op-ordered'));
      writer.write(`${enter}free -h\r\n${exit}${capture}Mem: 4Gi\r\n`);
      agentTerminalLeaseState.update('sess-writer', 'op-ordered', (current) => ({ ...current, commandPhase: 'running' }));
      agentTerminalLeaseState.clear('sess-writer', 'op-ordered');

      await new Promise<void>((resolve) => writer.write('', resolve));
      await flushFrames();

      const rails = screen.querySelectorAll<HTMLElement>('.terminal-agent-command');
      expect(rails).toHaveLength(1);
      // Prompt was advanced past row 0 ("partial-without-newline") onto row 1.
      expect(rails[0]?.style.top).toBe('20px');
      expect(rails[0]?.style.height).toBe('20px');
    } finally {
      writer.dispose();
      decorations.dispose();
      terminal.dispose();
    }
  });

  it('switches data-state from typing to settled as soon as a non-native command is submitted before OSC 133;C', async () => {
    const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    terminal.open(host);
    const screen = terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;
    Object.defineProperty(screen, 'clientHeight', { configurable: true, value: 200 });

    const decorations = installTerminalCommandDecorations(terminal, 'sess-submit-state');
    try {
      await write(terminal, '\x1b]133;A\x07$ ');
      agentTerminalLeaseState.set(createLease('sess-submit-state', 'op-sub'));
      await write(terminal, '');
      await write(terminal, 'sleep 1');
      await flushFrames();

      const rail = screen.querySelector<HTMLElement>('.terminal-agent-command');
      expect(rail?.dataset.state).toBe('typing');

      // Command is submitted (phase -> running), while OSC 133;C has not arrived yet.
      agentTerminalLeaseState.update('sess-submit-state', 'op-sub', (current) => ({ ...current, commandPhase: 'running' }));
      await flushFrames();
      expect(rail?.dataset.state).toBe('settled');
    } finally {
      decorations.dispose();
      terminal.dispose();
    }
  });

  it('retains the rail when lease release and completed observation land in the same state update', async () => {
    const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    terminal.open(host);
    const screen = terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;
    Object.defineProperty(screen, 'clientHeight', { configurable: true, value: 200 });

    const decorations = installTerminalCommandDecorations(terminal, 'sess-atomic-release', NATIVE_INPUT_DISPLAY);
    const enter = `\x1b]${NATIVE_INPUT_DISPLAY.oscIdentifier};${NATIVE_INPUT_DISPLAY.enterPayload}\x07`;
    const exit = `\x1b]${NATIVE_INPUT_DISPLAY.oscIdentifier};${NATIVE_INPUT_DISPLAY.exitPayload}\x07`;
    const capture = `\x1b]1337;ShellSpanCapture=${'c'.repeat(64)}\x07`;

    try {
      await write(terminal, '\x1b]133;A\x07[root@host ~]# ');
      agentTerminalLeaseState.set(createLease('sess-atomic-release', 'op-atomic'));
      await write(terminal, '');
      // Atomically drop terminalOwned while attaching the completed backend observation.
      agentTerminalLeaseState.update('sess-atomic-release', 'op-atomic', (current) => ({
        ...current,
        terminalOwned: false,
        backendObservation: {
          terminalSessionId: 'term-1',
          terminalGeneration: 1,
          value: createObservation('op-atomic', 'completed', 1),
        },
      }));
      await write(terminal, `${enter}pwd\r\n${exit}${capture}/root\r\n`);
      await flushFrames();

      const rails = screen.querySelectorAll<HTMLElement>('.terminal-agent-command');
      expect(rails).toHaveLength(1);
      expect(rails[0]?.dataset.state).toBe('settled');
    } finally {
      decorations.dispose();
      terminal.dispose();
    }
  });

  it('styles the left-gutter command rail with a clear 3px square-edged bar and high-visibility contrast', () => {
    const railBlock = terminalCss.match(/(?:^|\n)\.terminal-agent-command\s*\{[^}]+\}/)?.[0] ?? '';
    const barBlock = terminalCss.match(/(?:^|\n)\.terminal-agent-command::before\s*\{[^}]+\}/)?.[0] ?? '';
    const tooltipBlock = terminalCss.match(/(?:^|\n)\.terminal-agent-command-tooltip\s*\{[^}]+\}/)?.[0] ?? '';

    expect(railBlock).toContain('left: -12px;');
    expect(railBlock).toContain('width: 3px;');
    expect(railBlock).toContain('pointer-events: none;');
    expect(barBlock).not.toContain('border-radius');
    const mixPercent = Number(
      barBlock.match(/color-mix\(in srgb,\s*var\(--terminal-agent-glow\)\s+([\d.]+)%/)?.[1] ?? 0,
    );
    expect(mixPercent).toBeGreaterThanOrEqual(80);
    expect(tooltipBlock).toContain('left: 0;');
    expect(tooltipBlock).toContain('pointer-events: none;');
  });

  it('shows a detailed right-side tooltip on left-gutter hover, updates live on metadata changes, and dismisses on pointerdown/leave/alternate screen', async () => {
    await initI18n('zh-CN');
    const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    terminal.open(host);
    const termEl = terminal.element!;
    const screen = termEl.querySelector<HTMLElement>('.xterm-screen')!;
    Object.defineProperty(screen, 'clientHeight', { configurable: true, value: 200 });
    vi.spyOn(termEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 600, 208));

    const startedAt = new Date(2026, 11, 27, 10, 33, 4).getTime();
    agentTerminalCommandMeta.setSessionTitle('agent-1', 'Check System Status');
    agentTerminalCommandMeta.recordToolCall(
      'agent-1',
      'op-hover',
      'run_terminal_command',
      { command: 'du -sh /apps/*', explanation: '统计应用目录的磁盘占用', cwd: '/root' },
    );

    const decorations = installTerminalCommandDecorations(
      terminal,
      'sess-hover',
      undefined,
      undefined,
      renderAgentCommandRailTooltip,
    );
    try {
      await write(terminal, '\x1b]133;A\x07[root@host ~]# ');
      agentTerminalLeaseState.set(createLease('sess-hover', 'op-hover', { acquiredAtUnixMs: startedAt }));
      await write(terminal, '');
      await write(terminal, 'du -sh /apps/*');
      await flushFrames();

      const rail = screen.querySelector<HTMLElement>('.terminal-agent-command');
      expect(rail).not.toBeNull();
      vi.spyOn(rail!, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 54, 3, 20));

      // Moving inside the text area (> 14px from left edge) must not open the tooltip.
      termEl.dispatchEvent(new MouseEvent('mousemove', { clientX: 140, clientY: 60, bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 240));
      expect(screen.querySelector('.terminal-agent-command-tooltip')).toBeNull();

      // Moving into the 12px left gutter opens the right-side detailed tooltip after delay.
      termEl.dispatchEvent(new MouseEvent('mousemove', { clientX: 104, clientY: 62, bubbles: true }));
      expect(rail?.dataset.hovered).toBe('true');
      await new Promise((resolve) => setTimeout(resolve, 240));
      await flushFrames();

      const tooltip = screen.querySelector<HTMLElement>('.terminal-agent-command-tooltip');
      expect(tooltip).not.toBeNull();
      expect(tooltip?.dataset.open).toBe('true');
      expect(tooltip?.querySelectorAll('.terminal-agent-command-tooltip-label')).toHaveLength(4);
      expect(tooltip?.textContent).toContain('统计应用目录的磁盘占用');
      expect(tooltip?.textContent).toContain('来源');
      expect(tooltip?.textContent).toContain('Agent · Check System Status');
      expect(tooltip?.textContent).toContain('时间');
      expect(tooltip?.textContent).toContain('10:33:04');
      expect(tooltip?.textContent).toContain('状态');
      expect(tooltip?.textContent).toContain('正在输入…');
      expect(tooltip?.textContent).toContain('目录');
      expect(tooltip?.textContent).toContain('/root');

      // Completing the command and recording tool/result live-updates the open tooltip.
      agentTerminalLeaseState.update('sess-hover', 'op-hover', (current) => ({ ...current, commandPhase: 'running' }));
      await write(terminal, '\r\n\x1b]133;C\x0712M /apps/for-you\r\n');
      agentTerminalLeaseState.clear('sess-hover', 'op-hover');
      agentTerminalCommandMeta.recordToolResult('op-hover', 'run_terminal_command', {
        status: 'completed',
        durationMs: 1240,
        data: { exitCode: 0, cwd: '/apps' },
      });
      await flushFrames();

      expect(tooltip?.textContent).toContain('退出码 0');
      expect(tooltip?.textContent).toContain('1.2s');
      expect(tooltip?.textContent).toContain('/apps');

      // Pointerdown (e.g., starting selection or right-clicking gutter) dismisses immediately.
      termEl.dispatchEvent(new MouseEvent('pointerdown', { clientX: 104, clientY: 62, bubbles: true }));
      expect(screen.querySelector('.terminal-agent-command-tooltip')).toBeNull();
      expect(rail?.dataset.hovered).toBeUndefined();

      // Re-hover then switch to alternate screen: tooltip must disappear.
      termEl.dispatchEvent(new MouseEvent('mousemove', { clientX: 105, clientY: 62, bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 240));
      await flushFrames();
      expect(screen.querySelector('.terminal-agent-command-tooltip')).not.toBeNull();

      await write(terminal, '\x1b[?1049h');
      await flushFrames();
      expect(screen.querySelector('.terminal-agent-command-tooltip')).toBeNull();
    } finally {
      decorations.dispose();
      terminal.dispose();
    }
  });

  it('captures session title, tool explanation, exit code, duration, and cwd from AgentSessionEvent updates', () => {
    const coordinator = createAgentTerminalLeaseCoordinator();
    try {
      coordinator.handleSession({
        version: 5,
        sessionId: 'agent-meta-1',
        seq: 1,
        timeUnixMs: 1700000000000,
        type: 'session/renamed',
        data: { title: 'Inspect Disk Space', previousRevision: 0, clientOperationId: 'rename-1' },
      });
      coordinator.handleSession({
        version: 5,
        sessionId: 'agent-meta-1',
        seq: 2,
        timeUnixMs: 1700000001000,
        type: 'tool/call',
        data: {
          call: {
            callId: 'call-disk-1',
            name: 'run_terminal_command',
            arguments: { command: 'df -h', explanation: '检查各挂载点磁盘使用率\n补充说明', cwd: '/var/log' },
          },
        },
      });
      coordinator.handleSession({
        version: 5,
        sessionId: 'agent-meta-1',
        seq: 3,
        timeUnixMs: 1700000002500,
        type: 'tool/result',
        data: {
          callId: 'call-disk-1',
          name: 'run_terminal_command',
          status: 'completed',
          summary: 'Visible terminal command reached completed.',
          durationMs: 1500,
          data: { exitCode: 0, cwd: '/var/log' },
        },
      });

      const meta = agentTerminalCommandMeta.get('call-disk-1');
      expect(meta).toMatchObject({
        operationId: 'call-disk-1',
        agentSessionId: 'agent-meta-1',
        sessionTitle: 'Inspect Disk Space',
        explanation: '检查各挂载点磁盘使用率',
        status: 'completed',
        exitCode: 0,
        durationMs: 1500,
        cwd: '/var/log',
      });
    } finally {
      coordinator.dispose();
    }
  });
});
