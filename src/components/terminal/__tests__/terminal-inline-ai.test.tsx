import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { changeLocale } from '@/locales';
import * as tauriIpc from '@/lib/ipc/tauri';
import * as aiTerminalInsert from '@/components/ai/workspace/ai-terminal-insert';
import { appendTerminalOutput, clearTerminalOutput } from '@/lib/terminal/terminal-output-buffer';
import { useAppStore } from '@/stores/appStore';
import type { TerminalSession } from '@/stores/terminalStore';
import { TerminalInlineAi } from '../terminal-inline-ai';

function makeSession(overrides: Partial<TerminalSession> = {}): TerminalSession {
  return {
    sessionId: 'term-inline-1',
    title: 'root@175.178.66.45',
    host: '175.178.66.45',
    port: 22,
    username: 'root',
    status: 'connected',
    currentDirectory: '/etc/ssh',
    ...overrides,
  };
}

function renderInlineAi(
  overrides: Partial<TerminalSession> = {},
  onClose = vi.fn(),
  terminal?: Terminal | null,
) {
  const containerRef = createRef<HTMLDivElement>();
  const session = makeSession(overrides);
  const view = render(
    <TooltipProvider>
      <div ref={containerRef} style={{ position: 'relative', height: 480, width: 640 }}>
        <TerminalInlineAi
          session={session}
          terminal={terminal}
          containerRef={containerRef}
          onClose={onClose}
        />
      </div>
    </TooltipProvider>,
  );
  return { ...view, onClose, session };
}

