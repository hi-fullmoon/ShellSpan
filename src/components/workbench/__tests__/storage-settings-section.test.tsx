import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { StorageSettingsSection } from '../storage-settings-section';
import { useAppStore } from '@/stores/appStore';
import type { StorageCleanupReport, StorageOverview } from '@/lib/ipc/tauri';

const mocks = vi.hoisted(() => ({
  isTauriRuntime: vi.fn(() => true),
  invokeGetStorageOverview: vi.fn(),
  invokeCleanupStorage: vi.fn(),
  invokeOpenStorageDataDir: vi.fn(),
  clearTerminalWorkspace: vi.fn(),
  clearSftpWorkspace: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  confirmDialogSnapshots: [] as Array<{
    open: boolean;
    title: unknown;
    description: unknown;
    confirmLabel: unknown;
  }>,
}));

vi.mock('@/components/ui/confirmation-dialog', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/components/ui/confirmation-dialog')>();
  return {
    ...original,
    ConfirmationDialog: (props: Parameters<typeof original.ConfirmationDialog>[0]) => {
      mocks.confirmDialogSnapshots.push({
        open: props.open,
        title: props.title,
        description: props.description,
        confirmLabel: props.confirmLabel,
      });
      return original.ConfirmationDialog(props);
    },
  };
});

vi.mock('@/lib/ipc/tauri', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/ipc/tauri')>(),
  isTauriRuntime: mocks.isTauriRuntime,
  invokeGetStorageOverview: mocks.invokeGetStorageOverview,
  invokeCleanupStorage: mocks.invokeCleanupStorage,
  invokeOpenStorageDataDir: mocks.invokeOpenStorageDataDir,
}));

vi.mock('@/lib/terminal/terminal-workspace-persistence', () => ({
  clearTerminalWorkspace: mocks.clearTerminalWorkspace,
}));

vi.mock('@/lib/sftp/sftp-workspace-persistence', () => ({
  clearSftpWorkspace: mocks.clearSftpWorkspace,
}));

vi.mock('sonner', () => ({
  toast: {
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
    error: mocks.toastError,
    info: mocks.toastInfo,
  },
}));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => (
      params ? `${key}:${JSON.stringify(params)}` : key
    ),
    locale: 'zh-CN',
    setLocale: vi.fn(),
  }),
}));

vi.mock('@/components/ai/ai-session-records-dialog', () => ({
  AiSessionRecordsDialog: ({ onOpenChange }: { onOpenChange: (open: boolean) => void }) => (
    <div role="dialog" aria-label="mock-ai-records-dialog">
      <button type="button" onClick={() => onOpenChange(false)}>
        close-records
      </button>
    </div>
  ),
}));

const sampleOverview: StorageOverview = {
  dataDir: '/Users/tester/.shellspan',
  totalBytes: 120 * 1024 * 1024,
  reclaimableBytes: 35 * 1024 * 1024,
  categories: [
    {
      id: 'remoteOpenCache',
      totalBytes: 10 * 1024 * 1024,
      reclaimableBytes: 10 * 1024 * 1024,
      itemCount: 3,
      reclaimableCount: 3,
      supported: true,
    },
    {
      id: 'tempFiles',
      totalBytes: 5 * 1024 * 1024,
      reclaimableBytes: 0,
      itemCount: 1,
      reclaimableCount: 0,
      supported: true,
    },
    {
      id: 'logs',
      totalBytes: 4 * 1024 * 1024,
      reclaimableBytes: 4 * 1024 * 1024,
      itemCount: 2,
      reclaimableCount: 2,
      supported: true,
    },
    {
      id: 'agentRuntimeCache',
      totalBytes: 21 * 1024 * 1024,
      reclaimableBytes: 21 * 1024 * 1024,
      itemCount: 6,
      reclaimableCount: 6,
      supported: true,
    },
    {
      id: 'sandboxWorkspaces',
      totalBytes: 0,
      reclaimableBytes: 0,
      itemCount: 0,
      reclaimableCount: 0,
      supported: false,
    },
    {
      id: 'databaseMaintenance',
      totalBytes: 8 * 1024 * 1024,
      reclaimableBytes: 1024 * 1024,
      itemCount: 42,
      reclaimableCount: 42,
      supported: true,
    },
  ],
  aiSessionsBytes: 30 * 1024 * 1024,
  aiSessionsCount: 12,
  aiArchivedSessionsCount: 4,
  coreDataBytes: 2 * 1024 * 1024,
};

