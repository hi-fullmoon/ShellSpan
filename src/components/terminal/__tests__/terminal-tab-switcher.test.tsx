import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import type { TerminalSession } from '@/stores/terminalStore';
import { TerminalTabSwitcher } from '../terminal-tab-switcher';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, values?: Record<string, string | number>) => (
      values?.count === undefined ? key : `${key}:${values.count}`
    ),
  }),
}));

vi.mock('@/hooks/usePlatform', () => ({
  usePlatform: () => 'macos',
}));

const sessions: TerminalSession[] = [
  {
    sessionId: 's1',
    title: 'API server',
    host: 'api.example.com',
    port: 22,
    username: 'deploy',
    status: 'connected',
    pinned: true,
  },
  {
    sessionId: 's2',
    title: 'Worker logs',
    host: 'worker.example.com',
    port: 2202,
    username: 'ops',
    status: 'connecting',
  },
];

describe('TerminalTabSwitcher', () => {
  beforeEach(() => {
    useAppStore.setState({ shortcuts: { ...DEFAULT_SHORTCUTS } });
  });

  it('shows a compact tab list and the configured shortcut', () => {
    render(
      <TerminalTabSwitcher
        sessions={sessions}
        activeSessionId="s1"
        open
        onOpenChange={vi.fn()}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByText('API server')).toBeInTheDocument();
    expect(screen.getByText('Worker logs')).toBeInTheDocument();
    expect(screen.getByText('terminal.tabSwitcher.current')).toHaveAttribute('data-variant', 'secondary');
    expect(screen.getByText('terminal.tabSwitcher.current')).toHaveClass(
      'border-transparent',
      'bg-sky-500/12',
      'text-[10px]',
    );
    expect(screen.getByText('⌘ ⇧ O')).toBeInTheDocument();
    expect(screen.queryByLabelText('terminal.tabSwitcher.preview')).not.toBeInTheDocument();
    expect(screen.getByTestId('terminal-tab-switcher')).toHaveClass(
      'top-[12vh]',
      'translate-y-0',
      'max-w-xl',
    );
  });

  it('filters by host and switches the selected tab with Enter', () => {
    const onOpenChange = vi.fn();
    const onSelect = vi.fn();
    render(
      <TerminalTabSwitcher
        sessions={sessions}
        activeSessionId="s1"
        open
        onOpenChange={onOpenChange}
        onSelect={onSelect}
      />,
    );

    const search = screen.getByRole('searchbox', {
      name: 'terminal.tabSwitcher.searchPlaceholder',
    });
    fireEvent.change(search, { target: { value: 'worker.example.com' } });

    const listbox = screen.getByRole('listbox');
    expect(within(listbox).queryByText('API server')).not.toBeInTheDocument();
    expect(within(listbox).getByText('Worker logs')).toBeInTheDocument();

    fireEvent.keyDown(search, { key: 'Enter' });

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSelect).toHaveBeenCalledWith('s2');
  });

  it('cycles through tabs with arrow keys before switching', () => {
    const onSelect = vi.fn();
    render(
      <TerminalTabSwitcher
        sessions={sessions}
        activeSessionId="s1"
        open
        onOpenChange={vi.fn()}
        onSelect={onSelect}
      />,
    );

    const search = screen.getByRole('searchbox', {
      name: 'terminal.tabSwitcher.searchPlaceholder',
    });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('s2');
  });

  it('cycles through tabs with Ctrl+N and Ctrl+P', () => {
    const onSelect = vi.fn();
    render(
      <TerminalTabSwitcher
        sessions={sessions}
        activeSessionId="s1"
        open
        onOpenChange={vi.fn()}
        onSelect={onSelect}
      />,
    );

    const search = screen.getByRole('searchbox', {
      name: 'terminal.tabSwitcher.searchPlaceholder',
    });
    const dialog = screen.getByRole('dialog');
    const options = screen.getAllByRole('option');

    expect(search.parentElement).toHaveClass('h-10');
    expect(dialog.querySelectorAll('[data-slot="separator"]')).toHaveLength(1);

    fireEvent.keyDown(search, { key: 'n', ctrlKey: true });
    expect(options[1]).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(search, { key: 'p', ctrlKey: true });
    expect(options[0]).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(search, { key: 'j', ctrlKey: true });
    expect(options[1]).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(search, { key: 'k', ctrlKey: true });
    expect(options[0]).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('s1');
  });

  it('highlights the selected tab row with accent styling matching the command palette', () => {
    render(
      <TerminalTabSwitcher
        sessions={sessions}
        activeSessionId="s1"
        open
        onOpenChange={vi.fn()}
        onSelect={vi.fn()}
      />,
    );

    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveAttribute('data-variant', 'ghost');
    expect(options[0]).toHaveClass('bg-accent', 'text-accent-foreground');
    expect(options[1]).toHaveAttribute('data-variant', 'ghost');
    expect(options[1]).not.toHaveClass('bg-accent');

    fireEvent.mouseEnter(options[1]);

    expect(options[1]).toHaveAttribute('data-variant', 'ghost');
    expect(options[1]).toHaveClass('bg-accent', 'text-accent-foreground');
    expect(options[0]).not.toHaveClass('bg-accent');
  });

  it('renders managed sandbox status/network metadata instead of user@local:0, supports workspace search, and syncs open AI panel', () => {
    const previousAiPanel = useAiPanelStore.getState();
    const previousAiSettings = useAiSettingsStore.getState();
    useAiSettingsStore.setState({
      agentSandboxEnabled: true,
      agentSandboxNetworkMode: 'blocked',
      agentSandboxNetworkAllowlist: [],
    });
    useAiPanelStore.setState({
      panelOpenBySection: { workbench: false, terminal: true },
      activeSessionByScope: { workbench: null, terminal: 'other-agent', agentWorkspace: null },
      pendingOpenSessionId: null,
    });

    const sandboxSession: TerminalSession = {
      sessionId: 'sb-1',
      title: 'Diagnose Nginx 502',
      host: 'local',
      port: 0,
      username: 'demo',
      status: 'connected',
      ptyInfo: {
        transportKind: 'localPty',
        sandboxBinding: {
          agentSessionId: 'agent-nginx',
          kind: 'macNono',
          workspaceRoot: '/Users/demo/.shellspan/sandboxes/nginx-ws',
          policyDigest: 'd1',
          networkMode: 'blocked',
        },
      },
    };
    const onSelect = vi.fn();

    try {
      render(
        <TerminalTabSwitcher
          sessions={[...sessions, sandboxSession]}
          activeSessionId="s1"
          open
          onOpenChange={vi.fn()}
          onSelect={onSelect}
        />,
      );

      const search = screen.getByRole('searchbox');
      fireEvent.change(search, { target: { value: 'nginx-ws' } });

      const sandboxOption = screen.getByRole('option');
      expect(sandboxOption.querySelector('[data-terminal-sandbox-tab-icon]')).toHaveAttribute('data-sandbox-state', 'running');
      expect(sandboxOption).toHaveTextContent('Diagnose Nginx 502');
      expect(sandboxOption).toHaveTextContent('terminal.sandbox.stateRunning · ai.sandboxStatus.networkBlocked');
      expect(sandboxOption).not.toHaveTextContent('demo@local:0');

      fireEvent.click(sandboxOption);
      expect(onSelect).toHaveBeenCalledWith('sb-1');
      expect(useAiPanelStore.getState().pendingOpenSessionId).toBe('agent-nginx');
    } finally {
      useAiPanelStore.setState(previousAiPanel, true);
      useAiSettingsStore.setState(previousAiSettings, true);
    }
  });

  it('clears the previous search query when reopened after selecting a tab', () => {
    const onOpenChange = vi.fn();
    const onSelect = vi.fn();
    const { rerender } = render(
      <TerminalTabSwitcher
        sessions={sessions}
        activeSessionId="s1"
        open
        onOpenChange={onOpenChange}
        onSelect={onSelect}
      />,
    );

    const search = screen.getByRole('searchbox', {
      name: 'terminal.tabSwitcher.searchPlaceholder',
    });
    fireEvent.change(search, { target: { value: 'worker' } });
    fireEvent.keyDown(search, { key: 'Enter' });

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSelect).toHaveBeenCalledWith('s2');

    // Parent closes dialog via controlled open prop (bypassing Dialog.onOpenChange), then reopens it.
    rerender(
      <TerminalTabSwitcher
        sessions={sessions}
        activeSessionId="s2"
        open={false}
        onOpenChange={onOpenChange}
        onSelect={onSelect}
      />,
    );
    rerender(
      <TerminalTabSwitcher
        sessions={sessions}
        activeSessionId="s2"
        open
        onOpenChange={onOpenChange}
        onSelect={onSelect}
      />,
    );

    const reopenedSearch = screen.getByRole('searchbox', {
      name: 'terminal.tabSwitcher.searchPlaceholder',
    });
    expect(reopenedSearch).toHaveValue('');
    const listbox = screen.getByRole('listbox');
    expect(within(listbox).getByText('API server')).toBeInTheDocument();
    expect(within(listbox).getByText('Worker logs')).toBeInTheDocument();
  });
});
