import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  holdDetachedImageDraft,
  migrateImageDraft,
  type ImageDraft,
} from '@/lib/ai/image-drafts';

const tauriMock = vi.hoisted(() => ({
  read: vi.fn(),
  commit: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', () => ({
  invokeReadImageDrafts: tauriMock.read,
  invokeCommitImageDrafts: tauriMock.commit,
}));

const image = { name: 'screenshot.png', mediaType: 'image/png', data: 'aGVsbG8=' };

function createMemoryStore(initial: readonly ImageDraft[] = []) {
  const rows = new Map<string, ImageDraft>(initial.map((item) => [item.owner, item]));
  tauriMock.read.mockImplementation(async (input: { keys: readonly string[] }) => {
    expect(input.keys.length).toBeLessThanOrEqual(8);
    return input.keys
      .map((key) => rows.get(key))
      .filter((item): item is ImageDraft => item !== undefined);
  });
  tauriMock.commit.mockImplementation(async (input: {
    checks: readonly { owner: string; revision: number }[];
    writes: readonly ImageDraft[];
    deletes: readonly string[];
  }) => {
    for (const check of input.checks) {
      const current = rows.get(check.owner)?.revision ?? 0;
      if (current !== check.revision) {
        throw new Error('IMAGE_DRAFT_CONFLICT: reopen this conversation');
      }
    }
    for (const draft of input.writes) {
      rows.set(draft.owner, draft);
    }
    for (const key of input.deletes) {
      rows.delete(key);
    }
  });
  return rows;
}

describe('migrateImageDraft', () => {
  beforeEach(() => {
    tauriMock.read.mockReset();
    tauriMock.commit.mockReset();
  });

  it('atomically moves the newest non-empty predecessor draft to the target owner', async () => {
    const rows = createMemoryStore([
      { owner: 'new:agent:terminal:t0', revision: 1, text: 'older', images: [image] },
      { owner: 'new:agent:terminal:t1', originOwner: 'new:agent:terminal:t1', revision: 2, text: 'latest', images: [image] },
    ]);

    const migrated = await migrateImageDraft('new:agent:terminal:t2', [
      'new:agent:terminal:t1',
      'new:agent:terminal:t0',
    ]);

    expect(migrated).toEqual({
      owner: 'new:agent:terminal:t2',
      originOwner: 'new:agent:terminal:t2',
      revision: 1,
      text: 'latest',
      images: [image],
    });
    expect(rows.has('new:agent:terminal:t1')).toBe(false);
    expect(rows.get('new:agent:terminal:t2')).toEqual(migrated);
  });

  it('does not overwrite an existing non-empty target draft', async () => {
    const target: ImageDraft = { owner: 'new:agent:terminal:t2', revision: 1, text: 'keep me', images: [image] };
    const source: ImageDraft = { owner: 'new:agent:terminal:t1', revision: 1, text: 'old', images: [image] };
    const rows = createMemoryStore([target, source]);

    const result = await migrateImageDraft('new:agent:terminal:t2', ['new:agent:terminal:t1']);

    expect(result).toEqual(target);
    expect(tauriMock.commit).not.toHaveBeenCalled();
    expect(rows.get('new:agent:terminal:t1')).toEqual(source);
  });

  it('skips cleared predecessor records and active detached operations, and chunks more than 7 predecessors', async () => {
    const release = holdDetachedImageDraft('active-op');
    try {
      const predecessors = Array.from({ length: 9 }, (_, i) => `new:agent:terminal:t${9 - i}`);
      const rows = createMemoryStore([
        { owner: 'new:agent:terminal:t9', revision: 2, text: '', images: [] },
        {
          owner: 'new:agent:terminal:t8',
          revision: 1,
          text: 'in flight',
          images: [image],
          operation: { id: 'active-op', sessionId: 's1', mode: 'start' },
        },
        { owner: 'new:agent:terminal:t1', revision: 3, text: 'from earlier tab', images: [image] },
      ]);

      const migrated = await migrateImageDraft('new:agent:terminal:t10', predecessors);

      expect(migrated).toEqual({
        owner: 'new:agent:terminal:t10',
        revision: 1,
        text: 'from earlier tab',
        images: [image],
      });
      expect(rows.has('new:agent:terminal:t1')).toBe(false);
      expect(tauriMock.read).toHaveBeenCalledTimes(2);
    } finally {
      release();
    }
  });

  it('retries once when a concurrent flush bumps the predecessor revision', async () => {
    const rows = createMemoryStore([
      { owner: 'new:agent:terminal:t1', revision: 1, text: 'before flush', images: [image] },
    ]);
    const originalCommit = tauriMock.commit.getMockImplementation()!;
    let conflicted = false;
    tauriMock.commit.mockImplementation(async (input) => {
      if (!conflicted) {
        conflicted = true;
        rows.set('new:agent:terminal:t1', {
          owner: 'new:agent:terminal:t1',
          revision: 2,
          text: 'after flush',
          images: [image],
        });
        throw new Error('IMAGE_DRAFT_CONFLICT: reopen this conversation');
      }
      return originalCommit(input);
    });

    const migrated = await migrateImageDraft('new:agent:terminal:t2', ['new:agent:terminal:t1']);

    expect(migrated).toEqual({
      owner: 'new:agent:terminal:t2',
      revision: 1,
      text: 'after flush',
      images: [image],
    });
    expect(rows.has('new:agent:terminal:t1')).toBe(false);
  });
});
