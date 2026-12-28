import type { EditorState } from '@codemirror/state';
import { create } from 'zustand';
import { recordMemoryBreadcrumb } from '@/lib/host/memory-breadcrumbs';
import { registerMemoryInventoryProvider } from '@/lib/host/memory-inventory';
import { registerMemoryPressureHandler } from '@/lib/host/memory-pressure';
import type {
  FileEditReadOnlyReason,
  ReadEditableFileResponse,
  TextLineEnding,
  WriteFileResponse,
} from '@/types';

const MAX_CACHED_EDITOR_STATES = 16;

export interface CodeEditorExternalConflict {
  readonly currentSha256: string | null;
  readonly currentModifiedMs: number | null;
}

export interface CodeEditorDocumentRecord {
  readonly key: string;
  readonly path: string;
  readonly name: string;
  readonly baseContent: string;
  readonly draftContent: string;
  readonly baseSha256: string | null;
  readonly baseModifiedMs: number | null;
  readonly size: number;
  readonly lineEnding: TextLineEnding;
  readonly hasBom: boolean;
  readonly editable: boolean;
  readonly largeFileMode: boolean;
  readonly readOnlyReason: FileEditReadOnlyReason | null;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly externalConflict: CodeEditorExternalConflict | null;
  readonly scrollTop: number;
  readonly scrollLeft: number;
  readonly revision: number;
}

const editorStateCache = new Map<string, EditorState>();

export function buildLocalDocumentKey(path: string): string {
  return `local:${path.trim()}`;
}

export function buildRemoteDocumentKey(connectionKey: string, path: string): string {
  return `remote:${connectionKey}:${path.trim()}`;
}

function touchEditorStateCache(
  key: string,
  state: EditorState,
  dirtyKeys: ReadonlySet<string>,
): void {
  editorStateCache.delete(key);
  editorStateCache.set(key, state);
  if (editorStateCache.size <= MAX_CACHED_EDITOR_STATES) return;
  for (const candidateKey of editorStateCache.keys()) {
    if (candidateKey === key) continue;
    if (!dirtyKeys.has(candidateKey)) {
      editorStateCache.delete(candidateKey);
      if (editorStateCache.size <= MAX_CACHED_EDITOR_STATES) return;
    }
  }
}

export function getCachedEditorState(key: string): EditorState | null {
  const cached = editorStateCache.get(key) ?? null;
  if (cached) {
    editorStateCache.delete(key);
    editorStateCache.set(key, cached);
  }
  return cached;
}

export function clearCachedEditorState(key: string): void {
  editorStateCache.delete(key);
}

export function clearAllCachedEditorStates(): void {
  editorStateCache.clear();
}

export interface CodeEditorMemoryStats {
  readonly documentCount: number;
  readonly dirtyDocumentCount: number;
  readonly cachedEditorStates: number;
  readonly estimatedTextBytes: number;
}

export function getCodeEditorMemoryStats(): CodeEditorMemoryStats {
  const documents = useCodeEditorDocumentStore.getState().documents;
  let documentCount = 0;
  let dirtyDocumentCount = 0;
  let estimatedTextBytes = 0;
  for (const doc of Object.values(documents)) {
    documentCount += 1;
    if (doc.dirty) dirtyDocumentCount += 1;
    // UTF-16 string storage approximation; draftContent shares the same string
    // reference as baseContent when clean, so only count it separately when dirty.
    estimatedTextBytes += doc.baseContent.length * 2;
    if (doc.draftContent !== doc.baseContent) {
      estimatedTextBytes += doc.draftContent.length * 2;
    }
  }
  return {
    documentCount,
    dirtyDocumentCount,
    cachedEditorStates: editorStateCache.size,
    estimatedTextBytes,
  };
}

