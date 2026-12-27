import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AiSessionRecordsDialog } from '../ai-session-records-dialog';
import type { AiSessionView } from '@/lib/ai/session-adapter';
import { useWorkbenchWorkspaceStore } from '@/stores/workbenchWorkspaceStore';
import type { AgentSessionListItem } from '@/types/agent-session';

const mocks = vi.hoisted(() => ({
  archive: vi.fn(),
  cancel: vi.fn(),
  delete: vi.fn(),
  dispose: vi.fn(),
  list: vi.fn(),
  open: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/ipc/tauri')>(),
  invokeArchiveAgentRuntimeSession: mocks.archive,
  invokeCancelAgentRuntime: mocks.cancel,
  invokeDeleteAgentRuntimeSession: mocks.delete,
  invokeListAgentRuntimeSessions: mocks.list,
}));

vi.mock('@/lib/ai/agent-session-adapter', () => ({
  createAgentSessionAdapter: () => ({ open: mocks.open, dispose: mocks.dispose }),
}));

vi.mock('../workspace/ai-conversation', () => ({
  AiConversation: ({ nodes }: { nodes: readonly unknown[] }) => (
    <div data-testid="conversation-transcript">{nodes.length} nodes</div>
  ),
}));

vi.mock('@/hooks/useToast', () => ({
  useToast: () => ({ error: mocks.toastError, success: mocks.toastSuccess }),
}));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    locale: 'en-US',
    t: (key: string, values?: Record<string, string>) => (
      values?.title ? `${key} ${values.title}` : key
    ),
  }),
}));

function record(id: string, targetId: string, title: string, createdAtUnixMs: number, options?: {
  archived?: boolean;
  ended?: boolean;
}): AgentSessionListItem {
  return {
    header: {
      sessionId: id,
      title,
      goal: title,
      taskId: `task-${id}`,
      target: { kind: 'local', targetId, sessionId: targetId, label: targetId },
      executionSurface: 'direct',
      createdAtUnixMs,
    },
    status: 'idle',
    ended: options?.ended ?? false,
    archived: options?.archived ?? false,
    eventCount: 3,
    pendingTurns: 0,
    pendingStepMessages: 0,
  } as AgentSessionListItem;
}

