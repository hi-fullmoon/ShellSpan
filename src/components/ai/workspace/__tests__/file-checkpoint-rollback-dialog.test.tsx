import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  invokeListFileCheckpoints,
  invokePreviewFileCheckpoint,
  invokeRestoreFileCheckpoint,
  invokeRestoreFileCheckpointsBatch,
  showSuccess,
  showError,
  useI18nMock,
} = vi.hoisted(() => ({
  invokeListFileCheckpoints: vi.fn(),
  invokePreviewFileCheckpoint: vi.fn(),
  invokeRestoreFileCheckpoint: vi.fn(),
  invokeRestoreFileCheckpointsBatch: vi.fn(),
  showSuccess: vi.fn(),
  showError: vi.fn(),
  useI18nMock: vi.fn(),
}));

const mockT = (key: string, values?: Record<string, string | number>) => (
  values ? `${key}:${JSON.stringify(values)}` : key
);

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => useI18nMock() ?? { t: mockT },
}));

vi.mock('@/hooks/useToast', () => ({
  useToast: () => ({
    success: showSuccess,
    error: showError,
  }),
}));

vi.mock('@/lib/ipc/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ipc/tauri')>();
  return {
    ...actual,
    invokeListFileCheckpoints,
    invokePreviewFileCheckpoint,
    invokeRestoreFileCheckpoint,
    invokeRestoreFileCheckpointsBatch,
  };
});

import { FileCheckpointRollbackDialog } from '../file-checkpoint-rollback-dialog';