/** Evicts cached CodeMirror EditorState instances for clean documents outside `keepKeys`. */
export function pruneCleanCachedEditorStates(keepKeys?: ReadonlySet<string>): number {
  const dirtyKeys = buildDirtyKeySet(useCodeEditorDocumentStore.getState().documents);
  let evicted = 0;
  for (const key of [...editorStateCache.keys()]) {
    if (dirtyKeys.has(key) || keepKeys?.has(key)) continue;
    editorStateCache.delete(key);
    evicted += 1;
  }
  return evicted;
}

export interface CodeEditorDocumentStoreState {
  readonly documents: Readonly<Record<string, CodeEditorDocumentRecord>>;
  openOrSyncDocument: (
    key: string,
    loaded: ReadEditableFileResponse,
    options?: { readonly forceReplace?: boolean },
  ) => CodeEditorDocumentRecord;
  updateDraft: (key: string, nextContent: string, editorState?: EditorState) => void;
  saveViewport: (
    key: string,
    scrollTop: number,
    scrollLeft: number,
    editorState?: EditorState,
  ) => void;
  setSaving: (key: string, saving: boolean) => void;
  markSaved: (
    key: string,
    savedContent: string,
    response: Pick<WriteFileResponse, 'sha256' | 'modifiedMs' | 'size'>,
  ) => void;
  setExternalConflict: (key: string, conflict: CodeEditorExternalConflict | null) => void;
  discardDraft: (key: string) => void;
  closeDocument: (key: string) => void;
  closeDocuments: (keys: readonly string[]) => void;
  resetAll: () => void;
}

function buildDirtyKeySet(
  documents: Readonly<Record<string, CodeEditorDocumentRecord>>,
): Set<string> {
  const keys = new Set<string>();
  for (const [key, doc] of Object.entries(documents)) {
    if (doc.dirty) keys.add(key);
  }
  return keys;
}

