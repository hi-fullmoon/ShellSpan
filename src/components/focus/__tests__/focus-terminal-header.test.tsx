import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { initI18n, t } from '@/locales';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useFocusStore } from '@/stores/focusStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { FocusTerminalHeader } from '../focus-terminal-header';

beforeAll(async () => {
  await initI18n('zh-CN');
});

afterEach(() => {
  useFocusStore.setState({
    enabled: false,
    hasOpened: false,
    activeLane: 'terminal',
    terminalOpen: true,
    terminalOpenByLane: { project: false, terminal: true },
    rightPaneTab: 'terminal',
    rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
    changesTarget: null,
    targetSessionId: null,
    conversationSessionId: null,
  });
  useTerminalStore.setState({
    sessions: [],
    activeSessionId: null,
  });
});

describe('FocusTerminalHeader', () => {
  it('shows the viewed terminal identity, status, and collapse control without Agent target chrome', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'prod-1',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    useTerminalStore.getState().setActiveSession('s1');
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      targetSessionId: null,
    });

    render(
      <TooltipProvider>
        <FocusTerminalHeader />
      </TooltipProvider>,
    );

    expect(screen.getByRole('heading', { name: 'prod-1' })).toBeVisible();
    expect(screen.getByText('root@10.0.0.1:22 · 已连接')).toBeVisible();
    expect(screen.queryByText('Agent 目标')).toBeNull();
    expect(screen.queryByText('非 Agent 目标')).toBeNull();
    expect(screen.queryByRole('button', { name: '设为 Agent 目标' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: t('focus.collapseTerminal') }));
    expect(useFocusStore.getState().terminalOpen).toBe(false);
  });

  it('shows fallback terminal title when no terminal tab is open', () => {
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      terminalOpen: true,
      targetSessionId: null,
    });

    render(
      <TooltipProvider>
        <FocusTerminalHeader />
      </TooltipProvider>,
    );

    expect(screen.getByRole('heading', { name: t('section.terminal') })).toBeVisible();
    expect(screen.getByText(t('terminal.empty'))).toBeVisible();
  });

  it('switches between Changes and Terminal tabs with click and keyboard, showing diff count and totals', () => {
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'changes',
      rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
    });

    const summary = {
      files: [
        {
          path: 'src/app.js',
          added: 20,
          removed: 3,
          kind: 'modified' as const,
          tool: {} as never,
          tools: [],
          baseText: null,
        },
        {
          path: 'src/store.js',
          added: 12,
          removed: 0,
          kind: 'modified' as const,
          tool: {} as never,
          tools: [],
          baseText: null,
        },
      ],
      totalAdded: 32,
      totalRemoved: 3,
    };

    render(
      <TooltipProvider>
        <FocusTerminalHeader changesSummary={summary} />
      </TooltipProvider>,
    );

    const changesTab = screen.getByRole('tab', { name: /变更/ });
    const terminalTab = screen.getByRole('tab', { name: /终端/ });
    expect(changesTab).toHaveAttribute('aria-selected', 'true');
    expect(terminalTab).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByText('+32')).toBeVisible();
    expect(screen.getByText('-3')).toBeVisible();
    expect(screen.getByRole('button', { name: t('focus.collapseChanges') })).toBeVisible();

    fireEvent.keyDown(changesTab, { key: 'ArrowRight' });
    expect(useFocusStore.getState().rightPaneTab).toBe('terminal');
    expect(terminalTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: t('focus.collapseTerminal') })).toBeVisible();

    fireEvent.click(changesTab);
    expect(useFocusStore.getState().rightPaneTab).toBe('changes');
  });
});
