import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SftpTabBar } from '../sftp-tab-bar';
import { useSftpStore } from '@/stores/sftpStore';
import { useTransferStore } from '@/stores/transferStore';

const translationSpy = vi.hoisted(() => vi.fn((key: string) => key));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: translationSpy,
    locale: 'en-US',
  }),
}));

const initialState = useSftpStore.getState();

describe('SftpTabBar', () => {
  beforeEach(() => {
    useSftpStore.setState(initialState, true);
    useTransferStore.setState({ operations: [] });
    translationSpy.mockClear();
  });

  afterEach(async () => {
    // dnd-kit removes its one-shot click suppressor on the next timer tick.
    await new Promise((resolve) => setTimeout(resolve, 60));
  });

  it('warns when closing a tab would interrupt an active transfer', () => {
    const id = addConnection('Busy connection');
    useTransferStore.getState().addOperation({
      operationId: 'busy-upload',
      kind: 'upload',
      ownerId: id,
      totalBytes: 10,
      processedBytes: 1,
      totalSteps: 1,
      completedSteps: 0,
      status: 'running',
    });
    render(<SftpTabBar />);

    fireEvent.click(screen.getByRole('button', { name: 'sessionTab.close' }));

    expect(screen.getByText('sftp.tab.closeTransferWarning')).toBeInTheDocument();
  });

  it('does not rerender for a progress-only transfer update', () => {
    const id = addConnection('Busy connection');
    useTransferStore.getState().addOperation({
      operationId: 'busy-upload',
      kind: 'upload',
      ownerId: id,
      totalBytes: 10,
      processedBytes: 1,
      totalSteps: 1,
      completedSteps: 0,
      status: 'running',
    });
    render(<SftpTabBar />);
    translationSpy.mockClear();

    act(() => {
      useTransferStore.getState().updateUpload({
        operationId: 'busy-upload',
        currentPath: '/tmp/archive.zip',
        totalBytes: 10,
        uploadedBytes: 5,
        totalSteps: 1,
        completedSteps: 0,
      });
    });

    expect(translationSpy).not.toHaveBeenCalled();
  });

  const addConnection = (title: string): string => {
    useSftpStore.getState().addConnection(
      {
        sessionId: title,
        title,
        host: 'h',
        port: 22,
        username: 'u',
      },
      {
        host: 'h',
        port: 22,
        username: 'u',
        authMethod: 'password',
      },
    );
    return useSftpStore.getState().connections[0]?.id ?? '';
  };

  it('renders connection tabs', () => {
    addConnection('Conn A');
    addConnection('Conn B');
    render(
      <SftpTabBar
        onNewTabClick={vi.fn()}
        onTabContextMenu={vi.fn()}
      />,
    );
    expect(screen.getByText('Conn A')).toBeInTheDocument();
    expect(screen.getByText('Conn B')).toBeInTheDocument();
    expect(screen.getAllByRole('tab')[1]).not.toHaveClass('shadow-md');
  });

  it('renders a connection placeholder as a busy tab without tab actions', () => {
    useSftpStore.getState().beginConnectionAttempt({
      title: 'Pending server',
      host: 'h',
      port: 22,
      username: 'u',
      profileId: 'profile-1',
      connection: {
        host: 'h',
        port: 22,
        username: 'u',
        authMethod: 'password',
      },
    }, undefined, 'remote', 'attempt-1');
    const onTabContextMenu = vi.fn();

    render(<SftpTabBar onTabContextMenu={onTabContextMenu} />);

    const tab = screen.getByRole('tab', { name: 'Pending server' });
    expect(tab).toHaveAttribute('aria-busy', 'true');
    expect(within(tab).getByRole('status', { name: 'Loading' })).toBeInTheDocument();
    expect(within(tab).queryByRole('button')).not.toBeInTheDocument();

    fireEvent.contextMenu(tab, { clientX: 10, clientY: 20 });
    expect(onTabContextMenu).not.toHaveBeenCalled();
  });

  it('activates a tab when clicked', async () => {
    addConnection('Conn A');
    addConnection('Conn B');
    const connections = useSftpStore.getState().connections;
    const idB = connections[connections.length - 1]?.id ?? '';
    render(
      <SftpTabBar
        onNewTabClick={vi.fn()}
        onTabContextMenu={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByText('Conn B'));
    expect(useSftpStore.getState().activeConnectionId).toBe(idB);
  });

  it('activates a connection via pointerup fallback when its pointerdown was missed', () => {
    addConnection('Conn A');
    addConnection('Conn B');
    const connections = useSftpStore.getState().connections;
    const idA = connections[0]?.id ?? '';
    const idB = connections[1]?.id ?? '';
    render(
      <SftpTabBar
        onNewTabClick={vi.fn()}
        onTabContextMenu={vi.fn()}
      />,
    );

    const tabs = screen.getAllByRole('tab');
    fireEvent.pointerDown(tabs[0], { button: 0 });
    expect(useSftpStore.getState().activeConnectionId).toBe(idA);

    // The second tap's pointerdown is swallowed by WKWebView; only the release
    // reaches the tab. The fallback must still switch.
    fireEvent.pointerUp(tabs[1], { button: 0 });
    expect(useSftpStore.getState().activeConnectionId).toBe(idB);
  });

  it('does not activate a connection when a missed pointerdown releases on its close button', () => {
    addConnection('Conn A');
    addConnection('Conn B');
    const connections = useSftpStore.getState().connections;
    const idB = connections[1]?.id ?? '';
    render(
      <SftpTabBar
        onNewTabClick={vi.fn()}
        onTabContextMenu={vi.fn()}
      />,
    );

    const tabs = screen.getAllByRole('tab');
    fireEvent.pointerDown(tabs[1], { button: 0 });
    expect(useSftpStore.getState().activeConnectionId).toBe(idB);

    // If WKWebView drops the pointerdown for this tap, only the release reaches
    // the close button. The fallback activation handler must leave the active
    // connection alone so the button action does not also switch tabs.
    fireEvent.pointerUp(screen.getAllByRole('button', { name: 'sessionTab.close' })[0], { button: 0 });
    expect(useSftpStore.getState().activeConnectionId).toBe(idB);
  });

  it('lays out continuous tabs without outer inset', () => {
    addConnection('Conn A');
    addConnection('Conn B');
    addConnection('Conn C');
    addConnection('Conn D');
    const connections = useSftpStore.getState().connections;
    useSftpStore.getState().setActiveConnection(connections[1]?.id ?? null);

    render(<SftpTabBar />);

    expect(screen.getByRole('tablist')).toHaveClass('gap-0', 'p-0');
    for (const tab of screen.getAllByRole('tab')) {
      expect(tab.querySelector('[data-tab-separator]')).not.toBeInTheDocument();
    }
  });

  it('replaces the separator with an aligned drag insert indicator in the tab gap', async () => {
    addConnection('Conn A');
    addConnection('Conn B');
    addConnection('Conn C');
    render(<SftpTabBar />);

    const tabs = screen.getAllByRole('tab');
    const setRect = (element: HTMLElement, left: number): void => {
      element.getBoundingClientRect = vi.fn(() => ({
        left,
        right: left + 100,
        top: 0,
        bottom: 24,
        x: left,
        y: 0,
        width: 100,
        height: 24,
        toJSON: () => ({}),
      }));
    };
    setRect(tabs[0], 0);
    setRect(tabs[1], 105);
    setRect(tabs[2], 210);

    await act(async () => {
      fireEvent.pointerDown(tabs[2], {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 260,
        clientY: 10,
      });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 272, clientY: 10 });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 110, clientY: 10 });
    });

    const separator = tabs[0].querySelector('[data-tab-separator]');
    const indicator = tabs[1].querySelector('[data-drop-indicator="left"]');
    expect(separator).not.toBeInTheDocument();
    expect(indicator).toHaveClass('left-0');

    await act(async () => {
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 0, clientY: 10 });
    });
    const leadingIndicator = tabs[0].querySelector('[data-drop-indicator="left"]');
    expect(leadingIndicator).toHaveClass('left-0');

    await act(async () => {
      fireEvent.pointerUp(document, { pointerType: 'mouse', clientX: 0, clientY: 10 });
    });
    expect(document.querySelector('[data-drop-indicator]')).not.toBeInTheDocument();
  });

  it('offsets the trailing drag insert indicator from the last tab border', async () => {
    addConnection('Conn A');
    addConnection('Conn B');
    addConnection('Conn C');
    render(<SftpTabBar />);

    const tabs = screen.getAllByRole('tab');
    const setRect = (element: HTMLElement, left: number): void => {
      element.getBoundingClientRect = vi.fn(() => ({
        left,
        right: left + 100,
        top: 0,
        bottom: 24,
        x: left,
        y: 0,
        width: 100,
        height: 24,
        toJSON: () => ({}),
      }));
    };
    setRect(tabs[0], 0);
    setRect(tabs[1], 105);
    setRect(tabs[2], 210);

    await act(async () => {
      fireEvent.pointerDown(tabs[0], {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 50,
        clientY: 10,
      });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 62, clientY: 10 });
      fireEvent.pointerMove(document, { pointerType: 'mouse', buttons: 1, clientX: 330, clientY: 10 });
    });

    const indicator = tabs[2].querySelector('[data-drop-indicator="right"]');
    expect(indicator).toHaveClass('right-0');
    const draggedId = tabs[0].dataset.sftpTab;
    const overlayTab = Array.from(document.querySelectorAll<HTMLElement>(`[data-sftp-tab="${draggedId}"]`))
      .find((tab) => tab !== tabs[0]);
    expect(overlayTab?.closest('[inert]')?.parentElement?.style.transform)
      .toContain('translate3d(332px, 12px, 0)');

    await act(async () => {
      fireEvent.pointerUp(document, { pointerType: 'mouse', clientX: 330, clientY: 10 });
    });
    expect(document.querySelector('[data-drop-indicator]')).not.toBeInTheDocument();
  });

  it('closes a tab after confirming in the dialog', async () => {
    addConnection('Conn A');
    render(
      <SftpTabBar
        onNewTabClick={vi.fn()}
        onTabContextMenu={vi.fn()}
      />,
    );
    const closeButton = screen.getByRole('button', { name: 'sessionTab.close' });
    await userEvent.click(closeButton);
    // Connection is kept until the dialog is confirmed
    expect(useSftpStore.getState().connections).toHaveLength(1);

    await userEvent.click(screen.getByRole('button', { name: 'common.close' }));
    expect(useSftpStore.getState().connections).toHaveLength(0);
  });

  it('keeps the tab when the close confirmation is cancelled', async () => {
    addConnection('Conn A');
    render(
      <SftpTabBar
        onNewTabClick={vi.fn()}
        onTabContextMenu={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'sessionTab.close' }));
    await userEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(useSftpStore.getState().connections).toHaveLength(1);
  });

  it('renders a compact pin icon for pinned tabs', () => {
    const connectionId = addConnection('Conn A');
    useSftpStore.getState().togglePin(connectionId);

    render(
      <SftpTabBar
        onNewTabClick={vi.fn()}
        onTabContextMenu={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'sessionTab.unpin' }).querySelector('svg')).toHaveClass(
      'size-3',
    );
  });

  it('calls onNewTabClick when empty tab bar space is double-clicked', async () => {
    addConnection('Conn A');
    const onNewTabClick = vi.fn();
    const { container } = render(
      <SftpTabBar
        onNewTabClick={onNewTabClick}
        onTabContextMenu={vi.fn()}
      />,
    );
    await userEvent.dblClick(container.firstChild as HTMLElement);
    expect(onNewTabClick).toHaveBeenCalled();
  });

  it('ignores ancestor dblclick synthesized across tabs or tab controls after a dropped trackpad release', () => {
    addConnection('Conn A');
    addConnection('Conn B');
    const onNewTabClick = vi.fn();
    const { container } = render(
      <SftpTabBar
        onNewTabClick={onNewTabClick}
        onTabContextMenu={vi.fn()}
      />,
    );

    const tabBar = container.querySelector<HTMLElement>('[data-sftp-tab-bar]')!;
    const tablist = screen.getByRole('tablist');
    const [tabA, tabB] = screen.getAllByRole('tab');
    const slotA = tabA.parentElement!;
    const closeA = within(slotA).getByRole('button', { name: 'sessionTab.close' });
    const actions = container.querySelector<HTMLElement>('[data-sftp-tab-actions]')!;

    fireEvent.mouseDown(tabA, { button: 0, detail: 1 });
    fireEvent.mouseUp(tabA, { button: 0, detail: 1 });
    fireEvent.mouseDown(tabA, { button: 0, detail: 2 });
    fireEvent.mouseUp(tabB, { button: 0, detail: 2 });
    fireEvent.doubleClick(tablist, { button: 0, detail: 2 });
    expect(onNewTabClick).not.toHaveBeenCalled();

    fireEvent.mouseDown(tabA, { button: 0, detail: 1 });
    fireEvent.mouseUp(tabA, { button: 0, detail: 1 });
    fireEvent.mouseDown(tabA, { button: 0, detail: 2 });
    fireEvent.mouseUp(closeA, { button: 0, detail: 2 });
    fireEvent.doubleClick(slotA, { button: 0, detail: 2 });
    expect(onNewTabClick).not.toHaveBeenCalled();

    fireEvent.mouseDown(tabA, { button: 0, detail: 1 });
    fireEvent.mouseUp(tabA, { button: 0, detail: 1 });
    fireEvent.mouseDown(tabA, { button: 0, detail: 2 });
    fireEvent.mouseUp(actions, { button: 0, detail: 2 });
    fireEvent.doubleClick(tabBar, { button: 0, detail: 2 });
    expect(onNewTabClick).not.toHaveBeenCalled();

    fireEvent.mouseDown(actions, { button: 0, detail: 1 });
    fireEvent.mouseUp(actions, { button: 0, detail: 1 });
    fireEvent.mouseDown(actions, { button: 0, detail: 2 });
    fireEvent.mouseUp(actions, { button: 0, detail: 2 });
    fireEvent.doubleClick(actions, { button: 0, detail: 2 });
    expect(onNewTabClick).toHaveBeenCalledTimes(1);
  });

  it('matches the compact terminal tab strip and preserves action width', () => {
    addConnection('Conn A');
    addConnection('Conn B');
    const connections = useSftpStore.getState().connections;
    useSftpStore.getState().setActiveConnection(connections[0]?.id ?? null);

    const { container } = render(<SftpTabBar />);

    const tabs = screen.getAllByRole('tab');
    expect(container.firstChild).toHaveClass('h-8', 'my-0', 'py-0', 'bg-app-surface-muted');
    expect(container.firstChild).not.toHaveClass('after:border-b', 'after:border-app-border/50', 'after:bg-app-bg');
    expect(container.querySelector('[data-slot="scroll-area"]')).toHaveClass('h-8', '[&>[data-slot=scroll-area-scrollbar]]:z-30');
    expect(screen.getByRole('tablist')).toHaveClass('h-8', 'min-w-full', 'p-0', 'gap-0');
    for (const tab of tabs) {
      expect(tab.parentElement).toHaveClass('h-8', 'session-tab-slot');
      expect(tab.parentElement).not.toHaveClass('py-1');
      expect(tab).toHaveClass('h-8', 'min-w-28', 'max-w-60', 'px-1.5', 'gap-1');
      expect(tab).not.toHaveClass('w-42');
      expect(tab.querySelector('span.truncate')).toHaveClass('font-normal');
    }
    expect(tabs[0]).toHaveClass('h-8', 'rounded-t-md', 'border-x', 'border-(--terminal-tab-border)', 'bg-app-surface', 'text-app-text');
    expect(tabs[0]).not.toHaveClass('border', 'border-t', 'shadow-xs');
    const close = tabs[1].nextElementSibling;
    expect(close).toHaveAttribute('aria-label', 'sessionTab.close');
    expect(tabs[1].firstElementChild).toHaveClass('mr-6');
    expect(close).toHaveClass('session-tab-action', 'invisible', 'group-hover/session-tab-slot:visible', 'group-focus-within/session-tab-slot:visible');
    expect(close).not.toHaveClass('hidden');
    expect(tabs[1]).toHaveClass('border-transparent', 'bg-transparent', 'hover:bg-accent');
  });

  it('draws the active tab border on the tab itself', () => {
    addConnection('Conn A');
    addConnection('Conn B');
    const connections = useSftpStore.getState().connections;
    useSftpStore.getState().setActiveConnection(connections[0]?.id ?? null);

    render(<SftpTabBar />);

    const tabs = screen.getAllByRole('tab');
    expect(tabs[0]).toHaveClass('rounded-t-md', 'border-x', 'border-(--terminal-tab-border)');
    expect(tabs[0].querySelector('[data-active-tab-indicator]')).toBeNull();
  });

  it('renders a visible new-tab button immediately after the tabs when onNewTabClick is provided', async () => {
    addConnection('Conn A');
    const onNewTabClick = vi.fn();
    const { container } = render(<SftpTabBar onNewTabClick={onNewTabClick} />);

    const scrollArea = container.querySelector<HTMLElement>('[data-slot="scroll-area"]')!;
    const actions = container.querySelector<HTMLElement>('[data-sftp-tab-actions]')!;
    const newTabButton = screen.getByRole('button', { name: 'settings.shortcuts.newSftpConnection' });

    expect(scrollArea).toHaveClass('flex-initial', 'min-w-0');
    expect(scrollArea).not.toHaveClass('flex-1');
    expect(actions).toHaveClass('grow', 'shrink-0');
    expect(scrollArea.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(newTabButton).toHaveClass(
      'shrink-0',
      'opacity-45',
      'group-hover/tabbar:opacity-100',
      'focus-visible:opacity-100',
    );

    await userEvent.click(newTabButton);
    expect(onNewTabClick).toHaveBeenCalledTimes(1);

    // Double-clicking the empty trailing region inside actions opens a new tab.
    fireEvent.doubleClick(actions);
    expect(onNewTabClick).toHaveBeenCalledTimes(2);

    // Double-clicking the button itself does not trigger the bar's empty-space handler.
    fireEvent.doubleClick(newTabButton);
    expect(onNewTabClick).toHaveBeenCalledTimes(2);
  });

  it('does not draw a border on inactive tabs', () => {
    addConnection('Conn A');
    addConnection('Conn B');
    const connections = useSftpStore.getState().connections;
    useSftpStore.getState().setActiveConnection(connections[0]?.id ?? null);

    render(<SftpTabBar />);

    const tabs = screen.getAllByRole('tab');
    expect(tabs[1]).toHaveClass('border-transparent');
    expect(tabs[1].querySelector('[data-active-tab-indicator]')).toBeNull();
  });
});