function renderSection(active = true) {
  return render(
    <TooltipProvider>
      <StorageSettingsSection active={active} />
    </TooltipProvider>,
  );
}

describe('StorageSettingsSection', () => {
  beforeEach(() => {
    mocks.isTauriRuntime.mockReset().mockReturnValue(true);
    mocks.invokeGetStorageOverview.mockReset().mockResolvedValue(sampleOverview);
    mocks.invokeCleanupStorage.mockReset().mockResolvedValue({
      freedBytes: 4 * 1024 * 1024,
      removedCount: 2,
      skippedCount: 0,
      failedCount: 0,
      results: [],
    } satisfies StorageCleanupReport);
    mocks.invokeOpenStorageDataDir.mockReset().mockResolvedValue(undefined);
    mocks.clearTerminalWorkspace.mockReset().mockResolvedValue(undefined);
    mocks.clearSftpWorkspace.mockReset().mockResolvedValue(undefined);
    mocks.toastSuccess.mockReset();
    mocks.toastWarning.mockReset();
    mocks.toastError.mockReset();
    mocks.toastInfo.mockReset();
    mocks.confirmDialogSnapshots.length = 0;
    useAppStore.setState({ restoreWorkspace: true });
  });

  afterEach(() => {
    cleanup();
  });

  it('does not scan disk while inactive and loads overview once activated', async () => {
    const { rerender } = renderSection(false);
    expect(mocks.invokeGetStorageOverview).not.toHaveBeenCalled();

    rerender(
      <TooltipProvider>
        <StorageSettingsSection active />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(mocks.invokeGetStorageOverview).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText('/Users/tester/.shellspan')).toBeInTheDocument();
    // Unsupported sandbox workspaces row is hidden on unsupported platforms.
    expect(screen.queryByText('settings.storage.category.sandboxWorkspaces.title')).not.toBeInTheDocument();
    // Refresh icon button has an accessible label and no native title attributes exist.
    expect(screen.getByRole('button', { name: 'settings.storage.refresh' })).toBeInTheDocument();
    expect(document.querySelector('[title]')).toBeNull();
  });

  it('cleans all reclaimable cache categories after confirmation', async () => {
    renderSection(true);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'settings.storage.cleanAllCache' })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole('button', { name: 'settings.storage.cleanAllCache' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.storage.confirm.cleanAllAction' }));

    await waitFor(() => {
      expect(mocks.invokeCleanupStorage).toHaveBeenCalledWith([
        'remoteOpenCache',
        'logs',
        'agentRuntimeCache',
      ]);
    });
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
    expect(mocks.invokeGetStorageOverview).toHaveBeenCalledTimes(2);
  });

  it('cleans a single category and shows warning toast when locked entries are skipped', async () => {
    mocks.invokeCleanupStorage.mockResolvedValueOnce({
      freedBytes: 2 * 1024 * 1024,
      removedCount: 1,
      skippedCount: 1,
      failedCount: 0,
      results: [],
    });

    renderSection(true);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'settings.storage.action.clearLogs' })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole('button', { name: 'settings.storage.action.clearLogs' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.storage.action.clearLogs' }));

    await waitFor(() => {
      expect(mocks.invokeCleanupStorage).toHaveBeenCalledWith(['logs']);
    });
    expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
  });

  it('opens AI session records dialog and refreshes storage stats when closed', async () => {
    renderSection(true);
    await waitFor(() => {
      expect(mocks.invokeGetStorageOverview).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole('button', { name: 'settings.storage.action.manageRecords' }));
    expect(await screen.findByRole('dialog', { name: 'mock-ai-records-dialog' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'close-records' }));
    await waitFor(() => {
      expect(mocks.invokeGetStorageOverview).toHaveBeenCalledTimes(2);
    });
  });

  it('clears saved workspace state and compacts databases after confirmation', async () => {
    renderSection(true);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'settings.storage.action.clearWorkspace' })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole('button', { name: 'settings.storage.action.clearWorkspace' }));
    let dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.storage.action.clearWorkspace' }));

    await waitFor(() => {
      expect(mocks.clearTerminalWorkspace).toHaveBeenCalledTimes(1);
      expect(mocks.clearSftpWorkspace).toHaveBeenCalledTimes(1);
    });
    expect(useAppStore.getState().restoreWorkspace).toBe(false);
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      'settings.storage.toast.workspaceCleared',
      { id: 'storage-workspace-cleared' },
    );

    fireEvent.click(screen.getByRole('button', { name: 'settings.storage.action.compactDb' }));
    dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.storage.action.compactDb' }));

    await waitFor(() => {
      expect(mocks.invokeCleanupStorage).toHaveBeenCalledWith(['databaseMaintenance']);
    });
  });

  it('opens data folder and reports errors with deduplicated toast', async () => {
    mocks.invokeOpenStorageDataDir.mockRejectedValueOnce(new Error('open failed'));
    renderSection(true);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'settings.storage.openDataDir' })).toBeEnabled();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.storage.openDataDir' }));
    });
    await waitFor(() => {
      expect(mocks.invokeOpenStorageDataDir).toHaveBeenCalledTimes(1);
      expect(mocks.toastError).toHaveBeenCalledWith(
        'settings.storage.openDataDirFailed',
        { id: 'storage-open-dir-failed' },
      );
    });
  });

  it('preserves snapshotted dialog title, description, and confirm label while closing after confirm', async () => {
    const emptyLogsOverview: StorageOverview = {
      ...sampleOverview,
      reclaimableBytes: 31 * 1024 * 1024,
      categories: sampleOverview.categories.map((item) => (
        item.id === 'logs'
          ? { ...item, totalBytes: 0, reclaimableBytes: 0, itemCount: 0, reclaimableCount: 0 }
          : item
      )),
    };
    mocks.invokeGetStorageOverview
      .mockResolvedValueOnce(sampleOverview)
      .mockResolvedValueOnce(emptyLogsOverview);

    renderSection(true);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'settings.storage.action.clearLogs' })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole('button', { name: 'settings.storage.action.clearLogs' }));
    const dialog = await screen.findByRole('alertdialog');
    const openSnapshot = [...mocks.confirmDialogSnapshots].reverse().find((item) => item.open);
    expect(openSnapshot).toBeDefined();
    expect(openSnapshot?.title).toBeTruthy();
    expect(openSnapshot?.description).toBeTruthy();
    expect(openSnapshot?.confirmLabel).toBe('settings.storage.action.clearLogs');

    const beforeCloseIndex = mocks.confirmDialogSnapshots.length;
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.storage.action.clearLogs' }));

    await waitFor(() => {
      expect(mocks.invokeCleanupStorage).toHaveBeenCalledWith(['logs']);
      expect(mocks.invokeGetStorageOverview).toHaveBeenCalledTimes(2);
    });

    const closingSnapshots = mocks.confirmDialogSnapshots.slice(beforeCloseIndex);
    expect(closingSnapshots.length).toBeGreaterThan(0);
    for (const snapshot of closingSnapshots) {
      expect(snapshot.open).toBe(false);
      expect(snapshot.title).toBe(openSnapshot?.title);
      expect(snapshot.description).toBe(openSnapshot?.description);
      expect(snapshot.confirmLabel).toBe(openSnapshot?.confirmLabel);
    }
  });
});
