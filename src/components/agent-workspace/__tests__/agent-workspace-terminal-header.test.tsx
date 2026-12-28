import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { initI18n, t } from '@/locales';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AGENT_WORKSPACE_CHANGES_TAB_ID, useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { TerminalTabBar } from '@/components/terminal/terminal-tab-bar';
import {
  buildLocalDocumentKey,
  useCodeEditorDocumentStore,
} from '@/stores/codeEditorDocumentStore';
import { AgentWorkspaceTerminalHeader } from '../agent-workspace-terminal-header';
import { AgentWorkspaceLayout } from '../agent-workspace-layout';

beforeAll(async () => {
  await initI18n('zh-CN');
});

afterEach(() => {
  useAgentWorkspaceStore.setState({
    enabled: false,
    hasOpened: false,
    activeLane: 'terminal',
    terminalOpen: true,
    terminalOpenByLane: { project: false, terminal: true },
    rightPaneMaximized: false,
    rightPaneTab: 'terminal',
    rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
    companionTabs: [{ id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' }],
    activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
    rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID],
    rightPaneTabRevealNonce: 0,
    recentFilePaths: [],
    changesTarget: null,
    targetSessionId: null,
    conversationSessionId: null,
  });
  useTerminalStore.setState({
    sessions: [],
    activeSessionId: null,
  });
});

describe('AgentWorkspaceTerminalHeader', () => {
  it('renders open terminal sessions as flat tabs alongside companion tabs and wires collapse control', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'prod-1',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().addSession({
      sessionId: 's2',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'user',
    });
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'connected' });
    useTerminalStore.getState().setStatus('s2', { sessionId: 's2', status: 'connected' });
    useTerminalStore.getState().setActiveSession('s1');
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      terminalOpen: true,
      rightPaneTab: 'terminal',
      targetSessionId: null,
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceTerminalHeader />
      </TooltipProvider>,
    );

    const prodTab = screen.getByRole('tab', { name: 'prod-1' });
    const zshTab = screen.getByRole('tab', { name: 'zsh' });
    const header = document.querySelector('[data-slot="agent-workspace-terminal-header"]');
    expect(header).toHaveClass('px-2', 'border-b', 'border-app-border/50', 'bg-card');
    const prodTabItem = prodTab.closest('[data-slot="agent-workspace-right-tab-item"]');
    const zshTabItem = zshTab.closest('[data-slot="agent-workspace-right-tab-item"]');
    const addButton = screen.getByRole('button', { name: t('agentWorkspace.rightPane.addTab') });
    expect(prodTab).toHaveAttribute('aria-selected', 'true');
    expect(zshTab).toHaveAttribute('aria-selected', 'false');
    expect(prodTab).toHaveClass('pl-2.5', 'pr-6');
    expect(prodTabItem).toHaveClass('bg-app-tab-active', 'text-app-tab-accent');
    expect(zshTabItem).toHaveClass('text-muted-foreground');
    expect(zshTabItem).not.toHaveClass('bg-app-tab-active');
    expect(addButton).toHaveClass('size-6', '[&_svg]:size-3', 'text-muted-foreground', 'hover:text-foreground');
    expect(document.querySelector('[data-slot="agent-workspace-controls"]')).toHaveClass('gap-1');
    expect(screen.queryByText('Agent 目标')).toBeNull();
    expect(screen.queryByRole('button', { name: '设为 Agent 目标' })).toBeNull();

    fireEvent.click(zshTab);
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
    expect(zshTab).toHaveAttribute('aria-selected', 'true');
    expect(zshTabItem).toHaveClass('bg-app-tab-active', 'text-app-tab-accent');
    expect(prodTabItem).not.toHaveClass('bg-app-tab-active');

    const collapseButton = screen.getByRole('button', { name: t('agentWorkspace.collapseTerminal') });
    expect(collapseButton).toHaveClass('text-muted-foreground', 'hover:text-foreground');
    fireEvent.click(collapseButton);
    expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);
  });

  it('shows fallback terminal tab when no terminal session is open in terminal view', () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      terminalOpen: true,
      rightPaneTab: 'terminal',
      targetSessionId: null,
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceTerminalHeader />
      </TooltipProvider>,
    );

    const terminalTab = screen.getByRole('tab', { name: t('agentWorkspace.rightPane.terminalTab') });
    expect(terminalTab).toBeVisible();
    expect(terminalTab).toHaveAttribute('aria-selected', 'true');
  });

  it('switches between Changes, File preview, and Terminal tabs with click and keyboard, and supports closing tabs', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'user',
    });
    useTerminalStore.getState().setActiveSession('s1');
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'changes',
      rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
      companionTabs: [
        { id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' },
        { id: 'file:/repo/src/lib.rs', kind: 'file', path: '/repo/src/lib.rs', title: 'lib.rs' },
      ],
      activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID, 'file:/repo/src/lib.rs', 'terminal:s1'],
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
        <AgentWorkspaceTerminalHeader changesSummary={summary} />
      </TooltipProvider>,
    );

    const changesTab = screen.getByRole('tab', { name: /变更/ });
    const fileTab = screen.getByRole('tab', { name: 'lib.rs' });
    const terminalTab = screen.getByRole('tab', { name: 'zsh' });

    expect(changesTab).toHaveAttribute('aria-selected', 'true');
    expect(fileTab).toHaveAttribute('aria-selected', 'false');
    expect(terminalTab).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByText('2')).toBeVisible();
    expect(screen.getByRole('button', { name: t('agentWorkspace.collapseChanges') })).toBeVisible();

    // Keyboard ArrowRight advances from Changes -> lib.rs -> zsh.
    fireEvent.keyDown(changesTab, { key: 'ArrowRight' });
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('file');
    expect(fileTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: t('agentWorkspace.collapseRightPane') })).toBeVisible();

    fireEvent.keyDown(fileTab, { key: 'ArrowRight' });
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('terminal');
    expect(terminalTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: t('agentWorkspace.collapseTerminal') })).toBeVisible();

    // Close the file preview tab.
    fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.rightPane.closeTab', { title: 'lib.rs' }) }));
    expect(screen.queryByRole('tab', { name: 'lib.rs' })).toBeNull();

    // Closing a terminal tab dispatches shellspan:close-terminal-tab with sessionId.
    const closeSpy = vi.fn();
    document.addEventListener('shellspan:close-terminal-tab', closeSpy);
    try {
      fireEvent.click(screen.getByRole('button', { name: t('sessionTab.close', { title: 'zsh' }) }));
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect((closeSpy.mock.calls[0][0] as CustomEvent<{ sessionId: string }>).detail.sessionId).toBe('s1');
    } finally {
      document.removeEventListener('shellspan:close-terminal-tab', closeSpy);
    }
  });

  it('opens the new tab launcher from + and toggles maximize/restore from header controls', () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneMaximized: false,
      rightPaneTab: 'changes',
      companionTabs: [{ id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' }],
      activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID],
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceTerminalHeader />
      </TooltipProvider>,
    );

    // Clicking + opens and activates the New Tab launcher tab.
    const addButton = screen.getByRole('button', { name: t('agentWorkspace.rightPane.addTab') });
    expect(addButton).toHaveClass('text-muted-foreground');
    fireEvent.click(addButton);
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('launcher');
    expect(addButton).toHaveClass('text-muted-foreground', 'hover:text-foreground');
    expect(addButton).not.toHaveClass('bg-app-tab-active');
    const launcherTab = screen.getByRole('tab', { name: t('agentWorkspace.rightPane.launcherTab') });
    expect(launcherTab).toHaveAttribute('aria-selected', 'true');
    expect(launcherTab.closest('[data-slot="agent-workspace-right-tab-item"]')).toHaveClass('bg-app-tab-active', 'text-app-tab-accent');

    // Maximize button expands right pane and updates label/pressed state.
    const maxButton = screen.getByRole('button', { name: t('agentWorkspace.maximizeRightPane') });
    expect(maxButton).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(maxButton);
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(true);
    const restoreButton = screen.getByRole('button', { name: t('agentWorkspace.restoreRightPane') });
    expect(restoreButton).toHaveAttribute('aria-pressed', 'true');

    // Collapsing the right pane resets rightPaneMaximized.
    fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.collapseRightPane') }));
    expect(useAgentWorkspaceStore.getState().terminalOpen).toBe(false);
    expect(useAgentWorkspaceStore.getState().rightPaneMaximized).toBe(false);
  });

  it('hides TerminalTabBar chrome when hiddenInFocus is set while keeping close-tab confirmation active', async () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'prod-1',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setActiveSession('s1');

    render(
      <TooltipProvider>
        <TerminalTabBar hiddenInFocus />
      </TooltipProvider>,
    );

    expect(document.querySelector('[data-terminal-tab-bar]')).toBeNull();
    expect(screen.queryByRole('tablist')).toBeNull();

    fireEvent(
      document,
      new CustomEvent('shellspan:close-terminal-tab', { detail: { sessionId: 's1' } }),
    );

    await waitFor(() => {
      expect(screen.getByText(t('terminal.tab.closeConfirmTitle'))).toBeVisible();
    });
  });

  it('italicizes preview file tabs, promotes them on double-click, and supports tab context menu actions', async () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'file',
      rightPaneTabByLane: { project: 'file', terminal: 'terminal' },
      companionTabs: [
        { id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' },
        { id: 'file:/repo/a.ts', kind: 'file', path: '/repo/a.ts', title: 'a.ts', preview: false },
        { id: 'file:/repo/b.ts', kind: 'file', path: '/repo/b.ts', title: 'b.ts', preview: true },
        { id: 'file:/repo/c.ts', kind: 'file', path: '/repo/c.ts', title: 'c.ts', preview: false },
      ],
      activeCompanionTabId: 'file:/repo/b.ts',
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID, 'file:/repo/a.ts', 'file:/repo/b.ts', 'file:/repo/c.ts'],
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceTerminalHeader />
      </TooltipProvider>,
    );

    const previewTab = screen.getByRole('tab', { name: 'b.ts' });
    expect(previewTab).toHaveAttribute('data-preview', 'true');
    expect(previewTab.querySelector('span.italic')).not.toBeNull();

    // Right-click menu exposes "Keep open", "Close to right", "Close others", and "Close all files".
    fireEvent.contextMenu(previewTab);
    const keepOpenItem = await screen.findByRole('menuitem', { name: t('agentWorkspace.rightPane.menu.keepOpen') });
    fireEvent.click(keepOpenItem);
    expect(useAgentWorkspaceStore.getState().companionTabs.find((tab) => tab.id === 'file:/repo/b.ts')).toMatchObject({ preview: false });

    // Close to the right from a.ts removes b.ts and c.ts while preserving changes and a.ts.
    const aTab = screen.getByRole('tab', { name: 'a.ts' });
    fireEvent.contextMenu(aTab);
    fireEvent.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.rightPane.menu.closeToRight') }));
    expect(useAgentWorkspaceStore.getState().companionTabs.map((tab) => tab.id)).toEqual([
      AGENT_WORKSPACE_CHANGES_TAB_ID,
      'file:/repo/a.ts',
    ]);

    // Close all file tabs removes remaining file tab and falls back to Changes tab.
    fireEvent.contextMenu(screen.getByRole('tab', { name: 'a.ts' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: t('agentWorkspace.rightPane.menu.closeAllFiles') }));
    expect(useAgentWorkspaceStore.getState().companionTabs.map((tab) => tab.id)).toEqual([AGENT_WORKSPACE_CHANGES_TAB_ID]);
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('changes');
  });

  it('does not duplicate rightPaneTabOrder keys when replacing a preview tab while launcher is active', () => {
    const store = useAgentWorkspaceStore.getState();
    store.openFileTab('/repo/a.ts', 'a.ts', { preview: true });
    store.openLauncherTab();
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('launcher');

    useAgentWorkspaceStore.getState().openFileTab('/repo/b.ts', 'b.ts', { preview: true });
    const order = useAgentWorkspaceStore.getState().rightPaneTabOrder;
    expect(order.filter((key) => key === 'file:/repo/b.ts')).toHaveLength(1);
    expect(new Set(order).size).toBe(order.length);
  });

  it('reuses the preview tab DOM element in place when switching preview files', () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'file',
      rightPaneTabByLane: { project: 'file', terminal: 'terminal' },
      companionTabs: [
        { id: 'file:/repo/a.ts', kind: 'file', path: '/repo/a.ts', title: 'a.ts', preview: true },
      ],
      activeCompanionTabId: 'file:/repo/a.ts',
      rightPaneTabOrder: ['file:/repo/a.ts'],
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceTerminalHeader />
      </TooltipProvider>,
    );

    const previewTabBefore = screen.getByRole('tab', { name: 'a.ts' });
    act(() => {
      useAgentWorkspaceStore.getState().openFileTab('/repo/b.ts', 'b.ts', { preview: true });
    });
    const previewTabAfter = screen.getByRole('tab', { name: 'b.ts' });
    expect(previewTabAfter).toBe(previewTabBefore);
  });

  it('shows the sidebar toggle in the right-pane header when maximized and keeps tablist keyboard focusable without an active tab', () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      sidebarOpen: true,
      terminalOpen: true,
      rightPaneMaximized: true,
      rightPaneTab: 'file',
      companionTabs: [{ id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' }],
      activeCompanionTabId: null,
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID],
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceTerminalHeader />
      </TooltipProvider>,
    );

    const sidebarToggle = screen.getByRole('button', { name: t('agentWorkspace.collapseSidebar') });
    fireEvent.click(sidebarToggle);
    expect(useAgentWorkspaceStore.getState().sidebarOpen).toBe(false);

    // Even if rightPaneTab momentarily has no matching active tab, the first tab remains reachable via Tab.
    const firstTab = screen.getByRole('tab', { name: t('agentWorkspace.rightPane.changesTab') });
    expect(firstTab).toHaveAttribute('tabindex', '0');
  });

  it('shows dirty dot on modified file tabs and confirms before closing dirty tabs', async () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'file',
      rightPaneTabByLane: { project: 'file', terminal: 'terminal' },
      companionTabs: [
        { id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' },
        { id: 'file:/repo/dirty.ts', kind: 'file', path: '/repo/dirty.ts', title: 'dirty.ts' },
      ],
      activeCompanionTabId: 'file:/repo/dirty.ts',
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID, 'file:/repo/dirty.ts'],
    });

    const docKey = buildLocalDocumentKey('/repo/dirty.ts');
    useCodeEditorDocumentStore.getState().openOrSyncDocument(docKey, {
      path: '/repo/dirty.ts',
      name: 'dirty.ts',
      content: 'const a = 1;',
      size: 12,
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
      editable: true,
      largeFileMode: false,
      readOnlyReason: null,
      lineEnding: 'lf',
      hasBom: false,
      sha256: 'hash-1',
      modifiedMs: 1000,
    });
    useCodeEditorDocumentStore.getState().updateDraft(docKey, 'const a = 2;');

    try {
      render(
        <TooltipProvider>
          <AgentWorkspaceTerminalHeader />
        </TooltipProvider>,
      );

      expect(document.querySelector('[data-slot="agent-workspace-right-tab-dirty"]')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.rightPane.closeTab', { title: 'dirty.ts' }) }));
      await screen.findByText(t('editor.unsavedDialog.title'));

      // Tab stays open until user confirms.
      expect(useAgentWorkspaceStore.getState().companionTabs.some((tab) => tab.id === 'file:/repo/dirty.ts')).toBe(true);

      // Discard closes the tab and cleans up the document store.
      fireEvent.click(screen.getByRole('button', { name: t('editor.unsavedDialog.discard') }));
      expect(useAgentWorkspaceStore.getState().companionTabs.some((tab) => tab.id === 'file:/repo/dirty.ts')).toBe(false);
      expect(useCodeEditorDocumentStore.getState().documents[docKey]).toBeUndefined();
    } finally {
      useCodeEditorDocumentStore.getState().resetAll();
    }
  });

  it('shows overflow fade masks and an overflow tab switcher when tabs exceed header width, and cleans up launcher when switching tabs', async () => {
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'changes',
      rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
      companionTabs: [
        { id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' },
        { id: 'file:/repo/alpha.ts', kind: 'file', path: '/repo/alpha.ts', title: 'alpha.ts' },
        { id: 'file:/repo/beta.ts', kind: 'file', path: '/repo/beta.ts', title: 'beta.ts' },
      ],
      activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID, 'file:/repo/alpha.ts', 'file:/repo/beta.ts'],
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceTerminalHeader />
      </TooltipProvider>,
    );

    // Both active and inactive closable tabs reserve the close-button slot so hover never overlaps labels or badges.
    const changesTab = screen.getByRole('tab', { name: t('agentWorkspace.rightPane.changesTab') });
    const alphaTab = screen.getByRole('tab', { name: 'alpha.ts' });
    expect(changesTab).toHaveClass('pl-2.5', 'pr-6');
    expect(alphaTab).toHaveClass('pl-2.5', 'pr-6');

    // Opening launcher and then clicking Changes cleans up the transient launcher tab.
    fireEvent.click(screen.getByRole('button', { name: t('agentWorkspace.rightPane.addTab') }));
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('launcher');
    fireEvent.click(screen.getByRole('tab', { name: t('agentWorkspace.rightPane.changesTab') }));
    expect(useAgentWorkspaceStore.getState().rightPaneTab).toBe('changes');
    expect(useAgentWorkspaceStore.getState().companionTabs.some((tab) => tab.kind === 'launcher')).toBe(false);

    // Simulate horizontal tab overflow to reveal fade masks and the overflow menu button.
    const tablist = document.querySelector<HTMLElement>('[data-slot="agent-workspace-right-tabs"]')!;
    const tabsWrap = document.querySelector<HTMLElement>('[data-slot="agent-workspace-right-tabs-wrap"]')!;
    Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 480 });
    Object.defineProperty(tablist, 'clientWidth', { configurable: true, value: 200 });
    tablist.scrollLeft = 0;
    fireEvent.scroll(tablist);

    expect(tabsWrap).not.toHaveAttribute('data-fade-left');
    expect(tabsWrap).toHaveAttribute('data-fade-right', 'true');
    const overflowButton = screen.getByRole('button', { name: t('agentWorkspace.rightPane.allTabs') });
    expect(overflowButton).toBeVisible();

    fireEvent.click(overflowButton);
    const betaOption = await screen.findByRole('menuitemradio', { name: 'beta.ts' });
    fireEvent.click(betaOption);
    expect(useAgentWorkspaceStore.getState().activeCompanionTabId).toBe('file:/repo/beta.ts');
  });

  it('guards Cmd+W shortcut close on dirty file tabs, cleans document store, and resets overflow menu state when overflow clears', async () => {
    const filePath = '/repo/dirty.ts';
    const docKey = buildLocalDocumentKey(filePath);
    useCodeEditorDocumentStore.getState().openOrSyncDocument(docKey, {
      path: filePath,
      name: 'dirty.ts',
      size: 10,
      content: 'const a = 1;',
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
      editable: true,
      largeFileMode: false,
      readOnlyReason: null,
      lineEnding: 'lf',
      hasBom: false,
      sha256: 'sha-1',
      modifiedMs: 1_000,
    });
    useCodeEditorDocumentStore.getState().updateDraft(docKey, 'const a = 2;');

    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'file',
      rightPaneTabByLane: { project: 'file', terminal: 'terminal' },
      companionTabs: [
        { id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' },
        { id: `file:${filePath}`, kind: 'file', path: filePath, title: 'dirty.ts' },
      ],
      activeCompanionTabId: `file:${filePath}`,
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID, `file:${filePath}`],
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceTerminalHeader />
      </TooltipProvider>,
    );

    // Shortcut close event triggers UnsavedChangesDialog instead of silently dropping edits.
    const shortcutEvent = new CustomEvent('shellspan:close-agent-workspace-file-tab', {
      cancelable: true,
      detail: { tabId: `file:${filePath}` },
    });
    act(() => {
      document.dispatchEvent(shortcutEvent);
    });
    expect(shortcutEvent.defaultPrevented).toBe(true);
    expect(await screen.findByText(t('editor.unsavedDialog.title'))).toBeVisible();
    expect(useAgentWorkspaceStore.getState().companionTabs.some((tab) => tab.id === `file:${filePath}`)).toBe(true);

    // Discarding closes the tab and removes the document from the editor store.
    fireEvent.click(screen.getByRole('button', { name: t('editor.unsavedDialog.discard') }));
    expect(useAgentWorkspaceStore.getState().companionTabs.some((tab) => tab.id === `file:${filePath}`)).toBe(false);
    expect(useCodeEditorDocumentStore.getState().documents[docKey]).toBeUndefined();

    // Opening overflow menu and then clearing overflow resets open state so it does not auto-reopen later.
    const tablist = document.querySelector<HTMLElement>('[data-slot="agent-workspace-right-tabs"]')!;
    Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 480 });
    Object.defineProperty(tablist, 'clientWidth', { configurable: true, value: 200 });
    tablist.scrollLeft = 0;
    fireEvent.scroll(tablist);

    const overflowButton = screen.getByRole('button', { name: t('agentWorkspace.rightPane.allTabs') });
    fireEvent.click(overflowButton);
    expect(await screen.findByRole('menuitemradio', { name: t('agentWorkspace.rightPane.changesTab') })).toBeVisible();

    Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 200 });
    fireEvent.scroll(tablist);
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: t('agentWorkspace.rightPane.allTabs') })).toBeNull();
    });

    Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 480 });
    fireEvent.scroll(tablist);
    expect(screen.getByRole('button', { name: t('agentWorkspace.rightPane.allTabs') })).toBeVisible();
    expect(screen.queryByRole('menuitemradio', { name: t('agentWorkspace.rightPane.changesTab') })).toBeNull();
  });

  it('keeps beforeunload protection active in AgentWorkspaceLayout even after switching away from a dirty file tab', () => {
    const filePath = '/repo/dirty-away.ts';
    const docKey = buildLocalDocumentKey(filePath);
    useCodeEditorDocumentStore.getState().openOrSyncDocument(docKey, {
      path: filePath,
      name: 'dirty-away.ts',
      size: 10,
      content: 'const x = 1;',
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
      editable: true,
      largeFileMode: false,
      readOnlyReason: null,
      lineEnding: 'lf',
      hasBom: false,
      sha256: 'sha-x',
      modifiedMs: 1_000,
    });
    useCodeEditorDocumentStore.getState().updateDraft(docKey, 'const x = 2;');

    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'changes',
      companionTabs: [
        { id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' },
        { id: `file:${filePath}`, kind: 'file', path: filePath, title: 'dirty-away.ts' },
      ],
      activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID, `file:${filePath}`],
    });

    render(
      <TooltipProvider>
        <AgentWorkspaceLayout>
          <div />
        </AgentWorkspaceLayout>
      </TooltipProvider>,
    );

    const unloadEvent = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unloadEvent);
    expect(unloadEvent.defaultPrevented).toBe(true);
    useCodeEditorDocumentStore.getState().resetAll();
  });

  it('scrolls clipped or fade-obscured active right-pane tabs into view when re-activated, enabled later, or clicked in the overflow menu', async () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: '175.178.66.45',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().addSession({
      sessionId: 's2',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'user',
    });
    useTerminalStore.getState().setStatus('s1', { sessionId: 's1', status: 'disconnected' });
    useTerminalStore.getState().setStatus('s2', { sessionId: 's2', status: 'connected' });
    useTerminalStore.getState().setActiveSession('s2');
    useAgentWorkspaceStore.setState({
      enabled: false,
      hasOpened: true,
      activeLane: 'terminal',
      terminalOpen: true,
      rightPaneTab: 'terminal',
      rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID, 'terminal:s1', 'terminal:s2'],
      rightPaneTabRevealNonce: 0,
    });

    const originalResizeObserver = globalThis.ResizeObserver;
    const observed: Element[] = [];
    class MockResizeObserver {
      observe(target: Element): void {
        observed.push(target);
      }
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      render(
        <TooltipProvider>
          <AgentWorkspaceTerminalHeader />
        </TooltipProvider>,
      );

      // Starting disabled mounts no header yet; enabling later must attach ResizeObserver.
      expect(observed).toHaveLength(0);
      act(() => {
        useAgentWorkspaceStore.setState({ enabled: true });
      });

      const tablist = document.querySelector<HTMLElement>('[data-slot="agent-workspace-right-tabs"]')!;
      const tabsWrap = document.querySelector<HTMLElement>('[data-slot="agent-workspace-right-tabs-wrap"]')!;
      expect(observed).toContain(tablist);

      const s1Item = screen.getByRole('tab', { name: '175.178.66.45' }).closest<HTMLElement>('[data-slot="agent-workspace-right-tab-item"]')!;
      const zshItem = screen.getByRole('tab', { name: 'zsh' }).closest<HTMLElement>('[data-slot="agent-workspace-right-tab-item"]')!;

      // Model a 300px viewport with 460px total tab width:
      // changes [0..80], s1 [84..234], zsh [392..460] (maxScroll = 160).
      Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 460 });
      Object.defineProperty(tablist, 'clientWidth', { configurable: true, value: 300 });
      vi.spyOn(tablist, 'getBoundingClientRect').mockImplementation(() => ({
        left: 0,
        right: 300,
        top: 0,
        bottom: 28,
        width: 300,
        height: 28,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }));
      vi.spyOn(s1Item, 'getBoundingClientRect').mockImplementation(() => ({
        left: 84 - tablist.scrollLeft,
        right: 294 - tablist.scrollLeft,
        top: 0,
        bottom: 28,
        width: 210,
        height: 28,
        x: 84 - tablist.scrollLeft,
        y: 0,
        toJSON: () => ({}),
      }));
      vi.spyOn(zshItem, 'getBoundingClientRect').mockImplementation(() => ({
        left: 392 - tablist.scrollLeft,
        right: 460 - tablist.scrollLeft,
        top: 0,
        bottom: 28,
        width: 68,
        height: 28,
        x: 392 - tablist.scrollLeft,
        y: 0,
        toJSON: () => ({}),
      }));

      // First scroll establishes overflow (mounting the overflow button and auto-scrolling zsh into view).
      tablist.scrollLeft = 110;
      fireEvent.scroll(tablist);
      expect(tablist.scrollLeft).toBe(160);
      expect(tabsWrap).toHaveAttribute('data-fade-left', 'true');
      expect(tabsWrap).not.toHaveAttribute('data-fade-right');

      // With overflow already active, manually scrolling left clips zsh on the right edge again.
      tablist.scrollLeft = 110;
      fireEvent.scroll(tablist);
      expect(tablist.scrollLeft).toBe(110);
      expect(tabsWrap).toHaveAttribute('data-fade-left', 'true');
      expect(tabsWrap).toHaveAttribute('data-fade-right', 'true');

      // Re-activating the already-active zsh tab (e.g. clicking zsh in the left sidebar)
      // scrolls zsh fully into view and clears the right fade mask.
      act(() => {
        useAgentWorkspaceStore.getState().activateTerminalTab('s2');
      });
      expect(tablist.scrollLeft).toBe(160);
      expect(tabsWrap).toHaveAttribute('data-fade-left', 'true');
      expect(tabsWrap).not.toHaveAttribute('data-fade-right');

      // Switching to middle tab s1 when its right edge sits inside the 20px right fade zone
      // scrolls it clear of the fade inset.
      tablist.scrollLeft = 0;
      act(() => {
        useAgentWorkspaceStore.getState().activateTerminalTab('s1');
      });
      expect(tablist.scrollLeft).toBe(18);

      // Manually scrolling s1 out of view and clicking the already-active item in the overflow menu
      // still scrolls it back into the viewport.
      tablist.scrollLeft = 160;
      fireEvent.scroll(tablist);
      const overflowButton = screen.getByRole('button', { name: t('agentWorkspace.rightPane.allTabs') });
      fireEvent.click(overflowButton);
      const s1Option = await screen.findByRole('menuitemradio', { name: '175.178.66.45' });
      fireEvent.click(s1Option);
      expect(tablist.scrollLeft).toBe(60);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('only shows bottom tooltips for file tabs and icon-only header controls, omitting redundant tab tooltips', async () => {
    useTerminalStore.getState().addSession({
      sessionId: 's-local',
      title: 'zhengbiwen@local',
      host: 'local',
      port: 0,
      username: 'zhengbiwen',
    });
    useTerminalStore.getState().addSession({
      sessionId: 's-remote',
      title: 'root@175.178.66.45',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
    });
    useTerminalStore.getState().setStatus('s-local', { sessionId: 's-local', status: 'connected' });
    useTerminalStore.getState().setStatus('s-remote', { sessionId: 's-remote', status: 'disconnected' });
    useTerminalStore.getState().setActiveSession('s-local');
    useAgentWorkspaceStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      terminalOpen: true,
      rightPaneMaximized: true,
      rightPaneTab: 'terminal',
      companionTabs: [
        { id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' },
        { id: 'file:/repo/src/lib.rs', kind: 'file', path: '/repo/src/lib.rs', title: 'lib.rs' },
      ],
      activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
      rightPaneTabOrder: [
        AGENT_WORKSPACE_CHANGES_TAB_ID,
        'file:/repo/src/lib.rs',
        'terminal:s-local',
        'terminal:s-remote',
      ],
    });

    render(
      <TooltipProvider delay={0}>
        <AgentWorkspaceTerminalHeader />
      </TooltipProvider>,
    );

    const tablist = document.querySelector<HTMLElement>('[data-slot="agent-workspace-right-tabs"]')!;
    Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 400 });
    Object.defineProperty(tablist, 'clientWidth', { configurable: true, value: 200 });
    fireEvent.scroll(tablist);

    // Non-file tabs (terminal and changes) do not show hover tooltips.
    for (const tab of [
      screen.getByRole('tab', { name: 'zhengbiwen@local' }),
      screen.getByRole('tab', { name: 'root@175.178.66.45' }),
      screen.getByRole('tab', { name: t('agentWorkspace.rightPane.changesTab') }),
    ]) {
      fireEvent.mouseEnter(tab);
      fireEvent.mouseMove(tab);
      expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
      fireEvent.mouseLeave(tab);
    }

    const sidebarLabel = t(
      useAgentWorkspaceStore.getState().sidebarOpen
        ? 'agentWorkspace.collapseSidebar'
        : 'agentWorkspace.expandSidebar',
    );
    const targets: Array<[HTMLElement, string]> = [
      [
        screen.getByRole('tab', { name: 'lib.rs' }),
        '/repo/src/lib.rs',
      ],
      [
        screen.getByRole('button', { name: t('agentWorkspace.rightPane.allTabs') }),
        t('agentWorkspace.rightPane.allTabs'),
      ],
      [
        screen.getByRole('button', { name: t('agentWorkspace.rightPane.addTab') }),
        t('agentWorkspace.rightPane.addTab'),
      ],
      [
        screen.getByRole('button', { name: t('agentWorkspace.restoreRightPane') }),
        t('agentWorkspace.restoreRightPane'),
      ],
      [
        screen.getByRole('button', { name: t('agentWorkspace.collapseTerminal') }),
        t('agentWorkspace.collapseTerminal'),
      ],
      [
        screen.getByRole('button', { name: sidebarLabel }),
        sidebarLabel,
      ],
    ];

    expect(screen.getByRole('button', { name: t('agentWorkspace.rightPane.addTab') }))
      .toHaveAttribute('data-shortcut-action', 'openAgentWorkspaceLauncher');
    expect(screen.getByRole('button', { name: t('agentWorkspace.restoreRightPane') }))
      .toHaveAttribute('data-shortcut-action', 'toggleAgentWorkspaceRightPaneMaximized');
    expect(screen.getByRole('button', { name: t('agentWorkspace.collapseTerminal') }))
      .toHaveAttribute('data-shortcut-action', 'toggleAiPanel');
    expect(screen.getByRole('button', { name: sidebarLabel }))
      .toHaveAttribute('data-shortcut-action', 'toggleAgentWorkspaceSidebar');

    for (const [trigger, expectedText] of targets) {
      fireEvent.mouseEnter(trigger);
      fireEvent.mouseMove(trigger);
      const tooltipLabel = await screen.findByText(expectedText);
      const tooltip = tooltipLabel.closest('[data-slot="tooltip-content"]');
      expect(tooltip).toHaveAttribute('data-side', 'bottom');
      fireEvent.mouseLeave(trigger);
      await waitFor(() => {
        expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
      });
    }
  });
});
