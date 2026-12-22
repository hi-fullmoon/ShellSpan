import { afterEach, describe, expect, it } from 'vitest';
import {
  buildLocalDocumentKey,
  getCachedEditorState,
  useCodeEditorDocumentStore,
} from '../codeEditorDocumentStore';
import type { ReadEditableFileResponse } from '@/types';

const makeLoaded = (
  overrides: Partial<ReadEditableFileResponse> = {},
): ReadEditableFileResponse => ({
  path: '/repo/app.ts',
  name: 'app.ts',
  content: 'const a = 1;\n',
  size: 13,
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
  ...overrides,
});

afterEach(() => {
  useCodeEditorDocumentStore.getState().resetAll();
});

describe('codeEditorDocumentStore', () => {
  it('tracks dirty drafts, preserves them across identical syncs, and flags external conflicts', () => {
    const store = useCodeEditorDocumentStore.getState();
    const key = buildLocalDocumentKey('/repo/app.ts');

    const initial = store.openOrSyncDocument(key, makeLoaded());
    expect(initial.dirty).toBe(false);
    expect(initial.draftContent).toBe('const a = 1;\n');

    store.updateDraft(key, 'const a = 2;\n');
    expect(useCodeEditorDocumentStore.getState().documents[key]?.dirty).toBe(true);

    // Syncing same disk version keeps dirty draft untouched without raising conflict.
    const sameDisk = store.openOrSyncDocument(key, makeLoaded());
    expect(sameDisk.draftContent).toBe('const a = 2;\n');
    expect(sameDisk.externalConflict).toBeNull();

    // Syncing a changed disk hash flags conflict without clobbering user draft.
    const conflicted = store.openOrSyncDocument(
      key,
      makeLoaded({ content: 'const a = 99;\n', sha256: 'hash-2', modifiedMs: 2000 }),
    );
    expect(conflicted.draftContent).toBe('const a = 2;\n');
    expect(conflicted.externalConflict).toEqual({
      currentSha256: 'hash-2',
      currentModifiedMs: 2000,
    });

    // Force-reloading replaces draft and clears conflict.
    const reloaded = store.openOrSyncDocument(
      key,
      makeLoaded({ content: 'const a = 99;\n', sha256: 'hash-2', modifiedMs: 2000 }),
      { forceReplace: true },
    );
    expect(reloaded.dirty).toBe(false);
    expect(reloaded.draftContent).toBe('const a = 99;\n');
    expect(reloaded.externalConflict).toBeNull();
  });

  it('clears dirty flag after markSaved and cleans cache on closeDocument', () => {
    const store = useCodeEditorDocumentStore.getState();
    const key = buildLocalDocumentKey('/repo/app.ts');

    store.openOrSyncDocument(key, makeLoaded());
    store.updateDraft(key, 'const a = 2;\n');
    store.markSaved(key, 'const a = 2;\n', {
      sha256: 'hash-saved',
      modifiedMs: 3000,
      size: 13,
    });

    const saved = useCodeEditorDocumentStore.getState().documents[key];
    expect(saved?.dirty).toBe(false);
    expect(saved?.baseSha256).toBe('hash-saved');

    store.closeDocument(key);
    expect(useCodeEditorDocumentStore.getState().documents[key]).toBeUndefined();
    expect(getCachedEditorState(key)).toBeNull();
  });
});