describe('FileCheckpointRollbackDialog', () => {
  beforeEach(() => {
    invokeListFileCheckpoints.mockReset();
    invokePreviewFileCheckpoint.mockReset();
    invokeRestoreFileCheckpoint.mockReset();
    invokeRestoreFileCheckpointsBatch.mockReset();
    showSuccess.mockReset();
    showError.mockReset();
  });

  it('renders nothing when the session has no file checkpoints', async () => {
    invokeListFileCheckpoints.mockResolvedValue([]);
    const { container } = render(<FileCheckpointRollbackDialog sessionId="session-empty" />);
    await waitFor(() => expect(invokeListFileCheckpoints).toHaveBeenCalledWith('session-empty'));
    expect(container).toBeEmptyDOMElement();
  });

  it('previews diff and restores a remote file checkpoint after confirmation', async () => {
    const checkpoint = {
      checkpointId: 'checkpoint-1',
      taskId: 'task-1',
      targetId: 'remote-1',
      targetKind: 'remote' as const,
      targetPath: '/etc/nginx/nginx.conf',
      originalSha256: 'abc123',
      originalByteLength: 20,
      createdAtUnixMs: 1_700_000_000_000,
      expiresAtUnixMs: 1_700_604_800_000,
    };
    invokeListFileCheckpoints.mockResolvedValue([checkpoint]);
    invokePreviewFileCheckpoint.mockResolvedValue({
      checkpointId: 'checkpoint-1',
      targetPath: '/etc/nginx/nginx.conf',
      targetKind: 'remote',
      existedBefore: true,
      currentExists: true,
      unchanged: false,
      modifiedAfterAgent: false,
      isBinary: false,
      truncated: false,
      unifiedDiff: '@@ -1 +1 @@\n-worker_processes 4;\n+worker_processes 1;\n',
    });
    invokeRestoreFileCheckpoint.mockResolvedValue({
      checkpoint: { ...checkpoint, restoredAtUnixMs: 1_700_000_100_000 },
      action: 'restored',
    });

    render(<FileCheckpointRollbackDialog sessionId="session-remote" />);
    const trigger = await screen.findByTestId('file-checkpoint-rollback-trigger');
    expect(trigger).toHaveTextContent('1');

    fireEvent.click(trigger);
    await screen.findByText(/worker_processes 1;/);

    const restoreBtn = screen.getByRole('button', { name: 'ai.checkpointRollback.restore' });
    fireEvent.click(restoreBtn);

    const confirmHeading = await screen.findByText('ai.checkpointRollback.confirmTitle');
    expect(confirmHeading).toBeInTheDocument();
    const confirmButtons = screen.getAllByRole('button', { name: 'ai.checkpointRollback.restore' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => {
      expect(invokeRestoreFileCheckpoint).toHaveBeenCalledWith('session-remote', 'checkpoint-1', false);
    });
    expect(showSuccess).toHaveBeenCalledWith(
      'ai.checkpointRollback.restoreSuccess:{"path":"/etc/nginx/nginx.conf"}',
    );
  });

  it('shows manual-edit conflict warning and supports batch rollback with conflict confirmation', async () => {
    const cp1 = {
      checkpointId: 'cp-1',
      taskId: 'task-1',
      targetId: 'remote-1',
      targetKind: 'remote' as const,
      targetPath: '/etc/nginx/nginx.conf',
      originalSha256: 'sha-a',
      postWriteSha256: 'sha-a-after',
      originalByteLength: 20,
      createdAtUnixMs: 1_700_000_000_000,
      expiresAtUnixMs: 1_700_604_800_000,
    };
    const cp2 = {
      checkpointId: 'cp-2',
      taskId: 'task-1',
      targetId: 'remote-1',
      targetKind: 'remote' as const,
      targetPath: '/etc/nginx/upstream.conf',
      originalSha256: 'sha-b',
      postWriteSha256: 'sha-b-after',
      originalByteLength: 20,
      createdAtUnixMs: 1_700_000_001_000,
      expiresAtUnixMs: 1_700_604_800_000,
    };
    invokeListFileCheckpoints.mockResolvedValue([cp1, cp2]);
    invokePreviewFileCheckpoint.mockResolvedValue({
      checkpointId: 'cp-1',
      targetPath: '/etc/nginx/nginx.conf',
      targetKind: 'remote',
      existedBefore: true,
      currentExists: true,
      unchanged: false,
      modifiedAfterAgent: true,
      isBinary: false,
      truncated: false,
      unifiedDiff: '@@ -1 +1 @@\n-manual\n+orig\n',
    });
    invokeRestoreFileCheckpointsBatch
      .mockResolvedValueOnce({
        restored: [{ checkpoint: { ...cp2, restoredAtUnixMs: 1_700_000_200_000 }, action: 'restored' }],
        conflicts: ['cp-1'],
        failed: [],
      })
      .mockResolvedValueOnce({
        restored: [{ checkpoint: { ...cp1, restoredAtUnixMs: 1_700_000_300_000 }, action: 'restored' }],
        conflicts: [],
        failed: [],
      });

    render(<FileCheckpointRollbackDialog sessionId="session-batch" />);
    fireEvent.click(await screen.findByTestId('file-checkpoint-rollback-trigger'));
    const conflictAlert = await screen.findByTestId('file-checkpoint-conflict-alert');
    expect(conflictAlert).toBeInTheDocument();
    expect(conflictAlert).toHaveAttribute('data-variant', 'destructiveSubtle');
    expect(conflictAlert).toHaveClass(
      'rounded-none',
      'border-0',
      'border-b-[0.5px]',
      'border-border/60',
      'bg-card',
      'px-4',
      'py-1.5',
    );
    expect(conflictAlert.parentElement).toContainElement(screen.getByTestId('file-checkpoint-diff-viewer'));

    fireEvent.click(screen.getByRole('button', { name: 'ai.checkpointRollback.selectAll' }));
    fireEvent.click(await screen.findByTestId('file-checkpoint-batch-restore'));
    const firstConfirm = await screen.findAllByRole('button', { name: 'ai.checkpointRollback.restore' });
    fireEvent.click(firstConfirm[firstConfirm.length - 1]);

    await waitFor(() => {
      expect(invokeRestoreFileCheckpointsBatch).toHaveBeenCalledWith('session-batch', ['cp-1', 'cp-2'], false);
    });

    const overwriteBtn = await screen.findByRole('button', { name: 'ai.checkpointRollback.confirmConflictOverwrite' });
    fireEvent.click(overwriteBtn);

    await waitFor(() => {
      expect(invokeRestoreFileCheckpointsBatch).toHaveBeenLastCalledWith('session-batch', ['cp-1'], true);
    });
  });

  it('skips streaming refreshes while refreshEnabled is false and uses created-file conflict copy', async () => {
    const createdLocal = {
      checkpointId: 'cp-new',
      taskId: 'task-1',
      targetId: 'local-1',
      targetKind: 'local' as const,
      targetPath: '/tmp/new-file.conf',
      postWriteSha256: 'sha-after',
      originalByteLength: 0,
      createdAtUnixMs: 1_700_000_000_000,
      expiresAtUnixMs: 1_700_604_800_000,
    };
    invokeListFileCheckpoints.mockResolvedValue([createdLocal]);
    invokePreviewFileCheckpoint.mockResolvedValue({
      checkpointId: 'cp-new',
      targetPath: '/tmp/new-file.conf',
      targetKind: 'local',
      existedBefore: false,
      currentExists: true,
      unchanged: false,
      modifiedAfterAgent: true,
      isBinary: false,
      truncated: false,
      unifiedDiff: '@@ -1 +0,0 @@\n-manual edit\n',
    });

    const { rerender } = render(
      <FileCheckpointRollbackDialog sessionId="session-stream" refreshSignal={1} refreshEnabled={false} />,
    );
    expect(invokeListFileCheckpoints).not.toHaveBeenCalled();

    rerender(
      <FileCheckpointRollbackDialog sessionId="session-stream" refreshSignal={2} refreshEnabled={true} />,
    );
    fireEvent.click(await screen.findByTestId('file-checkpoint-rollback-trigger'));
    const conflictAlert = await screen.findByTestId('file-checkpoint-conflict-alert');
    expect(conflictAlert).toBeInTheDocument();
    expect(conflictAlert).toHaveAttribute('data-variant', 'destructiveSubtle');
    expect(conflictAlert).toHaveClass(
      'rounded-none',
      'border-0',
      'border-b-[0.5px]',
      'border-border/60',
      'bg-card',
      'px-4',
      'py-1.5',
    );
    expect(conflictAlert.parentElement).toContainElement(screen.getByTestId('file-checkpoint-diff-viewer'));

    fireEvent.click(screen.getByRole('button', { name: 'ai.checkpointRollback.restore' }));
    expect(
      await screen.findByText('ai.checkpointRollback.confirmConflictTrashLocal:{"path":"/tmp/new-file.conf"}'),
    ).toBeInTheDocument();
  });

  it('discards stale preview responses when switching between checkpoints rapidly', async () => {
    const cp1 = {
      checkpointId: 'cp-1',
      taskId: 'task-1',
      targetId: 'local-1',
      targetKind: 'local' as const,
      targetPath: '/tmp/first.conf',
      originalSha256: 'sha-1',
      postWriteSha256: 'sha-1b',
      originalByteLength: 10,
      createdAtUnixMs: 1_700_000_000_000,
      expiresAtUnixMs: 1_700_604_800_000,
    };
    const cp2 = {
      ...cp1,
      checkpointId: 'cp-2',
      targetPath: '/tmp/second.conf',
    };
    invokeListFileCheckpoints.mockResolvedValue([cp1, cp2]);

    let resolveFirstPreview!: (value: unknown) => void;
    invokePreviewFileCheckpoint
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirstPreview = resolve; }))
      .mockResolvedValueOnce({
        checkpointId: 'cp-2',
        targetPath: '/tmp/second.conf',
        targetKind: 'local',
        existedBefore: true,
        currentExists: true,
        unchanged: false,
        modifiedAfterAgent: false,
        isBinary: false,
        truncated: false,
        unifiedDiff: '@@ -1 +1 @@\n-second-new\n+second-old\n',
      });

    render(<FileCheckpointRollbackDialog sessionId="session-race" />);
    fireEvent.click(await screen.findByTestId('file-checkpoint-rollback-trigger'));
    await waitFor(() => expect(invokePreviewFileCheckpoint).toHaveBeenCalledWith('session-race', 'cp-1'));

    fireEvent.click(await screen.findByText('second.conf'));
    expect(await screen.findByText('second-new')).toBeInTheDocument();

    resolveFirstPreview({
      checkpointId: 'cp-1',
      targetPath: '/tmp/first.conf',
      targetKind: 'local',
      existedBefore: true,
      currentExists: true,
      unchanged: false,
      modifiedAfterAgent: true,
      isBinary: false,
      truncated: false,
      unifiedDiff: '@@ -1 +1 @@\n-first-new\n+first-old\n',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('file-checkpoint-conflict-alert')).toBeNull();
    expect(screen.getByText('second-new')).toBeInTheDocument();
  });

  it('does not refetch checkpoints when translator or count callback identity changes', async () => {
    invokeListFileCheckpoints.mockResolvedValue([
      {
        checkpointId: 'cp-1',
        taskId: 'task-1',
        targetId: 'local-1',
        targetKind: 'local',
        targetPath: '/tmp/app.conf',
        originalSha256: 'sha-1',
        originalByteLength: 10,
        createdAtUnixMs: 1_700_000_000_000,
        expiresAtUnixMs: 1_700_604_800_000,
      },
    ]);

    useI18nMock.mockReturnValue({ t: (key: string, values?: Record<string, string | number>) => mockT(key, values) });
    const { rerender } = render(
      <FileCheckpointRollbackDialog
        sessionId="session-locale"
        onCheckpointsCountChange={() => {}}
      />,
    );
    await screen.findByTestId('file-checkpoint-rollback-trigger');
    expect(invokeListFileCheckpoints).toHaveBeenCalledTimes(1);

    useI18nMock.mockReturnValue({ t: (key: string, values?: Record<string, string | number>) => `en:${mockT(key, values)}` });
    rerender(
      <FileCheckpointRollbackDialog
        sessionId="session-locale"
        onCheckpointsCountChange={() => {}}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(invokeListFileCheckpoints).toHaveBeenCalledTimes(1);
    useI18nMock.mockReset();
  });

  it('renders text-only action buttons without icons and structured diff stats', async () => {
    const cp = {
      checkpointId: 'cp-ui-1',
      taskId: 'task-1',
      targetId: 'remote-1',
      targetKind: 'remote' as const,
      targetPath: '/root/agent-smoke-test.md',
      originalSha256: 'sha-1',
      originalByteLength: 42,
      createdAtUnixMs: 1_700_000_000_000,
      expiresAtUnixMs: 1_700_604_800_000,
    };
    invokeListFileCheckpoints.mockResolvedValue([cp]);
    invokePreviewFileCheckpoint.mockResolvedValue({
      checkpointId: 'cp-ui-1',
      targetPath: '/root/agent-smoke-test.md',
      targetKind: 'remote',
      existedBefore: true,
      currentExists: true,
      unchanged: false,
      modifiedAfterAgent: false,
      isBinary: false,
      truncated: false,
      unifiedDiff: '@@ -1,2 +1,2 @@\n-old line\n+new line\n context\n',
    });

    render(<FileCheckpointRollbackDialog sessionId="session-ui" />);
    const trigger = await screen.findByTestId('file-checkpoint-rollback-trigger');
    expect(trigger).toHaveClass('size-7', 'relative');
    expect(trigger).toHaveAttribute('aria-label', 'ai.checkpointRollback.buttonWithCount:{"count":1}');
    expect(trigger.querySelector('svg')).not.toBeNull();
    const badge = trigger.querySelector('[data-slot="ai-header-icon-badge"]');
    expect(badge).toHaveTextContent('1');
    expect(badge).toHaveAttribute('data-tone', 'neutral');

    fireEvent.click(trigger);
    const diffViewer = await screen.findByTestId('file-checkpoint-diff-viewer');
    expect(diffViewer.querySelectorAll('[data-diff="removed"]')).toHaveLength(1);
    expect(diffViewer.querySelectorAll('[data-diff="added"]')).toHaveLength(1);
    expect(screen.getByTestId('file-checkpoint-diff-stats')).toHaveTextContent('+1-1');

    const selectAllBtn = screen.getByRole('button', { name: 'ai.checkpointRollback.selectAll' });
    const refreshBtn = screen.getByRole('button', { name: 'ai.checkpointRollback.refresh' });
    const restoreBtn = screen.getByRole('button', { name: 'ai.checkpointRollback.restore' });
    expect(selectAllBtn.querySelector('svg')).toBeNull();
    expect(refreshBtn.querySelector('svg')).toBeNull();
    expect(restoreBtn.querySelector('svg')).toBeNull();
    expect(restoreBtn).toHaveAttribute('data-variant', 'default');

    fireEvent.click(selectAllBtn);
    const batchBtn = await screen.findByTestId('file-checkpoint-batch-restore');
    expect(batchBtn.querySelector('svg')).toBeNull();
    expect(batchBtn).toHaveAttribute('data-variant', 'default');
    expect(restoreBtn).toHaveAttribute('data-variant', 'soft');
  });

  it('disables single restore while switching previews and refreshes diff on refresh click', async () => {
    const cp1 = {
      checkpointId: 'cp-conflict',
      taskId: 'task-1',
      targetId: 'local-1',
      targetKind: 'local' as const,
      targetPath: '/tmp/conflicted.conf',
      originalSha256: 'sha-1',
      originalByteLength: 10,
      createdAtUnixMs: 1_700_000_000_002,
      expiresAtUnixMs: 1_700_604_800_002,
    };
    const cp2 = {
      checkpointId: 'cp-clean',
      taskId: 'task-1',
      targetId: 'local-1',
      targetKind: 'local' as const,
      targetPath: '/tmp/clean.conf',
      originalSha256: 'sha-2',
      originalByteLength: 10,
      createdAtUnixMs: 1_700_000_000_001,
      expiresAtUnixMs: 1_700_604_800_001,
    };
    let resolveSecondPreview!: (value: unknown) => void;
    invokeListFileCheckpoints.mockResolvedValue([cp1, cp2]);
    invokePreviewFileCheckpoint
      .mockResolvedValueOnce({
        checkpointId: 'cp-conflict',
        targetPath: '/tmp/conflicted.conf',
        targetKind: 'local',
        existedBefore: true,
        currentExists: true,
        unchanged: false,
        modifiedAfterAgent: true,
        isBinary: false,
        truncated: false,
        unifiedDiff: '@@ -1 +1 @@\n-manual\n+orig\n',
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveSecondPreview = resolve;
      }))
      .mockResolvedValueOnce({
        checkpointId: 'cp-clean',
        targetPath: '/tmp/clean.conf',
        targetKind: 'local',
        existedBefore: true,
        currentExists: true,
        unchanged: false,
        modifiedAfterAgent: false,
        isBinary: false,
        truncated: false,
        unifiedDiff: '@@ -1 +1 @@\n-refreshed\n+orig\n',
      });

    render(<FileCheckpointRollbackDialog sessionId="session-switch" />);
    fireEvent.click(await screen.findByTestId('file-checkpoint-rollback-trigger'));
    const conflictAlert = await screen.findByTestId('file-checkpoint-conflict-alert');
    expect(conflictAlert).toBeInTheDocument();
    expect(conflictAlert).toHaveAttribute('data-variant', 'destructiveSubtle');
    expect(conflictAlert).toHaveClass(
      'rounded-none',
      'border-0',
      'border-b-[0.5px]',
      'border-border/60',
      'bg-card',
      'px-4',
      'py-1.5',
    );
    expect(conflictAlert.parentElement).toContainElement(screen.getByTestId('file-checkpoint-diff-viewer'));

    fireEvent.click(screen.getByText('clean.conf'));
    const restoreBtn = screen.getByRole('button', { name: 'ai.checkpointRollback.restore' });
    expect(restoreBtn).toBeDisabled();
    expect(screen.queryByTestId('file-checkpoint-conflict-alert')).not.toBeInTheDocument();

    resolveSecondPreview({
      checkpointId: 'cp-clean',
      targetPath: '/tmp/clean.conf',
      targetKind: 'local',
      existedBefore: true,
      currentExists: true,
      unchanged: false,
      modifiedAfterAgent: false,
      isBinary: false,
      truncated: false,
      unifiedDiff: '@@ -1 +1 @@\n-clean-new\n+orig\n',
    });
    expect(await screen.findByText('clean-new')).toBeInTheDocument();
    expect(restoreBtn).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'ai.checkpointRollback.refresh' }));
    expect(await screen.findByText('refreshed')).toBeInTheDocument();
  });

  it('keeps dialog mounted with empty state when snapshots disappear and reports forced batch conflicts', async () => {
    const cp = {
      checkpointId: 'cp-edge-1',
      taskId: 'task-1',
      targetId: 'local-1',
      targetKind: 'local' as const,
      targetPath: '/tmp/edge.conf',
      originalSha256: 'sha-1',
      originalByteLength: 10,
      createdAtUnixMs: 1_700_000_000_000,
      expiresAtUnixMs: 1_700_604_800_000,
    };
    invokeListFileCheckpoints
      .mockResolvedValueOnce([cp])
      .mockResolvedValueOnce([cp])
      .mockResolvedValueOnce([cp])
      .mockResolvedValueOnce([]);
    invokePreviewFileCheckpoint.mockResolvedValue({
      checkpointId: 'cp-edge-1',
      targetPath: '/tmp/edge.conf',
      targetKind: 'local',
      existedBefore: true,
      currentExists: true,
      unchanged: false,
      modifiedAfterAgent: false,
      isBinary: false,
      truncated: false,
      unifiedDiff: '@@ -1 +1 @@\n-new\n+old\n',
    });
    invokeRestoreFileCheckpoint.mockRejectedValueOnce(
      new Error('Error: CHECKPOINT_MANUAL_EDIT_CONFLICT: /tmp/edge.conf changed'),
    );
    invokeRestoreFileCheckpointsBatch
      .mockResolvedValueOnce({ restored: [], conflicts: ['cp-edge-1'], failed: [] })
      .mockResolvedValueOnce({ restored: [], conflicts: ['cp-edge-1'], failed: [] });

    render(<FileCheckpointRollbackDialog sessionId="session-edge" />);
    fireEvent.click(await screen.findByTestId('file-checkpoint-rollback-trigger'));
    await screen.findByTestId('file-checkpoint-diff-viewer');

    // Single restore handles "Error: CHECKPOINT_MANUAL_EDIT_CONFLICT" prefix.
    fireEvent.click(screen.getByRole('button', { name: 'ai.checkpointRollback.restore' }));
    const confirmButtons = await screen.findAllByRole('button', { name: 'ai.checkpointRollback.restore' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    expect(
      await screen.findByText('ai.checkpointRollback.confirmConflictRestore:{"path":"/tmp/edge.conf"}'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));

    // Forced batch restore reporting a mid-flight conflict shows an error toast instead of silence.
    fireEvent.click(screen.getByRole('button', { name: 'ai.checkpointRollback.selectAll' }));
    fireEvent.click(await screen.findByTestId('file-checkpoint-batch-restore'));
    const batchConfirmButtons = await screen.findAllByRole('button', { name: 'ai.checkpointRollback.restore' });
    fireEvent.click(batchConfirmButtons[batchConfirmButtons.length - 1]);
    fireEvent.click(await screen.findByRole('button', { name: 'ai.checkpointRollback.confirmConflictOverwrite' }));
    await waitFor(() => expect(showError).toHaveBeenCalledWith('ai.error.checkpointManualEditConflict'));

    // Refreshing into an empty list keeps the dialog open and shows centered empty states in both panes.
    fireEvent.click(screen.getByRole('button', { name: 'ai.checkpointRollback.refresh' }));
    await waitFor(() => expect(screen.getAllByText('ai.checkpointRollback.empty')).toHaveLength(2));
    const emptyStates = screen.getAllByText('ai.checkpointRollback.empty');
    const leftEmptyState = emptyStates[0].closest('[data-slot="panel-empty-state"]');
    expect(leftEmptyState).toHaveClass('min-h-0', 'flex-1', 'items-center', 'justify-center');
    expect(leftEmptyState?.parentElement).toHaveClass('flex', 'min-h-full', 'flex-col');
  });

  it('renders clean syntax-highlighted diff without unified headers, with hunk gaps and spacious dialog frame', async () => {
    const cp = {
      checkpointId: 'cp-ts-1',
      taskId: 'task-1',
      targetId: 'remote-1',
      targetKind: 'remote' as const,
      targetPath: '/srv/shellspan-workspaces/default/app.ts',
      originalSha256: 'sha-ts',
      originalByteLength: 120,
      createdAtUnixMs: 1_700_000_000_000,
      expiresAtUnixMs: 1_700_604_800_000,
    };
    invokeListFileCheckpoints.mockResolvedValue([cp]);
    invokePreviewFileCheckpoint.mockResolvedValue({
      checkpointId: 'cp-ts-1',
      targetPath: '/srv/shellspan-workspaces/default/app.ts',
      targetKind: 'remote',
      existedBefore: true,
      currentExists: true,
      unchanged: false,
      modifiedAfterAgent: false,
      isBinary: false,
      truncated: false,
      unifiedDiff: [
        '--- original',
        '+++ modified',
        '@@ -1,3 +1,3 @@',
        '--- sql style comment',
        '-const value = 42;',
        '+const value = 7;',
        ' export default value;',
        '@@ -12,2 +12,2 @@',
        ' // tail',
        '-export const enabled = false;',
        '+export const enabled = true;',
        '',
      ].join('\n'),
    });

    render(<FileCheckpointRollbackDialog sessionId="session-styled-diff" />);
    fireEvent.click(await screen.findByTestId('file-checkpoint-rollback-trigger'));

    const diffViewer = await screen.findByTestId('file-checkpoint-diff-viewer');
    const dialog = document.querySelector('[data-slot="file-checkpoint-rollback-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog).toHaveClass('ai-checkpoint-rollback-dialog', '@container');
    expect(dialog?.querySelector('[title]')).toBeNull();

    const footer = dialog?.querySelector('[data-slot="dialog-footer"]');
    expect(footer).not.toBeNull();
    expect(footer?.className).not.toContain('border-t');

    // Unified metadata headers are stripped while in-hunk lines starting with "-- " are preserved.
    expect(diffViewer.textContent).not.toContain('--- original');
    expect(diffViewer.textContent).not.toContain('+++ modified');
    expect(diffViewer.textContent).not.toContain('@@ -1,3');
    expect(diffViewer.querySelectorAll('[data-diff="removed"]')).toHaveLength(3);
    expect(diffViewer.querySelectorAll('[data-diff="added"]')).toHaveLength(2);
    expect(diffViewer.querySelectorAll('[data-diff="gap"]')).toHaveLength(1);
    expect(diffViewer.querySelector('.ai-diff-code .hljs-keyword')).not.toBeNull();

    // Code cells strip leading +/- diff sigils while line numbers stay in their gutter.
    const removedCodes = [...diffViewer.querySelectorAll('[data-diff="removed"] .ai-diff-code')].map(
      (node) => node.textContent,
    );
    expect(removedCodes).toEqual(['-- sql style comment', 'const value = 42;', 'export const enabled = false;']);
    const firstRemovedLineNum = diffViewer.querySelector('[data-diff="removed"] .ai-diff-line-number');
    expect(firstRemovedLineNum?.textContent).toBe('1');
    expect(screen.getByTestId('file-checkpoint-diff-stats')).toHaveTextContent('+2-3');
  });

  it('caches viewed previews for instant switching and shows a floating loading overlay over stale diff', async () => {
    const cp1 = {
      checkpointId: 'cp-cache-1',
      taskId: 'task-1',
      targetId: 'remote-1',
      targetKind: 'remote' as const,
      targetPath: '/srv/app/first.conf',
      originalSha256: 'sha-1',
      originalByteLength: 20,
      createdAtUnixMs: 1_700_000_000_000,
      expiresAtUnixMs: 1_700_604_800_000,
    };
    const cp2 = {
      ...cp1,
      checkpointId: 'cp-cache-2',
      targetPath: '/srv/app/second.conf',
    };
    invokeListFileCheckpoints.mockResolvedValue([cp1, cp2]);

    let resolveSecond!: (value: unknown) => void;
    invokePreviewFileCheckpoint
      .mockResolvedValueOnce({
        checkpointId: 'cp-cache-1',
        targetPath: '/srv/app/first.conf',
        targetKind: 'remote',
        existedBefore: true,
        currentExists: true,
        unchanged: false,
        modifiedAfterAgent: false,
        isBinary: false,
        truncated: false,
        unifiedDiff: '@@ -1 +1 @@\n-first-curr\n+first-orig\n',
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveSecond = resolve;
      }))
      .mockResolvedValueOnce({
        checkpointId: 'cp-cache-1',
        targetPath: '/srv/app/first.conf',
        targetKind: 'remote',
        existedBefore: true,
        currentExists: true,
        unchanged: false,
        modifiedAfterAgent: false,
        isBinary: false,
        truncated: false,
        unifiedDiff: '@@ -1 +1 @@\n-first-refreshed\n+first-orig\n',
      });

    render(<FileCheckpointRollbackDialog sessionId="session-cache" />);
    fireEvent.click(await screen.findByTestId('file-checkpoint-rollback-trigger'));
    expect(await screen.findByText('first-curr')).toBeInTheDocument();

    // Switching to an uncached item keeps the stale diff underneath with a floating loading overlay on top.
    fireEvent.click(screen.getByText('second.conf'));
    const loadingOverlay = screen.getByTestId('file-checkpoint-preview-loading-overlay');
    expect(loadingOverlay).toBeInTheDocument();
    expect(loadingOverlay).toHaveAttribute('role', 'status');
    expect(loadingOverlay).toHaveTextContent('ai.checkpointRollback.previewLoading');
    expect(loadingOverlay.parentElement).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('first-curr')).toBeInTheDocument();

    resolveSecond({
      checkpointId: 'cp-cache-2',
      targetPath: '/srv/app/second.conf',
      targetKind: 'remote',
      existedBefore: true,
      currentExists: true,
      unchanged: false,
      modifiedAfterAgent: false,
      isBinary: false,
      truncated: false,
      unifiedDiff: '@@ -1 +1 @@\n-second-curr\n+second-orig\n',
    });
    expect(await screen.findByText('second-curr')).toBeInTheDocument();
    expect(screen.queryByTestId('file-checkpoint-preview-loading-overlay')).toBeNull();
    expect(invokePreviewFileCheckpoint).toHaveBeenCalledTimes(2);

    // Switching back to cp1 uses the in-session cache with zero extra RPC calls or loading overlay.
    fireEvent.click(screen.getByText('first.conf'));
    expect(screen.getByText('first-curr')).toBeInTheDocument();
    expect(screen.queryByTestId('file-checkpoint-preview-loading-overlay')).toBeNull();
    expect(invokePreviewFileCheckpoint).toHaveBeenCalledTimes(2);

    // Explicit refresh invalidates cache and reloads cp1.
    fireEvent.click(screen.getByRole('button', { name: 'ai.checkpointRollback.refresh' }));
    expect(await screen.findByText('first-refreshed')).toBeInTheDocument();
    expect(invokePreviewFileCheckpoint).toHaveBeenCalledTimes(3);
  });

  it('ignores backdrop clicks while reviewing checkpoints and still allows Escape to close', async () => {
    const cp = {
      checkpointId: 'cp-backdrop',
      taskId: 'task-1',
      targetId: 'remote-1',
      targetKind: 'remote' as const,
      targetPath: '/srv/app/config.yaml',
      originalSha256: 'sha-1',
      originalByteLength: 10,
      createdAtUnixMs: 1_700_000_000_001,
      expiresAtUnixMs: 1_700_604_800_001,
    };
    invokeListFileCheckpoints.mockResolvedValue([cp]);
    invokePreviewFileCheckpoint.mockResolvedValue({
      checkpointId: 'cp-backdrop',
      targetPath: '/srv/app/config.yaml',
      targetKind: 'remote',
      existedBefore: true,
      currentExists: true,
      unchanged: false,
      modifiedAfterAgent: false,
      isBinary: false,
      truncated: false,
      unifiedDiff: '@@ -1 +1 @@\n-curr\n+orig\n',
    });

    render(<FileCheckpointRollbackDialog sessionId="session-backdrop" />);
    fireEvent.click(await screen.findByTestId('file-checkpoint-rollback-trigger'));
    await screen.findByRole('dialog');

    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('strips Windows verbatim path prefixes in list, diff header, focus match, confirmation, and toast', async () => {
    const winIndexCp = {
      checkpointId: 'cp-win-1',
      taskId: 'task-win',
      targetId: 'local-1',
      targetKind: 'local' as const,
      targetPath: '\\\\?\\C:\\Users\\zhengbiwen\\cool-page\\index.html',
      originalSha256: 'sha-win-1',
      originalByteLength: 42,
      createdAtUnixMs: 1_700_000_000_002,
      expiresAtUnixMs: 1_700_604_800_002,
    };
    const winUncCp = {
      checkpointId: 'cp-win-2',
      taskId: 'task-win',
      targetId: 'local-1',
      targetKind: 'local' as const,
      targetPath: '\\\\?\\UNC\\fileserver\\share\\cool-page\\server.js',
      originalByteLength: 0,
      createdAtUnixMs: 1_700_000_000_001,
      expiresAtUnixMs: 1_700_604_800_001,
    };
    invokeListFileCheckpoints.mockResolvedValue([winUncCp, winIndexCp]);
    invokePreviewFileCheckpoint.mockImplementation(async (_sessionId, checkpointId) => ({
      checkpointId,
      targetPath: checkpointId === 'cp-win-1' ? winIndexCp.targetPath : winUncCp.targetPath,
      targetKind: 'local',
      existedBefore: checkpointId === 'cp-win-1',
      currentExists: true,
      unchanged: false,
      modifiedAfterAgent: false,
      isBinary: false,
      truncated: false,
      unifiedDiff: '@@ -1 +1 @@\n-after\n+before\n',
    }));
    invokeRestoreFileCheckpoint.mockResolvedValue({
      checkpoint: { ...winIndexCp, restoredAtUnixMs: 1_700_000_100_000 },
      action: 'restored',
    });

    render(
      <FileCheckpointRollbackDialog
        sessionId="session-win"
        openRequest={{ nonce: 1, focusPaths: ['C:/Users/zhengbiwen/cool-page/index.html'] }}
      />,
    );

    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(invokePreviewFileCheckpoint).toHaveBeenCalledWith('session-win', 'cp-win-1'));
    expect(dialog.textContent).not.toContain('\\\\?\\');
    expect(dialog.textContent).toContain('C:/Users/zhengbiwen/cool-page');
    expect(dialog.textContent).toContain('//fileserver/share/cool-page');
    expect(screen.getByRole('checkbox', { name: 'C:/Users/zhengbiwen/cool-page/index.html' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'ai.checkpointRollback.restore' }));
    expect(
      await screen.findByText('ai.checkpointRollback.confirmRestore:{"path":"C:/Users/zhengbiwen/cool-page/index.html"}'),
    ).toBeInTheDocument();

    const confirmButtons = await screen.findAllByRole('button', { name: 'ai.checkpointRollback.restore' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    await waitFor(() => {
      expect(showSuccess).toHaveBeenCalledWith(
        'ai.checkpointRollback.restoreSuccess:{"path":"C:/Users/zhengbiwen/cool-page/index.html"}',
      );
    });
  });
});
