import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiToolRow } from '@/components/ai/workspace/ai-tool-presentation';
import { TooltipProvider } from '@/components/ui/tooltip';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { OPEN_AGENT_SESSION_EVENT, OPEN_CONNECTION_DRAFT_EVENT } from '@/lib/app-actions/types';
import { linkAppActionToTerminal, resetAppActionTerminalLinks } from '@/lib/app-actions/registry';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useToastStore } from '@/stores/toastStore';

function createToolNode(overrides: Partial<AiConversationNodeOf<'tool'>>): AiConversationNodeOf<'tool'> {
  return {
    kind: 'tool',
    key: 'tool-app-1',
    sourceKind: 'agent',
    sessionId: 'session-1',
    turnId: null,
    stepId: null,
    firstSeq: 1,
    lastSeq: 2,
    callId: 'call-app-1',
    name: 'app_navigate',
    nativeName: null,
    title: 'Navigate ShellSpan UI',
    state: 'succeeded',
    effect: 'none',
    detailRef: { kind: 'agentTool', sessionId: 'session-1', callId: 'call-app-1' },
    evidenceRefs: [],
    target: null,
    idempotency: 'conditional',
    approval: null,
    input: { target: 'workbenchTab', workbenchTab: 'logs' },
    output: {
      actionId: 'app-act-1',
      cardId: 'app-card-1',
      cardKind: 'navigation',
      title: 'Open workbench/logs',
      action: {
        type: 'navigateSection',
        section: 'workbench',
        workbenchTab: 'logs',
      },
    },
    summary: 'Dispatched UI navigation: Open workbench/logs',
    error: null,
    durationMs: 12,
    timestamp: '2026-11-27T00:00:00.000Z',
    ...overrides,
  };
}

