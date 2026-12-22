import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { initI18n, t } from '@/locales';
import { TooltipProvider } from '@/components/ui/tooltip';
import { FOCUS_CHANGES_TAB_ID, useFocusStore } from '@/stores/focusStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { TerminalTabBar } from '@/components/terminal/terminal-tab-bar';
import {
  buildLocalDocumentKey,
  useCodeEditorDocumentStore,
} from '@/stores/codeEditorDocumentStore';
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
    rightPaneMaximized: false,
    rightPaneTab: 'terminal',
    rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
    companionTabs: [{ id: FOCUS_CHANGES_TAB_ID, kind: 'changes' }],
    activeCompanionTabId: FOCUS_CHANGES_TAB_ID,
    rightPaneTabOrder: [FOCUS_CHANGES_TAB_ID],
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

describe('FocusTerminalHeader', () => {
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
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      terminalOpen: true,
      rightPaneTab: 'terminal',
      targetSessionId: null,
    });

    render(
      <TooltipProvider>
        <FocusTerminalHeader />
      </TooltipProvider>,
    );

    const prodTab = screen.getByRole('tab', { name: 'prod-1' });
    const zshTab = screen.getByRole('tab', { name: 'zsh' });
    const header = document.querySelector('[data-slot="focus-terminal-header"]');
    expect(header).toHaveClass('px-2', 'border-b', 'border-app-border/50', 'bg-card');
    const prodTabItem = prodTab.closest('[data-slot="focus-right-tab-item"]');
    const zshTabItem = zshTab.closest('[data-slot="focus-right-tab-item"]');
    const addButton = screen.getByRole('button', { name: t('focus.rightPane.addTab') });
    expect(prodTab).toHaveAttribute('aria-selected', 'true');
    expect(zshTab).toHaveAttribute('aria-selected', 'false');
    expect(prodTab).toHaveClass('pl-2.5', 'pr-6');
    expect(prodTabItem).toHaveClass('bg-app-tab-active', 'text-app-tab-accent');
    expect(zshTabItem).toHaveClass('text-muted-foreground');
    expect(zshTabItem).not.toHaveClass('bg-app-tab-active');
    expect(addButton).toHaveClass('size-6', '[&_svg]:size-3', 'text-muted-foreground', 'hover:text-foreground');
    expect(document.querySelector('[data-slot="focus-controls"]')).toHaveClass('gap-1');
    expect(screen.queryByText('Agent 目标')).toBeNull();
    expect(screen.queryByRole('button', { name: '设为 Agent 目标' })).toBeNull();

    fireEvent.click(zshTab);
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
    expect(zshTab).toHaveAttribute('aria-selected', 'true');
    expect(zshTabItem).toHaveClass('bg-app-tab-active', 'text-app-tab-accent');
    expect(prodTabItem).not.toHaveClass('bg-app-tab-active');

    const collapseButton = screen.getByRole('button', { name: t('focus.collapseTerminal') });
    expect(collapseButton).toHaveClass('text-muted-foreground', 'hover:text-foreground');
    fireEvent.click(collapseButton);
    expect(useFocusStore.getState().terminalOpen).toBe(false);
  });

  it('shows fallback terminal tab when no terminal session is open in terminal view', () => {
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'terminal',
      terminalOpen: true,
      rightPaneTab: 'terminal',
      targetSessionId: null,
    });

    render(
      <TooltipProvider>
        <FocusTerminalHeader />
      </TooltipProvider>,
    );

    const terminalTab = screen.getByRole('tab', { name: t('focus.rightPane.terminalTab') });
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
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'changes',
      rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
      companionTabs: [
        { id: FOCUS_CHANGES_TAB_ID, kind: 'changes' },
        { id: 'file:/repo/src/lib.rs', kind: 'file', path: '/repo/src/lib.rs', title: 'lib.rs' },
      ],
      activeCompanionTabId: FOCUS_CHANGES_TAB_ID,
      rightPaneTabOrder: [FOCUS_CHANGES_TAB_ID, 'file:/repo/src/lib.rs', 'terminal:s1'],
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
    const fileTab = screen.getByRole('tab', { name: 'lib.rs' });
    const terminalTab = screen.getByRole('tab', { name: 'zsh' });

    expect(changesTab).toHaveAttribute('aria-selected', 'true');
    expect(fileTab).toHaveAttribute('aria-selected', 'false');
    expect(terminalTab).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByText('2')).toBeVisible();
    expect(screen.getByRole('button', { name: t('focus.collapseChanges') })).toBeVisible();

    // Keyboard ArrowRight advances from Changes -> lib.rs -> zsh.
    fireEvent.keyDown(changesTab, { key: 'ArrowRight' });
    expect(useFocusStore.getState().rightPaneTab).toBe('file');
    expect(fileTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: t('focus.collapseRightPane') })).toBeVisible();

    fireEvent.keyDown(fileTab, { key: 'ArrowRight' });
    expect(useFocusStore.getState().rightPaneTab).toBe('terminal');
    expect(terminalTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: t('focus.collapseTerminal') })).toBeVisible();

    // Close the file preview tab.
    fireEvent.click(screen.getByRole('button', { name: t('focus.rightPane.closeTab', { title: 'lib.rs' }) }));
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
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneMaximized: false,
      rightPaneTab: 'changes',
      companionTabs: [{ id: FOCUS_CHANGES_TAB_ID, kind: 'changes' }],
      activeCompanionTabId: FOCUS_CHANGES_TAB_ID,
      rightPaneTabOrder: [FOCUS_CHANGES_TAB_ID],
    });

    render(
      <TooltipProvider>
        <FocusTerminalHeader />
      </TooltipProvider>,
    );

    // Clicking + opens and activates the New Tab launcher tab.
    const addButton = screen.getByRole('button', { name: t('focus.rightPane.addTab') });
    expect(addButton).toHaveClass('text-muted-foreground');
    fireEvent.click(addButton);
    expect(useFocusStore.getState().rightPaneTab).toBe('launcher');
    expect(addButton).toHaveClass('text-muted-foreground', 'hover:text-foreground');
    expect(addButton).not.toHaveClass('bg-app-tab-active');
    const launcherTab = screen.getByRole('tab', { name: t('focus.rightPane.launcherTab') });
    expect(launcherTab).toHaveAttribute('aria-selected', 'true');
    expect(launcherTab.closest('[data-slot="focus-right-tab-item"]')).toHaveClass('bg-app-tab-active', 'text-app-tab-accent');

    // Maximize button expands right pane and updates label/pressed state.
    const maxButton = screen.getByRole('button', { name: t('focus.maximizeRightPane') });
    expect(maxButton).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(maxButton);
    expect(useFocusStore.getState().rightPaneMaximized).toBe(true);
    const restoreButton = screen.getByRole('button', { name: t('focus.restoreRightPane') });
    expect(restoreButton).toHaveAttribute('aria-pressed', 'true');

    // Collapsing the right pane resets rightPaneMaximized.
    fireEvent.click(screen.getByRole('button', { name: t('focus.collapseRightPane') }));
    expect(useFocusStore.getState().terminalOpen).toBe(false);
    expect(useFocusStore.getState().rightPaneMaximized).toBe(false);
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
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'file',
      rightPaneTabByLane: { project: 'file', terminal: 'terminal' },
      companionTabs: [
        { id: FOCUS_CHANGES_TAB_ID, kind: 'changes' },
        { id: 'file:/repo/a.ts', kind: 'file', path: '/repo/a.ts', title: 'a.ts', preview: false },
        { id: 'file:/repo/b.ts', kind: 'file', path: '/repo/b.ts', title: 'b.ts', preview: true },
        { id: 'file:/repo/c.ts', kind: 'file', path: '/repo/c.ts', title: 'c.ts', preview: false },
      ],
      activeCompanionTabId: 'file:/repo/b.ts',
      rightPaneTabOrder: [FOCUS_CHANGES_TAB_ID, 'file:/repo/a.ts', 'file:/repo/b.ts', 'file:/repo/c.ts'],
    });

    render(
      <TooltipProvider>
        <FocusTerminalHeader />
      </TooltipProvider>,
    );

    const previewTab = screen.getByRole('tab', { name: 'b.ts' });
    expect(previewTab).toHaveAttribute('data-preview', 'true');
    expect(previewTab.querySelector('span.italic')).not.toBeNull();

    // Right-click menu exposes "Keep open", "Close to right", "Close others", and "Close all files".
    fireEvent.contextMenu(previewTab);
    const keepOpenItem = await screen.findByRole('menuitem', { name: t('focus.rightPane.menu.keepOpen') });
    fireEvent.click(keepOpenItem);
    expect(useFocusStore.getState().companionTabs.find((tab) => tab.id === 'file:/repo/b.ts')).toMatchObject({ preview: false });

    // Close to the right from a.ts removes b.ts and c.ts while preserving changes and a.ts.
    const aTab = screen.getByRole('tab', { name: 'a.ts' });
    fireEvent.contextMenu(aTab);
    fireEvent.click(await screen.findByRole('menuitem', { name: t('focus.rightPane.menu.closeToRight') }));
    expect(useFocusStore.getState().companionTabs.map((tab) => tab.id)).toEqual([
      FOCUS_CHANGES_TAB_ID,
      'file:/repo/a.ts',
    ]);

    // Close all file tabs removes remaining file tab and falls back to Changes tab.
    fireEvent.contextMenu(screen.getByRole('tab', { name: 'a.ts' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: t('focus.rightPane.menu.closeAllFiles') }));
    expect(useFocusStore.getState().companionTabs.map((tab) => tab.id)).toEqual([FOCUS_CHANGES_TAB_ID]);
    expect(useFocusStore.getState().rightPaneTab).toBe('changes');
  });

  it('does not duplicate rightPaneTabOrder keys when replacing a preview tab while launcher is active', () => {
    const store = useFocusStore.getState();
    store.openFileTab('/repo/a.ts', 'a.ts', { preview: true });
    store.openLauncherTab();
    expect(useFocusStore.getState().rightPaneTab).toBe('launcher');

    useFocusStore.getState().openFileTab('/repo/b.ts', 'b.ts', { preview: true });
    const order = useFocusStore.getState().rightPaneTabOrder;
    expect(order.filter((key) => key === 'file:/repo/b.ts')).toHaveLength(1);
    expect(new Set(order).size).toBe(order.length);
  });

  it('reuses the preview tab DOM element in place when switching preview files', () => {
    useFocusStore.setState({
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
        <FocusTerminalHeader />
      </TooltipProvider>,
    );

    const previewTabBefore = screen.getByRole('tab', { name: 'a.ts' });
    act(() => {
      useFocusStore.getState().openFileTab('/repo/b.ts', 'b.ts', { preview: true });
    });
    const previewTabAfter = screen.getByRole('tab', { name: 'b.ts' });
    expect(previewTabAfter).toBe(previewTabBefore);
  });

  it('shows the sidebar toggle in the right-pane header when maximized and keeps tablist keyboard focusable without an active tab', () => {
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      sidebarOpen: true,
      terminalOpen: true,
      rightPaneMaximized: true,
      rightPaneTab: 'file',
      companionTabs: [{ id: FOCUS_CHANGES_TAB_ID, kind: 'changes' }],
      activeCompanionTabId: null,
      rightPaneTabOrder: [FOCUS_CHANGES_TAB_ID],
    });

    render(
      <TooltipProvider>
        <FocusTerminalHeader />
      </TooltipProvider>,
    );

    const sidebarToggle = screen.getByRole('button', { name: t('focus.collapseSidebar') });
    fireEvent.click(sidebarToggle);
    expect(useFocusStore.getState().sidebarOpen).toBe(false);

    // Even if rightPaneTab momentarily has no matching active tab, the first tab remains reachable via Tab.
    const firstTab = screen.getByRole('tab', { name: t('focus.rightPane.changesTab') });
    expect(firstTab).toHaveAttribute('tabindex', '0');
  });

  it('shows dirty dot on modified file tabs and confirms before closing dirty tabs', async () => {
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'file',
      rightPaneTabByLane: { project: 'file', terminal: 'terminal' },
      companionTabs: [
        { id: FOCUS_CHANGES_TAB_ID, kind: 'changes' },
        { id: 'file:/repo/dirty.ts', kind: 'file', path: '/repo/dirty.ts', title: 'dirty.ts' },
      ],
      activeCompanionTabId: 'file:/repo/dirty.ts',
      rightPaneTabOrder: [FOCUS_CHANGES_TAB_ID, 'file:/repo/dirty.ts'],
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
          <FocusTerminalHeader />
        </TooltipProvider>,
      );

      expect(document.querySelector('[data-slot="focus-right-tab-dirty"]')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: t('focus.rightPane.closeTab', { title: 'dirty.ts' }) }));
      await screen.findByText(t('editor.unsavedDialog.title'));

      // Tab stays open until user confirms.
      expect(useFocusStore.getState().companionTabs.some((tab) => tab.id === 'file:/repo/dirty.ts')).toBe(true);

      // Discard closes the tab and cleans up the document store.
      fireEvent.click(screen.getByRole('button', { name: t('editor.unsavedDialog.discard') }));
      expect(useFocusStore.getState().companionTabs.some((tab) => tab.id === 'file:/repo/dirty.ts')).toBe(false);
      expect(useCodeEditorDocumentStore.getState().documents[docKey]).toBeUndefined();
    } finally {
      useCodeEditorDocumentStore.getState().resetAll();
    }
  });

  it('shows overflow fade masks and an overflow tab switcher when tabs exceed header width, and cleans up launcher when switching tabs', async () => {
    useFocusStore.setState({
      enabled: true,
      hasOpened: true,
      activeLane: 'project',
      terminalOpen: true,
      rightPaneTab: 'changes',
      rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
      companionTabs: [
        { id: FOCUS_CHANGES_TAB_ID, kind: 'changes' },
        { id: 'file:/repo/alpha.ts', kind: 'file', path: '/repo/alpha.ts', title: 'alpha.ts' },
        { id: 'file:/repo/beta.ts', kind: 'file', path: '/repo/beta.ts', title: 'beta.ts' },
      ],
      activeCompanionTabId: FOCUS_CHANGES_TAB_ID,
      rightPaneTabOrder: [FOCUS_CHANGES_TAB_ID, 'file:/repo/alpha.ts', 'file:/repo/beta.ts'],
    });

    render(
      <TooltipProvider>
        <FocusTerminalHeader />
      </TooltipProvider>,
    );

    // Both active and inactive closable tabs reserve the close-button slot so hover never overlaps labels or badges.
    const changesTab = screen.getByRole('tab', { name: t('focus.rightPane.changesTab') });
    const alphaTab = screen.getByRole('tab', { name: 'alpha.ts' });
    expect(changesTab).toHaveClass('pl-2.5', 'pr-6');
    expect(alphaTab).toHaveClass('pl-2.5', 'pr-6');

    // Opening launcher and then clicking Changes cleans up the transient launcher tab.
    fireEvent.click(screen.getByRole('button', { name: t('focus.rightPane.addTab') }));
    expect(useFocusStore.getState().rightPaneTab).toBe('launcher');
    fireEvent.click(screen.getByRole('tab', { name: t('focus.rightPane.changesTab') }));
    expect(useFocusStore.getState().rightPaneTab).toBe('changes');
    expect(useFocusStore.getState().companionTabs.some((tab) => tab.kind === 'launcher')).toBe(false);

    // Simulate horizontal tab overflow to reveal fade masks and the overflow menu button.
    const tablist = document.querySelector<HTMLElement>('[data-slot="focus-right-tabs"]')!;
    const tabsWrap = document.querySelector<HTMLElement>('[data-slot="focus-right-tabs-wrap"]')!;
    Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 480 });
    Object.defineProperty(tablist, 'clientWidth', { configurable: true, value: 200 });
    tablist.scrollLeft = 0;
    fireEvent.scroll(tablist);

    expect(tabsWrap).not.toHaveAttribute('data-fade-left');
    expect(tabsWrap).toHaveAttribute('data-fade-right', 'true');
    const overflowButton = screen.getByRole('button', { name: t('focus.rightPane.allTabs') });
    expect(overflowButton).toBeVisible();

    fireEvent.click(overflowButton);
    const betaOption = await screen.findByRole('menuitemradio', { name: 'beta.ts' });
    fireEvent.click(betaOption);
    expect(useFocusStore.getState().activeCompanionTabId).toBe('file:/repo/beta.ts');
  });
});
