import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AiQueueDock } from '@/components/ai/workspace/ai-queue-dock';
import { AiComposerSeat } from '@/components/ai/workspace/ai-composer-seat';
import { AiSessionBrowser } from '@/components/ai/workspace/ai-session-browser';
import { AiWorkspaceRoot } from '@/components/ai/workspace/ai-workspace-root';
import { createAiWorkspaceNavigationState } from '@/lib/ai/panel-route';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import type { AiInboxItem, AiSessionSummary } from '@/lib/ai/session-adapter';

const queue: readonly AiInboxItem[] = [
  {
    id: 'item-a', clientSubmissionId: 'submission-a', lane: 'nextTurn',
    content: 'First queued task', state: 'queued', source: 'user',
  },
  {
    id: 'item-b', clientSubmissionId: 'submission-b', lane: 'nextTurn',
    content: 'Second queued task', state: 'queued', source: 'user',
  },
];

const agentSummary: AiSessionSummary = {
  id: 'agent-session-1',
  kind: 'agent',
  title: 'Original title',
  updatedAt: '2026-09-03T00:00:00.000Z',
  status: 'idle',
  scopeKey: 'terminal-1',
  archived: false,
  revision: 7,
};

beforeEach(async () => {
  cleanup();
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
});

afterEach(cleanup);

describe('Queue Dock', () => {
  it('shows receipt uncertainty and image-only inputs without offering unsafe edits', () => {
    render(<AiQueueDock items={[{ ...queue[0], state: 'pending', confirming: true,
      content: '', hasImages: true }]} />);
    expect(screen.getByText('Confirming receipt')).toBeVisible();
    expect(screen.getByText('Attached images')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Edit queued input' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove queued input' })).toBeNull();
  });

  it('keeps compact single-row queue chrome without a redundant direction icon', () => {
    const { container } = render(<AiQueueDock items={[queue[0]]} />);
    const row = container.querySelector('.ai-queue-row');

    expect(row?.querySelectorAll(':scope > svg')).toHaveLength(1);
    expect(row?.querySelector('.ai-queue-row-content > svg')).toBeNull();
    const actions = row?.querySelectorAll<HTMLButtonElement>('.ai-queue-actions button') ?? [];
    expect(actions).toHaveLength(2);
    for (const action of actions) {
      expect(action).toHaveClass('size-6', '[&_svg]:size-3');
    }
  });

  it('supports keyboard edit recall, remove, and complete same-lane reorder intents', async () => {
    const user = userEvent.setup();
    const remove = vi.fn();
    const reorder = vi.fn();
    render(
      <AiComposerSeat phase="active" status="waiting"
        inbox={queue}
        onRemoveQueueItem={remove}
        onReorderQueueLane={reorder}
      />,
    );

    await user.click(screen.getAllByRole('button', { name: 'Edit queued input' })[0]);
    expect(remove).toHaveBeenCalledWith(queue[0]);
    await waitFor(() => expect(screen.getByTestId('ai-workspace-composer')).toHaveTextContent('First queued task'));
    expect(document.querySelector('[data-queue-edit-composer]')).toBeNull();

    expect(screen.queryByRole('button', { name: 'Reorder queued input' })).toBeNull();
    const rows = screen.getAllByRole('listitem');
    expect(rows[0]).toHaveAttribute('data-draggable', 'true');
    expect(rows[1]).toHaveAttribute('data-draggable', 'true');
    rows[0].getBoundingClientRect = () => ({ x: 0, y: 0, width: 320, height: 32, top: 0, right: 320, bottom: 32, left: 0, toJSON: () => ({}) });
    rows[1].getBoundingClientRect = () => ({ x: 0, y: 32, width: 320, height: 32, top: 32, right: 320, bottom: 64, left: 0, toJSON: () => ({}) });
    rows[0].focus();
    await user.keyboard(' {ArrowDown} ');
    expect(reorder).toHaveBeenCalledWith('nextTurn', ['item-b', 'item-a']);

    await user.click(screen.getAllByRole('button', { name: 'Remove queued input' })[1]);
    expect(remove).toHaveBeenCalledWith(queue[1]);
  });

  it('recalls queued input directly into the regular composer without altering toolbar controls', async () => {
    const user = userEvent.setup();
    const edit = vi.fn(async () => true);
    render(
      <AiComposerSeat
        phase="active"
        status="running"
        currentSessionId="session-1"
        inbox={[queue[0]]}
        defaultDraft="Old draft"
        modelLabel="MiniMax-M3.1-Flash"
        permissionControl={<button type="button">Request approval</button>}
        executionSurfaceControl={<button type="button">Direct execution</button>}
        onEditQueueItem={edit}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Edit queued input' }));
    expect(edit).toHaveBeenCalledExactlyOnceWith(queue[0]);
    expect(document.querySelector('[data-queue-edit-composer]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Request approval' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Direct execution' })).toBeVisible();
    expect(screen.getByRole('button', { name: /MiniMax-M3\.1-Flash/ })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Running input behavior' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Queue for next turn' })).toBeVisible();
  });

  it('keeps the existing draft when recalling a queued item fails', async () => {
    const user = userEvent.setup();
    const remove = vi.fn(async () => false);
    render(
      <AiComposerSeat
        phase="active"
        status="waiting"
        inbox={[queue[0]]}
        defaultDraft="Keep my draft"
        onRemoveQueueItem={remove}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Edit queued input' }));
    expect(remove).toHaveBeenCalledExactlyOnceWith(queue[0]);
    expect(screen.getByTestId('ai-workspace-composer')).toHaveTextContent('Keep my draft');
  });

  it('shows pending and conflict feedback without retry buttons or changing projected rows locally', async () => {
    const { rerender } = render(
      <AiQueueDock
        items={queue}
        mutation={{
          intent: { type: 'remove', itemId: 'item-a' },
          status: 'pending', error: null, conflict: false,
        }}
      />,
    );
    expect(screen.getByLabelText('Updating queued input')).toBeVisible();
    expect(screen.getByText('First queued task')).toBeVisible();

    rerender(
      <AiQueueDock
        items={queue}
        mutation={{
          intent: { type: 'remove', itemId: 'item-a' },
          status: 'failed', error: 'current revision 9', conflict: true,
        }}
      />,
    );
    expect(screen.getByText('Queue changed elsewhere')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    const details = within(screen.getByRole('alert')).getByRole('button', { name: 'Technical details' });
    expect(details).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('current revision 9')).toBeNull();
    await userEvent.click(details);
    expect(screen.getByText('current revision 9')).toBeVisible();
  });
});

