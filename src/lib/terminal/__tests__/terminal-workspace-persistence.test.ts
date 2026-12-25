import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearTerminalWorkspace,
  flushTerminalWorkspace,
  stageTerminalWorkspace,
} from '@/lib/terminal/terminal-workspace-persistence';
import {
  invokeClearTerminalWorkspace,
  invokeSaveTerminalWorkspace,
} from '@/lib/ipc/tauri';

vi.mock('@/lib/ipc/tauri', () => ({
  invokeClearTerminalWorkspace: vi.fn().mockResolvedValue(undefined),
  invokeSaveTerminalWorkspace: vi.fn().mockResolvedValue(undefined),
}));

describe('terminal workspace persistence', () => {
  beforeEach(async () => {
    await clearTerminalWorkspace();
    vi.clearAllMocks();
  });

  it('flushes only the latest staged snapshot', async () => {
    stageTerminalWorkspace('first');
    stageTerminalWorkspace('latest');

    await flushTerminalWorkspace();

    expect(invokeSaveTerminalWorkspace).toHaveBeenCalledTimes(1);
    expect(invokeSaveTerminalWorkspace).toHaveBeenCalledWith('latest');
  });

  it('serializes a final snapshot behind a save already in flight', async () => {
    let resolveFirstSave!: () => void;
    vi.mocked(invokeSaveTerminalWorkspace)
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        resolveFirstSave = resolve;
      }))
      .mockResolvedValue(undefined);
    stageTerminalWorkspace('first');
    const firstFlush = flushTerminalWorkspace();
    await vi.waitFor(() => expect(invokeSaveTerminalWorkspace).toHaveBeenCalledTimes(1));

    stageTerminalWorkspace('final');
    const finalFlush = flushTerminalWorkspace();
    expect(invokeSaveTerminalWorkspace).toHaveBeenCalledTimes(1);
    resolveFirstSave();
    await Promise.all([firstFlush, finalFlush]);

    expect(vi.mocked(invokeSaveTerminalWorkspace).mock.calls).toEqual([
      ['first'],
      ['final'],
    ]);
  });

  it('discards a pending snapshot when persistence is cleared', async () => {
    stageTerminalWorkspace('stale');
    await clearTerminalWorkspace();
    await flushTerminalWorkspace();

    expect(invokeClearTerminalWorkspace).toHaveBeenCalledTimes(1);
    expect(invokeSaveTerminalWorkspace).not.toHaveBeenCalled();
  });

  it('skips redundant IPC saves when staged snapshot matches last persisted snapshot', async () => {
    stageTerminalWorkspace('same-snapshot');
    await flushTerminalWorkspace();
    expect(invokeSaveTerminalWorkspace).toHaveBeenCalledTimes(1);

    stageTerminalWorkspace('same-snapshot');
    await flushTerminalWorkspace();
    expect(invokeSaveTerminalWorkspace).toHaveBeenCalledTimes(1);
  });

  it('restores pending snapshot for retry when save fails', async () => {
    vi.mocked(invokeSaveTerminalWorkspace)
      .mockRejectedValueOnce(new Error('sqlite busy'))
      .mockResolvedValueOnce(undefined);

    stageTerminalWorkspace('retry-me');
    await expect(flushTerminalWorkspace()).rejects.toThrow('sqlite busy');

    await flushTerminalWorkspace();
    expect(invokeSaveTerminalWorkspace).toHaveBeenCalledTimes(2);
    expect(invokeSaveTerminalWorkspace).toHaveBeenLastCalledWith('retry-me');
  });

  it('does not poison lastSavedSnapshot when clear races with an in-flight save', async () => {
    let resolveSave!: () => void;
    vi.mocked(invokeSaveTerminalWorkspace)
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        resolveSave = resolve;
      }))
      .mockResolvedValue(undefined);

    stageTerminalWorkspace('snap-1');
    const firstFlush = flushTerminalWorkspace();
    await vi.waitFor(() => expect(invokeSaveTerminalWorkspace).toHaveBeenCalledTimes(1));

    const clearPromise = clearTerminalWorkspace();
    resolveSave();
    await Promise.all([firstFlush, clearPromise]);

    // Re-staging the identical snapshot after clear must still persist it.
    stageTerminalWorkspace('snap-1');
    await flushTerminalWorkspace();
    expect(invokeSaveTerminalWorkspace).toHaveBeenCalledTimes(2);
    expect(invokeSaveTerminalWorkspace).toHaveBeenLastCalledWith('snap-1');
  });

  it('does not re-reject a no-op flush after an earlier save failure when cleared', async () => {
    vi.mocked(invokeSaveTerminalWorkspace).mockRejectedValueOnce(new Error('disk full'));
    stageTerminalWorkspace('failing');
    await expect(flushTerminalWorkspace()).rejects.toThrow('disk full');

    await clearTerminalWorkspace();
    await expect(flushTerminalWorkspace()).resolves.toBeUndefined();
  });
});