export const useCodeEditorDocumentStore = create<CodeEditorDocumentStoreState>()((set, get) => ({
  documents: {},

  openOrSyncDocument: (key, loaded, options) => {
    const existing = get().documents[key];
    const forceReplace = Boolean(options?.forceReplace);

    if (existing && existing.dirty && !forceReplace) {
      const diskChanged = Boolean(
        (loaded.sha256 && existing.baseSha256 && loaded.sha256 !== existing.baseSha256)
        || (
          loaded.sha256 === null
          && loaded.content !== existing.baseContent
        ),
      );
      if (diskChanged) {
        const updated: CodeEditorDocumentRecord = {
          ...existing,
          externalConflict: {
            currentSha256: loaded.sha256,
            currentModifiedMs: loaded.modifiedMs,
          },
        };
        set((state) => ({
          documents: { ...state.documents, [key]: updated },
        }));
        return updated;
      }
      return existing;
    }

    const contentChanged = !existing || existing.baseContent !== loaded.content || forceReplace;
    if (contentChanged) {
      editorStateCache.delete(key);
    }

    const nextRecord: CodeEditorDocumentRecord = {
      key,
      path: loaded.path,
      name: loaded.name,
      baseContent: loaded.content,
      draftContent: loaded.content,
      baseSha256: loaded.sha256,
      baseModifiedMs: loaded.modifiedMs,
      size: loaded.size,
      lineEnding: loaded.lineEnding,
      hasBom: loaded.hasBom,
      editable: loaded.editable,
      largeFileMode: loaded.largeFileMode,
      readOnlyReason: loaded.readOnlyReason,
      dirty: false,
      saving: false,
      externalConflict: null,
      scrollTop: existing && !forceReplace ? existing.scrollTop : 0,
      scrollLeft: existing && !forceReplace ? existing.scrollLeft : 0,
      revision: (existing?.revision ?? 0) + (contentChanged ? 1 : 0),
    };

    set((state) => ({
      documents: { ...state.documents, [key]: nextRecord },
    }));
    if (!existing) {
      recordMemoryBreadcrumb('editor.open', {
        bytes: loaded.size,
        largeFileMode: loaded.largeFileMode,
      });
    }
    return nextRecord;
  },

  updateDraft: (key, nextContent, editorState) => {
    const current = get().documents[key];
    if (!current) return;
    const dirty = nextContent !== current.baseContent;
    if (editorState) {
      const dirtyKeys = buildDirtyKeySet(get().documents);
      if (dirty) dirtyKeys.add(key);
      touchEditorStateCache(key, editorState, dirtyKeys);
    }
    if (current.draftContent === nextContent && current.dirty === dirty) return;
    set((state) => {
      const latest = state.documents[key];
      if (!latest) return state;
      return {
        documents: {
          ...state.documents,
          [key]: {
            ...latest,
            draftContent: nextContent,
            dirty: nextContent !== latest.baseContent,
          },
        },
      };
    });
  },

  saveViewport: (key, scrollTop, scrollLeft, editorState) => {
    const current = get().documents[key];
    if (!current) return;
    if (editorState) {
      touchEditorStateCache(key, editorState, buildDirtyKeySet(get().documents));
    }
    if (current.scrollTop === scrollTop && current.scrollLeft === scrollLeft) return;
    set((state) => {
      const latest = state.documents[key];
      if (!latest) return state;
      return {
        documents: {
          ...state.documents,
          [key]: { ...latest, scrollTop, scrollLeft },
        },
      };
    });
  },

  setSaving: (key, saving) => {
    set((state) => {
      const latest = state.documents[key];
      if (!latest || latest.saving === saving) return state;
      return {
        documents: {
          ...state.documents,
          [key]: { ...latest, saving },
        },
      };
    });
  },

  markSaved: (key, savedContent, response) => {
    set((state) => {
      const latest = state.documents[key];
      if (!latest) return state;
      const dirty = latest.draftContent !== savedContent;
      return {
        documents: {
          ...state.documents,
          [key]: {
            ...latest,
            baseContent: savedContent,
            baseSha256: response.sha256,
            baseModifiedMs: response.modifiedMs,
            size: response.size,
            dirty,
            saving: false,
            externalConflict: null,
          },
        },
      };
    });
  },

  setExternalConflict: (key, conflict) => {
    set((state) => {
      const latest = state.documents[key];
      if (!latest) return state;
      return {
        documents: {
          ...state.documents,
          [key]: { ...latest, externalConflict: conflict, saving: false },
        },
      };
    });
  },

  discardDraft: (key) => {
    editorStateCache.delete(key);
    set((state) => {
      const latest = state.documents[key];
      if (!latest) return state;
      return {
        documents: {
          ...state.documents,
          [key]: {
            ...latest,
            draftContent: latest.baseContent,
            dirty: false,
            saving: false,
            externalConflict: null,
            revision: latest.revision + 1,
          },
        },
      };
    });
  },

  closeDocument: (key) => {
    editorStateCache.delete(key);
    let removed = false;
    set((state) => {
      if (!(key in state.documents)) return state;
      removed = true;
      const next = { ...state.documents };
      delete next[key];
      return { documents: next };
    });
    if (removed) {
      recordMemoryBreadcrumb('editor.close', { count: 1 });
    }
  },

  closeDocuments: (keys) => {
    if (keys.length === 0) return;
    for (const key of keys) {
      editorStateCache.delete(key);
    }
    let removedCount = 0;
    set((state) => {
      let changed = false;
      const next = { ...state.documents };
      for (const key of keys) {
        if (key in next) {
          delete next[key];
          changed = true;
          removedCount += 1;
        }
      }
      return changed ? { documents: next } : state;
    });
    if (removedCount > 0) {
      recordMemoryBreadcrumb('editor.close', { count: removedCount });
    }
  },

  resetAll: () => {
    editorStateCache.clear();
    set({ documents: {} });
  },
}));

registerMemoryInventoryProvider('editor', getCodeEditorMemoryStats);
registerMemoryPressureHandler('editor', () => pruneCleanCachedEditorStates());