describe('Session Browser rename', () => {
  it('routes the history-page new button straight to Agent', async () => {
    const user = userEvent.setup();
    const onNewSession = vi.fn();
    render(
      <AiWorkspaceRoot
        view={null}
        scope="terminal"
        navigation={{ ...createAiWorkspaceNavigationState(), route: { kind: 'sessions' } }}
        canStartAgent
        onNewSession={onNewSession}
      />,
    );

    const newSessionButton = screen.getByRole('button', { name: 'New conversation' });
    await user.click(newSessionButton);
    expect(onNewSession).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menuitem')).toBeNull();
  });

  it('keeps rename pending until the committed list projection carries the title', async () => {
    const user = userEvent.setup();
    const rename = vi.fn();
    const props = {
      loading: false,
      error: null,
      archivingId: null,
      renameError: null,
      onBack: vi.fn(),
      onNew: vi.fn(),
      onOpen: vi.fn(),
      onArchive: vi.fn(),
      onRename: rename,
    };
    const { rerender } = render(
      <AiSessionBrowser {...props} sessions={[agentSummary]} renamingId={null} />,
    );
    await user.hover(screen.getByRole('treeitem'));
    await user.click(screen.getByRole('button', { name: 'More actions for Original title' }));
    for (const item of await screen.findAllByRole('menuitem')) {
      expect(item.querySelector('svg')).toBeNull();
    }
    await user.click(await screen.findByRole('menuitem', { name: 'Rename session' }));
    const renameDialog = await screen.findByRole('alertdialog');
    const renameFooter = renameDialog.querySelector('[data-slot="alert-dialog-footer"]');
    expect(renameFooter).not.toBeNull();
    const renameFooterButtons = within(renameFooter as HTMLElement).getAllByRole('button');
    expect(renameFooterButtons).toHaveLength(2);
    for (const button of renameFooterButtons) {
      expect(button).toHaveClass('h-8', 'text-xs');
    }
    const input = screen.getByRole('textbox', { name: 'Session title' });
    await user.clear(input);
    await user.type(input, 'Committed title');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(rename).toHaveBeenCalledWith(agentSummary, 'Committed title');

    rerender(
      <AiSessionBrowser {...props} sessions={[agentSummary]} renamingId="agent-session-1" />,
    );
    expect(screen.getByRole('textbox', { name: 'Session title' })).toBeDisabled();

    rerender(
      <AiSessionBrowser
        {...props}
        sessions={[{ ...agentSummary, title: 'Committed title', revision: 8 }]}
        renamingId={null}
      />,
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps only status filters, hides mode labels, and creates Agent sessions directly', async () => {
    const user = userEvent.setup();
    const onNew = vi.fn();
    const idleAgent: AiSessionSummary = {
      ...agentSummary, id: 'idle', title: 'Idle task', revision: undefined,
    };
    const runningAgent: AiSessionSummary = {
      ...agentSummary, id: 'shared', title: 'Running task', status: 'running',
    };
    const completedAgent: AiSessionSummary = {
      ...agentSummary, id: 'completed', title: 'Completed task', status: 'completed',
    };
    const archivedAgent: AiSessionSummary = {
      ...agentSummary, id: 'archived', title: 'Archived task', archived: true,
    };
    render(
      <AiSessionBrowser
        sessions={[idleAgent, runningAgent, completedAgent, archivedAgent]}
        activeSessionKey="agent:shared"
        loading={false}
        error={null}
        archivingId={null}
        canStartAgent
        onBack={vi.fn()}
        onNew={onNew}
        onOpen={vi.fn()}
        onArchive={vi.fn()}
        onRename={vi.fn()}
      />,
    );

    const rows = screen.getAllByRole('treeitem');
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.textContent?.includes('Running task'))).toHaveAttribute('aria-selected', 'true');
    expect(rows.find((row) => row.textContent?.includes('Idle task'))).toHaveAttribute('aria-selected', 'false');
    expect(screen.queryByText('Archived task')).toBeNull();
    expect(screen.getByText('Idle task').closest('button')).not.toHaveAttribute('title');

    await user.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(onNew).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menuitem')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Filter sessions' }));
    expect((await screen.findAllByRole('menuitemradio')).map((item) => item.textContent)).toEqual([
      'All',
      'Running',
      'Archived',
    ]);
    await user.click(screen.getByRole('menuitemradio', { name: 'Running' }));
    expect(screen.queryByRole('menuitemradio')).toBeNull();
    expect(screen.getAllByRole('treeitem')).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Filter sessions' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'All' }));
    expect(screen.queryByRole('menuitemradio')).toBeNull();

    await user.type(screen.getByRole('searchbox', { name: 'Search sessions' }), 'completed');
    expect(screen.getAllByRole('treeitem')).toHaveLength(1);
    expect(screen.getByText('Completed task')).toBeVisible();

    await user.clear(screen.getByRole('searchbox', { name: 'Search sessions' }));
    const completedRow = screen.getByText('Completed task').closest('[role="treeitem"]');
    expect(completedRow).not.toBeNull();
    await user.hover(completedRow!);
    await user.click(screen.getByRole('button', { name: 'More actions for Completed task' }));
    expect(await screen.findByRole('menuitem', { name: 'Archive' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Rename session' })).toBeNull();
  });

  it('uses consistent semantic media for archive and permanent-delete confirmations', async () => {
    const user = userEvent.setup();
    const completed = {
      ...agentSummary,
      id: 'completed',
      title: 'Completed task',
      status: 'completed' as const,
    };
    const archived = {
      ...agentSummary,
      id: 'archived',
      title: 'Archived task',
      archived: true,
    };

    render(
      <AiSessionBrowser
        sessions={[completed, archived]}
        loading={false}
        error={null}
        archivingId={null}
        onBack={vi.fn()}
        onNew={vi.fn()}
        onOpen={vi.fn()}
        onArchive={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    await user.hover(screen.getByRole('treeitem'));
    await user.click(screen.getByRole('button', { name: 'More actions for Completed task' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Archive' }));

    let dialog = screen.getByRole('alertdialog');
    expect(dialog.querySelector('.lucide-archive')).toBeInTheDocument();
    expect(dialog.querySelector('[data-slot="alert-dialog-media"]')).toHaveClass('bg-muted');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    await user.click(screen.getByRole('button', { name: 'Filter sessions' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Archived' }));
    await user.hover(screen.getByRole('treeitem'));
    await user.click(screen.getByRole('button', { name: 'More actions for Archived task' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete permanently' }));

    dialog = screen.getByRole('alertdialog');
    expect(dialog.querySelector('.lucide-trash-2')).toBeInTheDocument();
    expect(dialog.querySelector('[data-slot="alert-dialog-media"]')).toHaveClass(
      'bg-destructive/10',
      'text-destructive',
    );
  });

  it('retains the rename input and exposes a revision conflict', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <AiSessionBrowser
        sessions={[agentSummary]}
        loading={false}
        error={null}
        archivingId={null}
        renamingId={null}
        renameError={null}
        onBack={vi.fn()}
        onNew={vi.fn()}
        onOpen={vi.fn()}
        onArchive={vi.fn()}
        onRename={vi.fn()}
      />,
    );
    await user.hover(screen.getByRole('treeitem'));
    await user.click(screen.getByRole('button', { name: 'More actions for Original title' }));
    for (const item of await screen.findAllByRole('menuitem')) {
      expect(item.querySelector('svg')).toBeNull();
    }
    await user.click(await screen.findByRole('menuitem', { name: 'Rename session' }));
    await user.clear(screen.getByRole('textbox', { name: 'Session title' }));
    await user.type(screen.getByRole('textbox', { name: 'Session title' }), 'Retry title');
    rerender(
      <AiSessionBrowser
        sessions={[agentSummary]}
        loading={false}
        error={null}
        archivingId={null}
        renamingId={null}
        renameError="Agent Runtime revision conflict: current revision 9"
        onBack={vi.fn()}
        onNew={vi.fn()}
        onOpen={vi.fn()}
        onArchive={vi.fn()}
        onRename={vi.fn()}
      />,
    );
    expect(screen.getByText(/current revision 9/)).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Session title' })).toHaveValue('Retry title');
  });
});


describe('Queue steering controls', () => {
  it('steers a single row independently of ordering and explains the step boundary', async () => {
    const user = userEvent.setup();
    const steer = vi.fn();
    const reorder = vi.fn();
    const { rerender } = render(<AiQueueDock items={[queue[0]]} running onSteer={steer} onReorder={reorder} />);
    const button = screen.getByRole('button', { name: 'Steer now' });
    await user.hover(button);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Use this input at the next step of the current task. The model or tool call in progress will finish first.');
    await user.click(button);
    expect(steer).toHaveBeenCalledWith(queue[0]);
    expect(reorder).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Reorder queued input' })).toBeNull();
    rerender(<AiQueueDock items={[queue[0]]} running onSteer={steer} mutation={{ intent: { type: 'steer', itemId: queue[0].id }, status: 'pending', error: null, conflict: false }} />);
    expect(screen.getByRole('button', { name: 'Steer now' })).toBeDisabled();
    expect(screen.getByLabelText('Updating queued input')).toBeVisible();
    expect(screen.getByText(queue[0].content)).toBeVisible();
  });

  it.each([
    { item: queue[0], running: false, mutable: true },
    { item: queue[0], running: true, mutable: false },
    { item: { ...queue[0], lane: 'nextStep' as const }, running: true, mutable: true },
    { item: { ...queue[0], state: 'pending' as const }, running: true, mutable: true },
    { item: { ...queue[0], state: 'claimed' as const }, running: true, mutable: true },
    { item: { ...queue[0], source: 'runtime' as const }, running: true, mutable: true },
  ])('does not offer steer for an ineligible row: %j', ({ item, running, mutable }) => {
    render(<AiQueueDock items={[item]} running={running} mutable={mutable} onSteer={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Steer now' })).toBeNull();
  });

  it('keeps a failed operation visible without retry buttons after the queue becomes empty', async () => {
    render(<AiQueueDock items={[]} mutation={{ intent: { type: 'steer', itemId: 'gone' }, status: 'failed', error: 'receipt unavailable', conflict: false }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Queue update failed');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await userEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Technical details' }));
    expect(screen.getByText('receipt unavailable')).toBeVisible();
  });

  it('localizes the dedicated action and timing in Chinese', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    const user = userEvent.setup();
    render(<AiQueueDock items={[queue[0]]} running onSteer={vi.fn()} />);
    await user.hover(screen.getByRole('button', { name: '立即介入' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('在当前任务的下一步骤生效；正在进行的模型或工具调用会先完成。');
  });

  it('scrolls to the bottom when a new item is appended without jumping on state updates or removals', () => {
    const { container, rerender } = render(<AiQueueDock items={queue} />);
    const viewport = container.querySelector<HTMLDivElement>('[data-slot="scroll-area-viewport"]');
    expect(viewport).not.toBeNull();
    Object.defineProperty(viewport!, 'scrollHeight', { configurable: true, get: () => 240 });
    viewport!.scrollTop = 12;

    const pendingThird: AiInboxItem = {
      id: 'op-3',
      clientSubmissionId: 'op-3',
      lane: 'nextTurn',
      content: 'Third queued task',
      state: 'pending',
      source: 'user',
    };
    rerender(<AiQueueDock items={[...queue, pendingThird]} />);
    expect(viewport!.scrollTop).toBe(240);

    // Committing the same submission or removing an item must not force-scroll.
    viewport!.scrollTop = 40;
    rerender(<AiQueueDock items={[...queue, { ...pendingThird, id: 'runtime-3', state: 'queued' }]} />);
    expect(viewport!.scrollTop).toBe(40);

    rerender(<AiQueueDock items={[queue[0], { ...pendingThird, id: 'runtime-3', state: 'queued' }]} />);
    expect(viewport!.scrollTop).toBe(40);

    // Adding a nextStep item above nextTurn scrolls the queue viewport to reveal it without scrolling ancestors.
    const nextStepItem: AiInboxItem = {
      id: 'step-1',
      clientSubmissionId: 'step-1',
      lane: 'nextStep',
      content: 'Steer immediately',
      state: 'queued',
      source: 'user',
    };
    viewport!.scrollTop = 64;
    rerender(<AiQueueDock items={[queue[0], { ...pendingThird, id: 'runtime-3', state: 'queued' }, nextStepItem]} />);
    expect(viewport!.scrollTop).toBe(0);
  });

  it('resets collapsed state after the queue empties and adds overflow-aware row padding', async () => {
    const user = userEvent.setup();
    const { container, rerender } = render(<AiQueueDock items={queue} />);
    const row = container.querySelector('.ai-queue-row');
    expect(row).toHaveClass('pr-[5px]', 'group-data-[has-overflow-y]/scroll-area:pr-3');

    const header = screen.getByRole('button', { name: 'Queue · 2' });
    await user.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);

    rerender(<AiQueueDock items={[]} />);
    rerender(<AiQueueDock items={queue} />);
    expect(screen.getByRole('button', { name: 'Queue · 2' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('allows dismissing a failed queue notice even when the queue is empty', async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(
      <AiQueueDock
        items={[]}
        mutation={{ intent: { type: 'remove', itemId: 'gone' }, status: 'failed', error: 'gone', conflict: false }}
        onRetry={vi.fn()}
        onDismiss={onDismiss}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});