describe('AI conversation record management', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.list.mockResolvedValue({ sessions: [] });
    mocks.cancel.mockResolvedValue({ ended: true });
    mocks.archive.mockResolvedValue({ archived: true });
    mocks.delete.mockResolvedValue(undefined);
    mocks.open.mockResolvedValue({
      summary: { id: 'old-terminal', title: 'Old terminal conversation' },
      nodes: [{ kind: 'userMessage' }],
      status: 'idle',
      throughSeq: 3,
    } as unknown as AiSessionView);
  });

  it('lists records across terminal IDs and opens a read-only transcript', async () => {
    const oldTerminal = record('old-terminal', 'terminal-disconnected', 'Old terminal conversation', 200);
    const workbench = record('workbench', 'workbench-ai', 'Workbench conversation', 100);
    mocks.list.mockReset()
      .mockResolvedValueOnce({ sessions: [workbench], nextCursor: 'workbench' })
      .mockResolvedValueOnce({ sessions: [oldTerminal] });

    render(<AiSessionRecordsDialog onOpenChange={vi.fn()} />);

    const title = await screen.findByText('Old terminal conversation');
    expect(screen.getByRole('dialog')).toHaveClass('border-border/60', 'bg-card', 'sm:rounded-2xl', 'overflow-hidden');
    const search = screen.getByRole('searchbox');
    expect(search).toHaveClass('h-8', 'rounded-lg');
    expect(search.parentElement?.parentElement).toHaveClass('py-2.5');
    expect(screen.getByRole('combobox')).toHaveAttribute('data-size', 'sm');
    expect(screen.getByRole('combobox')).toHaveAttribute('data-variant', 'ghost');
    expect(screen.getByRole('button', { name: 'common.refresh' })).toHaveClass('size-8');
    expect(screen.getByRole('button', { name: 'common.refresh' })).toHaveAttribute('data-variant', 'soft');
    expect(screen.getByRole('button', { name: 'settings.ai.records.deleteAll' })).toHaveClass('h-8');
    expect(screen.getByRole('button', { name: 'settings.ai.records.deleteAll' })).toHaveAttribute('data-variant', 'destructiveSoft');
    expect(title).not.toHaveAttribute('title');
    expect(screen.getByText('Workbench conversation')).toBeInTheDocument();
    expect(mocks.list).toHaveBeenNthCalledWith(1, { limit: 256 });
    expect(mocks.list).toHaveBeenNthCalledWith(2, { limit: 256, cursor: 'workbench' });

    const row = title.closest('[data-slot="session-record-row"]')!;
    expect(row).toHaveClass('px-3', 'py-2.5');
    fireEvent.click(within(row as HTMLElement).getByRole('button', { name: 'settings.ai.records.view' }));

    await waitFor(() => expect(mocks.open).toHaveBeenCalledWith('old-terminal'));
    expect(await screen.findByTestId('conversation-transcript')).toHaveTextContent('1 nodes');
    expect(screen.getByTestId('conversation-transcript').parentElement)
      .toHaveClass('ai-session-records-detail', 'flex', 'flex-col', 'min-h-0', 'flex-1');
    const backButton = screen.getByRole('button', { name: 'settings.ai.records.back' });
    expect(backButton).toHaveClass('gap-1');
    const backIcon = backButton.querySelector('svg');
    expect(backIcon).not.toBeNull();
    expect(backIcon).toHaveAttribute('data-icon', 'inline-start');
    expect(backIcon).toHaveAttribute('aria-hidden', 'true');
    fireEvent.click(backButton);
    expect(mocks.dispose).toHaveBeenCalled();
    expect(screen.getByText('Workbench conversation')).toBeInTheDocument();
  });

  it('shows source records when viewing a continued conversation', async () => {
    const continuation = record('continued', 'terminal-new', 'Continued conversation', 300);
    mocks.list.mockResolvedValue({ sessions: [continuation] });
    mocks.open.mockImplementation(async (id: string) => ({
      summary: { id },
      snapshot: { value: { header: id === 'continued'
        ? { continuedFromSessionId: 'old-terminal' } : {} } },
      nodes: [{ kind: 'userMessage', key: `user:${id}`, sessionId: id }],
      status: 'idle', throughSeq: 3,
    } as unknown as AiSessionView));

    render(<AiSessionRecordsDialog onOpenChange={vi.fn()} />);
    const title = await screen.findByText('Continued conversation');
    fireEvent.click(within(title.closest('[data-slot="session-record-row"]') as HTMLElement)
      .getByRole('button', { name: 'settings.ai.records.view' }));
    expect(await screen.findByTestId('conversation-transcript')).toHaveTextContent('2 nodes');
    expect(mocks.open).toHaveBeenCalledWith('old-terminal');
  });

  it('confirms and permanently deletes an active record in runtime order', async () => {
    const oldTerminal = record('old-terminal', 'terminal-disconnected', 'Old terminal conversation', 200);
    let available = [oldTerminal];
    mocks.list.mockImplementation(async () => ({ sessions: available }));
    mocks.delete.mockImplementation(async () => { available = []; });
    const onDeleted = vi.fn();
    window.addEventListener('shellspan:ai-session-deleted', onDeleted);

    render(<AiSessionRecordsDialog onOpenChange={vi.fn()} />);
    await screen.findByText('Old terminal conversation');
    fireEvent.click(screen.getByRole('button', {
      name: 'settings.ai.records.deleteNamed Old terminal conversation',
    }));
    expect(mocks.delete).not.toHaveBeenCalled();
    const dialog = screen.getByRole('alertdialog');
    const header = dialog.querySelector('[data-slot="alert-dialog-header"]');
    const description = screen.getByText(
      'settings.ai.records.deleteActiveDescription Old terminal conversation',
    );
    expect(screen.getByRole('heading', { name: 'settings.ai.records.deleteTitle' })).toBeInTheDocument();
    expect(header).not.toHaveTextContent('Old terminal conversation');
    expect(description.closest('[data-slot="scroll-area"]')).toBeInTheDocument();
    expect(dialog.querySelector('.lucide-trash-2')).toBeInTheDocument();
    expect(dialog.querySelector('[data-slot="alert-dialog-media"]')).toHaveClass(
      'bg-destructive/10',
      'text-destructive',
    );
    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }));

    await waitFor(() => expect(mocks.delete).toHaveBeenCalledWith({ sessionId: 'old-terminal' }));
    expect(mocks.cancel).toHaveBeenCalledWith({ sessionId: 'old-terminal' });
    expect(mocks.archive).toHaveBeenCalledWith({ sessionId: 'old-terminal' });
    expect(mocks.cancel.mock.invocationCallOrder[0]).toBeLessThan(mocks.archive.mock.invocationCallOrder[0]);
    expect(mocks.archive.mock.invocationCallOrder[0]).toBeLessThan(mocks.delete.mock.invocationCallOrder[0]);
    expect(onDeleted).toHaveBeenCalledOnce();
    await screen.findByText('settings.ai.records.empty');
    window.removeEventListener('shellspan:ai-session-deleted', onDeleted);
  });

  it('deletes an archived record without cancelling it again', async () => {
    const archived = record('archived', 'terminal-old', 'Archived conversation', 100, {
      archived: true, ended: true,
    });
    mocks.list.mockResolvedValue({ sessions: [archived] });

    render(<AiSessionRecordsDialog onOpenChange={vi.fn()} />);
    await screen.findByText('Archived conversation');
    fireEvent.click(screen.getByRole('button', { name: 'settings.ai.records.deleteNamed Archived conversation' }));
    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }));

    await waitFor(() => expect(mocks.delete).toHaveBeenCalledWith({ sessionId: 'archived' }));
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.archive).not.toHaveBeenCalled();
  });

  it('does not archive or delete history still used by a continuation', async () => {
    const original = record('original', 'terminal-old', 'Original conversation', 100);
    const continuation = record('continued', 'terminal-new', 'Continued conversation', 200);
    mocks.list.mockResolvedValue({ sessions: [original, { ...continuation,
      header: { ...continuation.header, continuedFromSessionId: original.header.sessionId },
    }] });
    render(<AiSessionRecordsDialog onOpenChange={vi.fn()} />);
    await screen.findByText('Original conversation');
    fireEvent.click(screen.getByRole('button', { name: 'settings.ai.records.deleteNamed Original conversation' }));
    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }));
    expect(mocks.toastError).toHaveBeenCalledWith('settings.ai.records.deleteReferenced');
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.archive).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it('classifies remote project sessions under workbench scope and reflects custom project display names', async () => {
    useWorkbenchWorkspaceStore.getState().resetForTests();
    const remoteKey = useWorkbenchWorkspaceStore.getState().addRemoteProject({
      profileId: 'prof-175',
      path: '/srv/api-gateway',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      alias: 'edge-01',
    })!;
    useWorkbenchWorkspaceStore.getState().renameProjectByKey(remoteKey, '网关服务');

    const remoteProjectRecord: AgentSessionListItem = {
      header: {
        sessionId: 'agent-workspace-project-remote-1',
        title: 'Inspect remote nginx',
        goal: 'Inspect remote nginx',
        taskId: 'task-remote-1',
        target: {
          kind: 'remote',
          targetId: 'project-remote-prof-175',
          sessionId: 'direct-prof-175',
          label: 'api-gateway · edge-01',
          profileId: 'prof-175',
          host: '175.178.66.45',
          port: 22,
          username: 'root',
          rootPath: '/srv/api-gateway',
        },
        executionSurface: 'direct',
        createdAtUnixMs: 400,
      },
      status: 'idle',
      ended: false,
      archived: false,
      eventCount: 2,
      pendingTurns: 0,
      pendingStepMessages: 0,
    } as AgentSessionListItem;
    mocks.list.mockResolvedValue({ sessions: [remoteProjectRecord] });

    render(<AiSessionRecordsDialog onOpenChange={vi.fn()} />);

    const title = await screen.findByText('Inspect remote nginx');
    const row = title.closest('[data-slot="session-record-row"]') as HTMLElement;
    expect(row.textContent).toContain('settings.ai.records.filter.workbench');
    expect(row.textContent).toContain('网关服务 · edge-01');

    useWorkbenchWorkspaceStore.getState().resetForTests();
  });
});