describe('App control tool presentation', () => {
  beforeAll(async () => {
    await initI18n('en-US');
  });

  beforeEach(() => {
    resetAppActionTerminalLinks();
    useAppStore.setState({
      activeSection: 'terminal',
      activeWorkbenchTab: 'connections',
      settingsDialogOpen: false,
    });
    useTerminalStore.setState({
      sessions: [],
      activeSessionId: null,
    });
    useToastStore.setState({ toasts: [] });
  });

  it('renders a clickable Open button inline on the tool header row without toggling disclosure', () => {
    const { container } = render(<AiToolRow node={createToolNode({})} />);
    const disclosureTrigger = container.querySelector('button.ai-tool-row');
    const actionBar = container.querySelector('[data-app-action-card]');
    expect(disclosureTrigger).not.toBeNull();
    expect(actionBar).not.toBeNull();
    expect(actionBar?.parentElement).toBe(disclosureTrigger?.parentElement);
    expect(disclosureTrigger).toHaveClass('flex-1', 'w-auto');
    expect(disclosureTrigger).toHaveAttribute('aria-expanded', 'false');

    const openButton = screen.getByRole('button', { name: /^Open$/ });
    expect(openButton).toHaveClass('ai-tool-app-action', 'gap-1');
    fireEvent.click(openButton);

    expect(useAppStore.getState().activeSection).toBe('workbench');
    expect(useAppStore.getState().activeWorkbenchTab).toBe('logs');
    expect(disclosureTrigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('renders an Open draft form button for app_propose_action results', () => {
    const draftListener = vi.fn();
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    document.addEventListener(OPEN_CONNECTION_DRAFT_EVENT, draftListener);
    try {
      render(
        <AiToolRow
          node={createToolNode({
            name: 'app_propose_action',
            title: 'Propose ShellSpan form draft',
            output: {
              proposalId: 'app-prop-1',
              actionId: 'app-act-2',
              cardId: 'app-card-2',
              kind: 'connectionProfile',
              summary: 'Add staging server',
              action: {
                type: 'openProposalDraft',
                proposalId: 'app-prop-1',
                kind: 'connectionProfile',
                draft: { name: 'Staging', host: '10.0.1.9', port: 22, username: 'deploy' },
              },
            },
          })}
        />,
      );
      const button = screen.getByRole('button', { name: /open draft form|打开草稿表单/i });
      fireEvent.click(button);
      expect(draftListener).toHaveBeenCalledTimes(1);
    } finally {
      window.requestAnimationFrame = originalRaf;
      document.removeEventListener(OPEN_CONNECTION_DRAFT_EVENT, draftListener);
    }
  });

  it('renders an Open session button for app_session results and dispatches openAgentSession', () => {
    const sessionListener = vi.fn();
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    window.addEventListener(OPEN_AGENT_SESSION_EVENT, sessionListener);
    try {
      render(
        <AiToolRow
          node={createToolNode({
            name: 'app_session',
            title: 'Manage ShellSpan AI session',
            output: {
              sessionAction: 'create',
              sessionId: 'session-new-1',
              title: 'Inspect slow queries',
              started: true,
              promptQueued: true,
              focused: false,
              action: {
                type: 'openAgentSession',
                agentSessionId: 'session-new-1',
              },
            },
          })}
        />,
      );
      const button = screen.getByRole('button', { name: /^Open session$/ });
      const statusEl = screen.getByText('Running').closest('[data-app-session-status="running"]');
      expect(statusEl).not.toBeNull();
      expect(statusEl).toHaveClass('ai-subagent-row-meta', 'gap-1');
      expect(statusEl).not.toHaveAttribute('data-slot', 'badge');
      fireEvent.click(button);
      expect(sessionListener).toHaveBeenCalledTimes(1);
    } finally {
      window.requestAnimationFrame = originalRaf;
      window.removeEventListener(OPEN_AGENT_SESSION_EVENT, sessionListener);
    }
  });

  it('focuses an already-active terminal with deduplicated feedback and warns when closed', () => {
    const focusSpy = vi.fn();
    const registrySpy = vi.spyOn(terminalRegistry, 'get').mockReturnValue({
      focus: focusSpy,
    } as never);
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    try {
      useTerminalStore.setState({
        sessions: [
          {
            sessionId: 'term-1',
            title: '175.178.66.45',
            host: '175.178.66.45',
            port: 22,
            username: 'admin',
            status: 'connected',
          },
        ],
        activeSessionId: 'term-1',
      });

      const { rerender } = render(
        <AiToolRow
          node={createToolNode({
            input: { target: 'terminal', terminalSessionId: 'term-1' },
            output: {
              actionId: 'app-act-term-1',
              cardId: 'app-card-term-1',
              cardKind: 'terminal',
              title: 'Focus terminal',
              subtitle: '175.178.66.45',
              action: {
                type: 'focusTerminal',
                terminalSessionId: 'term-1',
              },
            },
            summary: 'Dispatched UI navigation: Focus terminal (175.178.66.45)',
          })}
        />,
      );

      const openButton = screen.getByRole('button', { name: /^Open$/ });
      fireEvent.click(openButton);
      fireEvent.click(openButton);

      expect(focusSpy).toHaveBeenCalledTimes(2);
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({
          variant: 'info',
          message: 'Focused terminal: 175.178.66.45',
        }),
      ]);

      useToastStore.setState({ toasts: [] });
      useTerminalStore.setState({ sessions: [], activeSessionId: null });
      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-term-missing',
            input: { target: 'terminal', terminalSessionId: 'term-missing' },
            output: {
              actionId: 'app-act-term-missing',
              cardId: 'app-card-term-missing',
              cardKind: 'terminal',
              title: 'Focus terminal',
              subtitle: '175.178.66.45',
              action: {
                type: 'focusTerminal',
                terminalSessionId: 'term-missing',
              },
            },
            summary: 'Dispatched UI navigation: Focus terminal (175.178.66.45)',
          })}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /^Open$/ }));
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({
          variant: 'info',
          message: 'Target terminal is closed or unavailable',
        }),
      ]);
    } finally {
      window.requestAnimationFrame = originalRaf;
      registrySpy.mockRestore();
    }
  });

  it('formats concise localized summaries for app control tools without raw prefixes or IDs', async () => {
    const previousLocale = useAppStore.getState().locale;
    try {
      useAppStore.setState({ locale: 'zh-CN' });
      await initI18n('zh-CN');
      const { container, rerender } = render(
        <AiToolRow
          node={createToolNode({
            input: { target: 'workbenchTab', workbenchTab: 'connections' },
            output: {
              actionId: 'app-act-nav',
              cardId: 'app-card-nav',
              cardKind: 'navigation',
              title: 'Open workbench/connections',
              action: {
                type: 'navigateSection',
                section: 'workbench',
                workbenchTab: 'connections',
              },
            },
            summary: 'Dispatched UI navigation: Open workbench/connections',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('工作台 / 连接管理');
      expect(container.textContent).not.toContain('Dispatched UI navigation');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-inspect-1',
            name: 'app_inspect',
            title: 'Inspect ShellSpan workspace',
            input: { resource: 'profiles' },
            output: { resource: 'profiles', total: 3, items: [{ id: '1' }, { id: '2' }, { id: '3' }] },
            summary: 'Inspected 3 of 3 saved connection profiles',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('已保存连接（3 项）');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-inspect-2',
            name: 'app_inspect',
            title: 'Inspect ShellSpan workspace',
            input: { resource: 'terminals', limit: 1 },
            output: { resource: 'terminals', total: 5, items: [{ sessionId: 'term-1' }] },
            summary: 'Inspected 1 of 5 open terminal sessions',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('已打开终端（1/5 项）');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-nav-host-tool',
            input: { target: 'hostTool', profileId: 'prof-secret-id', hostTool: 'overview' },
            output: {
              actionId: 'app-act-host',
              cardId: 'app-card-host',
              cardKind: 'hostTool',
              title: 'Open host tool (overview)',
              subtitle: 'prof-secret-id',
              action: { type: 'openHostTool', profileId: 'prof-secret-id', tool: 'overview' },
            },
            summary: 'Dispatched UI navigation: Open host tool (overview) (prof-secret-id)',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('主机概览');
      expect(container.querySelector('.ai-disclosure-summary')?.textContent).not.toContain('prof-secret-id');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-nav-agent-security',
            input: { target: 'hostTool', profileId: 'prof-secret-id', hostTool: 'agentSecurity' },
            output: {
              actionId: 'app-act-sec',
              cardId: 'app-card-sec',
              cardKind: 'hostTool',
              title: 'Open Agent Security (Prod)',
              subtitle: 'prof-secret-id',
              action: { type: 'openHostTool', profileId: 'prof-secret-id', tool: 'agentSecurity' },
            },
            summary: 'Dispatched UI navigation: Open Agent Security (Prod) (prof-secret-id)',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('Agent 安全');
      expect(container.querySelector('.ai-disclosure-summary')?.textContent).not.toContain('prof-secret-id');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-nav-sftp',
            input: { target: 'sftpPath', profileId: 'prof-1', path: '/var/log/nginx' },
            output: {
              actionId: 'app-act-sftp',
              cardId: 'app-card-sftp',
              cardKind: 'sftpPath',
              title: 'Open SFTP prod',
              subtitle: '/var/log/nginx',
              action: { type: 'openSftpPath', profileId: 'prof-1', path: '/var/log/nginx' },
            },
            summary: 'Dispatched UI navigation: Open SFTP prod (/var/log/nginx)',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('SFTP · prod (/var/log/nginx)');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-terminal',
            name: 'app_terminal',
            title: 'Manage ShellSpan terminal',
            input: { action: 'openLocal' },
            output: {
              actionId: 'app-act-local',
              cardId: 'app-card-local',
              cardKind: 'terminal',
              title: 'Open local terminal',
              action: { type: 'openLocalTerminal' },
            },
            summary: 'Dispatched terminal action: Open local terminal',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('本地终端');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-session',
            name: 'app_session',
            title: 'Manage ShellSpan AI session',
            input: { action: 'create', title: '排查慢查询' },
            output: {
              sessionAction: 'create',
              sessionId: 'session-new-2',
              title: '排查慢查询',
              action: { type: 'openAgentSession', agentSessionId: 'session-new-2' },
            },
            summary: "Created and started independent AI session '排查慢查询' (session-new-2)",
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('新建会话 · 排查慢查询');

      await act(async () => {
        useAppStore.setState({ locale: 'en-US' });
        await initI18n('en-US');
      });
      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-nav-settings-en',
            input: { target: 'settings', settingsSection: 'appearance' },
            output: {
              actionId: 'app-act-settings',
              cardId: 'app-card-settings',
              cardKind: 'navigation',
              title: 'Open settings/appearance',
              action: { type: 'navigateSettings', settingsSection: 'appearance' },
            },
            summary: 'Dispatched UI navigation: Open settings/appearance',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('Settings / Appearance');
    } finally {
      await act(async () => {
        useAppStore.setState({ locale: previousLocale });
        await initI18n('en-US');
      });
    }
  });

  it('shows a tooltip when a collapsed tool summary is truncated and wraps the summary when expanded', async () => {
    const longSummary = 'inspect-service-health-and-collect-extended-diagnostics-from-production-cluster-node-01';
    const { container } = render(
      <TooltipProvider delay={0}>
        <AiToolRow
          node={createToolNode({
            key: 'tool-long-summary',
            name: 'custom_check',
            title: 'Custom check',
            input: { summary: longSummary },
            output: { ok: true },
            summary: longSummary,
          })}
        />
      </TooltipProvider>,
    );

    const trigger = container.querySelector('button.ai-tool-row') as HTMLButtonElement;
    const mainEl = container.querySelector('.ai-tool-row-main') as HTMLSpanElement;
    const summaryEl = container.querySelector('.ai-disclosure-summary') as HTMLSpanElement;
    expect(mainEl).toHaveClass('flex', 'items-center');
    expect(summaryEl).toHaveClass('truncate');

    Object.defineProperty(summaryEl, 'clientWidth', { configurable: true, value: 120 });
    Object.defineProperty(summaryEl, 'scrollWidth', { configurable: true, value: 360 });

    fireEvent.mouseEnter(trigger);
    fireEvent.focus(trigger);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent(longSummary);
    });

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).toHaveClass('items-start');
    expect(mainEl).toHaveClass('block', 'pl-1', '-indent-1');
    expect(mainEl).not.toHaveClass('flex');
    expect(mainEl.firstElementChild).toHaveClass('indent-0');
    expect(summaryEl).not.toHaveClass('truncate');
    expect(summaryEl).toHaveClass('inline', 'whitespace-normal');
    await waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
    });
  });

  it('does not show a tooltip when a collapsed tool summary fits without truncation', async () => {
    const shortSummary = 'short summary';
    const { container } = render(
      <TooltipProvider delay={0}>
        <AiToolRow
          node={createToolNode({
            key: 'tool-short-summary',
            name: 'custom_check',
            title: 'Custom check',
            input: { summary: shortSummary },
            output: { ok: true },
            summary: shortSummary,
          })}
        />
      </TooltipProvider>,
    );

    const trigger = container.querySelector('button.ai-tool-row') as HTMLButtonElement;
    const summaryEl = container.querySelector('.ai-disclosure-summary') as HTMLSpanElement;
    Object.defineProperty(summaryEl, 'clientWidth', { configurable: true, value: 240 });
    Object.defineProperty(summaryEl, 'scrollWidth', { configurable: true, value: 90 });

    fireEvent.mouseEnter(trigger);
    fireEvent.focus(trigger);
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
  });

  it('focuses the linked terminal for app_terminal connectProfile and reconnects only after it is closed', async () => {
    const previousLocale = useAppStore.getState().locale;
    const focusSpy = vi.fn();
    const registrySpy = vi.spyOn(terminalRegistry, 'get').mockReturnValue({
      focus: focusSpy,
    } as never);
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    const connectListener = vi.fn((event: Event) => {
      const detail = (event as CustomEvent<{
        profileId?: string;
        onAttemptStarted?: (attemptId: string) => void;
      }>).detail;
      useTerminalStore.getState().beginConnectionAttempt({
        title: '175.178.66.45',
        host: '175.178.66.45',
        port: 22,
        username: 'admin',
        profileId: detail.profileId,
      }, 'term-admin-reconnected');
      detail.onAttemptStarted?.('term-admin-reconnected');
    });
    document.addEventListener('shellspan:connect-profile', connectListener);

    try {
      await act(async () => {
        useAppStore.setState({ locale: 'en-US' });
        await initI18n('en-US');
      });
      useProfileStore.setState({
        profiles: [
          {
            id: 'prof-admin',
            name: '175.178.66.45',
            host: '175.178.66.45',
            port: 22,
            username: 'admin',
            authMethod: 'password',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        initialized: true,
      });
      useTerminalStore.setState({
        sessions: [
          {
            sessionId: 'term-root',
            title: '175.178.66.45',
            host: '175.178.66.45',
            port: 22,
            username: 'root',
            profileId: 'prof-root',
            status: 'connected',
          },
          {
            sessionId: 'term-admin',
            title: '175.178.66.45',
            host: '175.178.66.45',
            port: 22,
            username: 'admin',
            profileId: 'prof-admin',
            status: 'connected',
          },
        ],
        activeSessionId: 'term-root',
      });
      linkAppActionToTerminal('app-act-admin', 'term-admin');

      render(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-connect-admin',
            name: 'app_terminal',
            title: 'Manage ShellSpan terminal',
            input: { action: 'openProfile', profileId: 'prof-admin' },
            output: {
              actionId: 'app-act-admin',
              cardId: 'app-card-admin',
              cardKind: 'terminal',
              title: 'Connect SSH terminal',
              subtitle: '175.178.66.45 (admin@175.178.66.45:22)',
              action: {
                type: 'connectTerminalProfile',
                profileId: 'prof-admin',
              },
            },
            summary: 'Dispatched terminal action: Connect SSH terminal (175.178.66.45)',
          })}
        />,
      );

      // Linked terminal is open: button says "Go to terminal" and focuses it instead of opening a new connection.
      const goToButton = screen.getByRole('button', { name: /^Go to terminal$/ });
      fireEvent.click(goToButton);
      expect(connectListener).not.toHaveBeenCalled();
      expect(useTerminalStore.getState().activeSessionId).toBe('term-admin');
      expect(focusSpy).toHaveBeenCalledTimes(1);

      // Clicking again while already active shows deduplicated feedback and still does not reconnect.
      fireEvent.click(goToButton);
      fireEvent.click(goToButton);
      expect(connectListener).not.toHaveBeenCalled();
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({
          variant: 'info',
          message: 'Focused terminal: 175.178.66.45',
        }),
      ]);

      // Closing the linked terminal switches the button to "Reconnect" (and localized "重新连接" in zh-CN).
      act(() => {
        useTerminalStore.getState().removeSession('term-admin');
      });
      const reconnectButton = screen.getByRole('button', { name: /^Reconnect$/ });
      await act(async () => {
        useAppStore.setState({ locale: 'zh-CN' });
        await initI18n('zh-CN');
      });
      expect(screen.getByRole('button', { name: /^重新连接$/ })).toBe(reconnectButton);
      fireEvent.click(reconnectButton);
      expect(connectListener).toHaveBeenCalledTimes(1);

      // Once reconnected and re-linked, the button returns to "前往终端" and stops reconnecting.
      const reLinkedButton = screen.getByRole('button', { name: /^前往终端$/ });
      fireEvent.click(reLinkedButton);
      expect(connectListener).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        useAppStore.setState({ locale: previousLocale });
        await initI18n(previousLocale);
      });
      window.requestAnimationFrame = originalRaf;
      document.removeEventListener('shellspan:connect-profile', connectListener);
      registrySpy.mockRestore();
    }
  });
});
