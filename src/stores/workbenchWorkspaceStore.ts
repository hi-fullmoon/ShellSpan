import { create } from 'zustand';
import { readLocalState, saveLocalState } from '@/lib/preferences/local-state';
import type { AgentPermissionMode } from '@/types/agent-approval';

const WORKBENCH_WORKSPACE_STORAGE_KEY = 'shellspan.workbenchWorkspace.v1';
const MAX_RECENT_ROOTS = 5;

interface PersistedWorkbenchWorkspace {
  readonly selectedRoot: string | null;
  readonly recentRoots: readonly string[];
}

function normalizeRootPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === '/' || /^[A-Za-z]:[\\/]?$/u.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/u, '');
}

export function workbenchWorkspaceFolderName(path: string): string {
  const normalized = normalizeRootPath(path) ?? path;
  const parts = normalized.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? normalized;
}

function loadPersistedState(): PersistedWorkbenchWorkspace {
  if (typeof window === 'undefined') {
    return { selectedRoot: null, recentRoots: [] };
  }
  const raw = readLocalState(WORKBENCH_WORKSPACE_STORAGE_KEY);
  if (!raw) return { selectedRoot: null, recentRoots: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedWorkbenchWorkspace>;
    const selectedRoot = typeof parsed.selectedRoot === 'string'
      ? normalizeRootPath(parsed.selectedRoot)
      : null;
    const recentRoots = Array.isArray(parsed.recentRoots)
      ? parsed.recentRoots
        .filter((item): item is string => typeof item === 'string')
        .map((item) => normalizeRootPath(item))
        .filter((item): item is string => item !== null)
        .filter((item, index, list) => list.indexOf(item) === index)
        .slice(0, MAX_RECENT_ROOTS)
      : [];
    return { selectedRoot, recentRoots };
  } catch {
    return { selectedRoot: null, recentRoots: [] };
  }
}

function persistState(state: PersistedWorkbenchWorkspace): void {
  if (typeof window === 'undefined') return;
  saveLocalState(WORKBENCH_WORKSPACE_STORAGE_KEY, JSON.stringify(state));
}

export interface WorkbenchWorkspaceState {
  readonly selectedRoot: string | null;
  readonly recentRoots: readonly string[];
  readonly permissionMode: AgentPermissionMode | null;
  readonly setSelectedRoot: (path: string | null) => void;
  readonly setPermissionMode: (mode: AgentPermissionMode | null) => void;
  readonly removeRecentRoot: (path: string) => void;
  readonly resetForTests: () => void;
}

const initial = loadPersistedState();

export const useWorkbenchWorkspaceStore = create<WorkbenchWorkspaceState>((set, get) => ({
  selectedRoot: initial.selectedRoot,
  recentRoots: initial.recentRoots,
  permissionMode: null,
  setSelectedRoot: (raw) => {
    const normalized = normalizeRootPath(raw);
    const previousRoot = get().selectedRoot;
    const nextRecents = normalized
      ? [normalized, ...get().recentRoots.filter((item) => item !== normalized)].slice(0, MAX_RECENT_ROOTS)
      : get().recentRoots;
    const next: PersistedWorkbenchWorkspace = {
      selectedRoot: normalized,
      recentRoots: nextRecents,
    };
    persistState(next);
    set((state) => ({
      ...next,
      // Never carry fullAccess elevation across different workspace folders.
      permissionMode: previousRoot !== normalized && state.permissionMode === 'fullAccess'
        ? null
        : state.permissionMode,
    }));
  },
  setPermissionMode: (mode) => set({ permissionMode: mode }),
  removeRecentRoot: (raw) => {
    const normalized = normalizeRootPath(raw);
    if (!normalized) return;
    const current = get();
    const next: PersistedWorkbenchWorkspace = {
      selectedRoot: current.selectedRoot === normalized ? null : current.selectedRoot,
      recentRoots: current.recentRoots.filter((item) => item !== normalized),
    };
    persistState(next);
    set((state) => ({
      ...next,
      permissionMode: current.selectedRoot === normalized && state.permissionMode === 'fullAccess'
        ? null
        : state.permissionMode,
    }));
  },
  resetForTests: () => {
    set({ selectedRoot: null, recentRoots: [], permissionMode: null });
  },
}));