describe('TerminalInlineAi', () => {
  beforeEach(async () => {
    useAppStore.setState({
      locale: 'zh-CN',
      terminalColorScheme: 'app',
      terminalColorOverrides: {},
    });
    await changeLocale('zh-CN');
    clearTerminalOutput('term-inline-1');
    vi.restoreAllMocks();
  });

  afterEach(() => {
    clearTerminalOutput('term-inline-1');
    vi.restoreAllMocks();
  });

  it('supports single-input generate -> refine with diff -> empty Enter fill flow', async () => {
    const generateSpy = vi.spyOn(tauriIpc, 'invokeGenerateTerminalCommand')
      .mockImplementationOnce(async (input, onDelta) => {
        expect(input.prompt).toBe('查看监听端口');
        expect(input.previousCommand).toBeUndefined();
        onDelta('{"command":"ss -tl');
        return {
          type: 'completed',
          command: 'ss -tlnp',
          explanation: '查看本机 TCP 监听端口',
          multiStep: false,
          modelId: 'gpt-4o-mini',
          routeName: 'Default',
        };
      })
      .mockImplementationOnce(async (input) => {
        expect(input.prompt).toBe('改为重启 sshd');
        expect(input.previousCommand).toBe('ss -tlnp');
        return {
          type: 'completed',
          command: 'systemctl restart sshd',
          explanation: '重启 sshd 服务使配置生效',
          multiStep: false,
          modelId: 'gpt-4o-mini',
          routeName: 'Default',
        };
      });
    const insertSpy = vi.spyOn(aiTerminalInsert, 'insertCommandIntoTerminal').mockReturnValue(true);

    const { onClose } = renderInlineAi();
    const input = screen.getByRole('textbox');

    // Step 1: initial generate
    fireEvent.change(input, { target: { value: '查看监听端口' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByText('ss -tlnp')).toBeInTheDocument();
    });
    expect(screen.queryByText('含变更')).not.toBeInTheDocument();
    expect(input).toHaveValue('');
    // Only the compact footer CTA should be rendered when result exists and input is empty.
    expect(screen.queryByRole('button', { name: '微调' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '填入 ↵' })).toBeInTheDocument();

    // Step 2: follow-up refinement in the same input
    fireEvent.change(input, { target: { value: '改为重启 sshd' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByText('重启 sshd 服务使配置生效')).toBeInTheDocument();
    });
    expect(screen.getByText('含变更')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '隐藏改动' })).toBeInTheDocument();

    // Step 3: empty Enter fills terminal prompt (never auto-executes) and closes
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(insertSpy).toHaveBeenCalledWith('term-inline-1', 'systemctl restart sshd');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(generateSpy).toHaveBeenCalledTimes(2);
  });

  it('shows route configuration error with AI settings shortcut and supports Agent handoff', async () => {
    vi.spyOn(tauriIpc, 'invokeGenerateTerminalCommand').mockResolvedValueOnce({
      type: 'failed',
      code: 'NO_AI_ROUTE_CONFIGURED',
    });
    const openSettingsSpy = vi.spyOn(useAppStore.getState(), 'openSettings').mockImplementation(() => {});

    const { onClose } = renderInlineAi();
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '查磁盘' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByText('尚未配置可用的 AI 模型路由')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '打开 AI 设置' }));
    expect(openSettingsSpy).toHaveBeenCalledWith('ai');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows redacted credential badge and hands off multi-step tasks to sidebar Agent', async () => {
    appendTerminalOutput('term-inline-1', 'API_TOKEN=sk-live-secret-1234567890abcdef\r\n');
    vi.spyOn(tauriIpc, 'invokeGenerateTerminalCommand').mockResolvedValueOnce({
      type: 'completed',
      command: 'uptime',
      explanation: '先看当前负载，建议交由右侧 Agent 深度排查',
      multiStep: true,
      modelId: 'gpt-4o-mini',
      routeName: 'Default',
    });
    const handoffSpy = vi.spyOn(aiTerminalInsert, 'sendTerminalTextToAi').mockImplementation(() => {});

    const { onClose } = renderInlineAi();
    expect(screen.getByText('已脱敏 1')).toBeInTheDocument();

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '全面排查为什么系统卡顿' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '转交 Agent 排查 ↗' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '转交 Agent 排查 ↗' }));
    expect(handoffSpy).toHaveBeenCalledWith(
      'term-inline-1',
      expect.stringContaining('全面排查为什么系统卡顿'),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('aborts in-flight generation on Escape', async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(tauriIpc, 'invokeGenerateTerminalCommand').mockImplementationOnce(
      (_input, _onDelta, signal) => {
        capturedSignal = signal;
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ type: 'failed', code: 'CANCELLED' }), { once: true });
        });
      },
    );

    const { onClose } = renderInlineAi();
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '查进程' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(capturedSignal?.aborted).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('toggles closed on the inline AI shortcut and blocks insertion in alternate screen', async () => {
    vi.spyOn(tauriIpc, 'invokeGenerateTerminalCommand').mockResolvedValueOnce({
      type: 'completed',
      command: 'ss -tlnp',
      explanation: '查看监听端口',
      multiStep: false,
      modelId: 'gpt-4o-mini',
      routeName: 'Default',
    });
    const insertSpy = vi.spyOn(aiTerminalInsert, 'insertCommandIntoTerminal').mockReturnValue(true);
    const altTerminal = {
      rows: 24,
      buffer: { active: { type: 'alternate', cursorY: 10 } },
    } as unknown as Terminal;

    const { onClose } = renderInlineAi({}, vi.fn(), altTerminal);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '查端口' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByText('ss -tlnp')).toBeInTheDocument();
    });

    // Alternate screen must block insertion even on empty Enter.
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(insertSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Pressing the configured inline AI shortcut again closes the overlay.
    fireEvent.keyDown(input, { key: 'i', ctrlKey: true, metaKey: true });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('refreshes redacted credential count live when new terminal output arrives', async () => {
    renderInlineAi();
    expect(screen.queryByText(/已脱敏/)).not.toBeInTheDocument();

    act(() => {
      appendTerminalOutput('term-inline-1', 'API_TOKEN=sk-live-secret-1234567890abcdef\r\n');
    });

    await waitFor(() => {
      expect(screen.getByText('已脱敏 1')).toBeInTheDocument();
    });
  });

  it('matches terminal overlay geometry, compact controls, and terminal color scheme', async () => {
    useAppStore.setState({ terminalColorScheme: 'dracula', terminalColorOverrides: {} });
    vi.spyOn(tauriIpc, 'invokeGenerateTerminalCommand').mockResolvedValueOnce({
      type: 'failed',
      code: 'NO_AI_ROUTE_CONFIGURED',
    });

    const { container } = renderInlineAi();
    const card = container.querySelector<HTMLElement>('[data-terminal-inline-ai]');
    expect(card).not.toBeNull();
    expect(card).toHaveClass('rounded-lg', 'shadow-md', 'bg-app-surface');
    expect(card?.style.getPropertyValue('--background')).toBe('#282a36');
    expect(card?.style.getPropertyValue('--foreground')).toBe('#e5e5df');
    expect(card?.style.getPropertyValue('--app-surface')).toContain('#282a36');

    const input = screen.getByRole('textbox');
    expect(input).toHaveClass('text-xs');

    const closeButton = screen.getByRole('button', { name: '关闭行内 AI' });
    expect(closeButton).not.toHaveClass('rounded-full');

    fireEvent.change(input, { target: { value: '查磁盘' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('尚未配置可用的 AI 模型路由');
    });

    // Container-query responsive classes keep narrow split panes compact and use icon-only action buttons.
    expect(card).toHaveClass('@container/inline-ai', 'left-2', 'max-h-[calc(100%-1rem)]', 'flex-col');
    expect(screen.getByText('仅回填，不自动执行')).toHaveClass('@max-[280px]/inline-ai:hidden');

    const contextToggle = screen.getByRole('checkbox', { name: '附带终端输出' });
    expect(contextToggle).toBeChecked();
    fireEvent.click(contextToggle);
    expect(contextToggle).not.toBeChecked();

    // Clicking the top input row chrome outside buttons refocuses the input.
    closeButton.focus();
    expect(document.activeElement).toBe(closeButton);
    const inputRow = input.parentElement;
    expect(inputRow).not.toBeNull();
    fireEvent.mouseDown(inputRow!);
    expect(document.activeElement).toBe(input);
  });
});
