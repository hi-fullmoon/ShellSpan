import { create } from 'zustand';
import { onLocalStateHydrated, readLocalState, saveLocalState } from '@/lib/preferences/local-state';
import type { AgentPermissionMode } from '@/types/agent-approval';

const WORKBENCH_WORKSPACE_STORAGE_KEY_V1 = 'shellspan.workbenchWorkspace.v1';
const WORKBENCH_WORKSPACE_STORAGE_KEY_V2 = 'shellspan.workbenchWorkspace.v2';
const MAX_RECENT_ROOTS = 5;

export type WorkspaceSidebarViewMode = 'grouped' | 'recent';
export type WorkspaceProjectSortBy = 'manual' | 'recent' | 'name';

export interface WorkspaceProjectEntry {
  readonly path: string;
  readonly pinned: boolean;
  readonly collapsed: boolean;
  readonly addedAt: number;
}

interface PersistedWorkbenchWorkspaceV1 {
  readonly selectedRoot: string | null;
  readonly recentRoots: readonly string[];
}

interface PersistedWorkbenchWorkspaceV2 {
  readonly selectedRoot: string | null;
  readonly projects: readonly WorkspaceProjectEntry[];
  readonly hiddenAutoRoots: readonly string[];
  readonly pinnedSessionIds: readonly string[];
  readonly viewMode: WorkspaceSidebarViewMode;
  readonly sortBy: WorkspaceProjectSortBy;
  readonly generalGroupName: string | null;
  readonly generalCollapsed: boolean;
  readonly collapsedTerminalKeys: readonly string[];
  readonly hiddenOfflineTerminalScopes: readonly string[];
  readonly terminalOrder: readonly string[];
}

const MAX_GENERAL_GROUP_NAME_LENGTH = 60;

export function normalizeGeneralGroupName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, MAX_GENERAL_GROUP_NAME_LENGTH);
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeWorkbenchRootPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === '/' || /^[A-Za-z]:[\\/]?$/u.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/u, '');
}

export function workbenchWorkspaceFolderName(path: string): string {
  const normalized = normalizeWorkbenchRootPath(path) ?? path;
  const parts = normalized.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? normalized;
}

function emptyPersistedState(): PersistedWorkbenchWorkspaceV2 {
  return {
    selectedRoot: null,
    projects: [],
    hiddenAutoRoots: [],
    pinnedSessionIds: [],
    viewMode: 'grouped',
    sortBy: 'recent',
    generalGroupName: null,
    generalCollapsed: false,
    collapsedTerminalKeys: [],
    hiddenOfflineTerminalScopes: [],
    terminalOrder: [],
  };
}

function deriveRecentRoots(projects: readonly WorkspaceProjectEntry[]): readonly string[] {
  return projects.map((entry) => entry.path).slice(0, MAX_RECENT_ROOTS);
}

function normalizeProjects(rawProjects: unknown): readonly WorkspaceProjectEntry[] {
  if (!Array.isArray(rawProjects)) return [];
  const seen = new Set<string>();
  const normalized: WorkspaceProjectEntry[] = [];
  for (const item of rawProjects) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<WorkspaceProjectEntry>;
    const path = typeof candidate.path === 'string'
      ? normalizeWorkbenchRootPath(candidate.path)
      : null;
    if (!path || seen.has(path)) continue;
    seen.add(path);
    normalized.push({
      path,
      pinned: candidate.pinned === true,
      collapsed: candidate.collapsed === true,
      addedAt: typeof candidate.addedAt === 'number' && Number.isFinite(candidate.addedAt)
        ? candidate.addedAt
        : Date.now(),
    });
  }
  return normalized;
}

function normalizePathList(rawList: unknown): readonly string[] {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const path = normalizeWorkbenchRootPath(item);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    result.push(path);
  }
  return result;
}

function normalizeSessionIdList(rawList: unknown): readonly string[] {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function loadPersistedState(): PersistedWorkbenchWorkspaceV2 {
  if (typeof window === 'undefined') {
    return emptyPersistedState();
  }
  const rawV2 = readLocalState(WORKBENCH_WORKSPACE_STORAGE_KEY_V2);
  if (rawV2) {
    try {
      const parsed = JSON.parse(rawV2) as Partial<PersistedWorkbenchWorkspaceV2>;
      const selectedRoot = typeof parsed.selectedRoot === 'string'
        ? normalizeWorkbenchRootPath(parsed.selectedRoot)
        : null;
      const projects = normalizeProjects(parsed.projects);
      const hiddenAutoRoots = normalizePathList(parsed.hiddenAutoRoots);
      const pinnedSessionIds = normalizeSessionIdList(parsed.pinnedSessionIds);
      const viewMode: WorkspaceSidebarViewMode = parsed.viewMode === 'recent' ? 'recent' : 'grouped';
      const sortBy: WorkspaceProjectSortBy = parsed.sortBy === 'name'
        ? 'name'
        : parsed.sortBy === 'manual'
          ? 'manual'
          : 'recent';
      const generalGroupName = normalizeGeneralGroupName(parsed.generalGroupName);
      const generalCollapsed = parsed.generalCollapsed === true;
      const collapsedTerminalKeys = normalizeSessionIdList(parsed.collapsedTerminalKeys);
      const hiddenOfflineTerminalScopes = normalizeSessionIdList(parsed.hiddenOfflineTerminalScopes);
      const terminalOrder = normalizeSessionIdList(parsed.terminalOrder);
      return {
        selectedRoot,
        projects,
        hiddenAutoRoots,
        pinnedSessionIds,
        viewMode,
        sortBy,
        generalGroupName,
        generalCollapsed,
        collapsedTerminalKeys,
        hiddenOfflineTerminalScopes,
        terminalOrder,
      };
    } catch {
      return emptyPersistedState();
    }
  }

  const rawV1 = readLocalState(WORKBENCH_WORKSPACE_STORAGE_KEY_V1);
  if (!rawV1) return emptyPersistedState();
  try {
    const parsed = JSON.parse(rawV1) as Partial<PersistedWorkbenchWorkspaceV1>;
    const selectedRoot = typeof parsed.selectedRoot === 'string'
      ? normalizeWorkbenchRootPath(parsed.selectedRoot)
      : null;
    const recentRoots = normalizePathList(parsed.recentRoots).slice(0, MAX_RECENT_ROOTS);
    const now = Date.now();
    const migratedProjects: WorkspaceProjectEntry[] = recentRoots.map((path, index) => ({
      path,
      pinned: false,
      collapsed: false,
      addedAt: now - index * 1000,
    }));
    if (selectedRoot && !migratedProjects.some((entry) => entry.path === selectedRoot)) {
      migratedProjects.unshift({
        path: selectedRoot,
        pinned: false,
        collapsed: false,
        addedAt: now,
      });
    }
    return {
      selectedRoot,
      projects: migratedProjects,
      hiddenAutoRoots: [],
      pinnedSessionIds: [],
      viewMode: 'grouped',
      sortBy: 'recent',
      generalGroupName: null,
      generalCollapsed: false,
      collapsedTerminalKeys: [],
      hiddenOfflineTerminalScopes: [],
      terminalOrder: [],
    };
  } catch {
    return emptyPersistedState();
  }
}

function persistState(state: PersistedWorkbenchWorkspaceV2): void {
  if (typeof window === 'undefined') return;
  saveLocalState(WORKBENCH_WORKSPACE_STORAGE_KEY_V2, JSON.stringify(state));
}

function toPersisted(state: WorkbenchWorkspaceState): PersistedWorkbenchWorkspaceV2 {
  return {
    selectedRoot: state.selectedRoot,
    projects: state.projects,
    hiddenAutoRoots: state.hiddenAutoRoots,
    pinnedSessionIds: state.pinnedSessionIds,
    viewMode: state.viewMode,
    sortBy: state.sortBy,
    generalGroupName: state.generalGroupName,
    generalCollapsed: state.generalCollapsed,
    collapsedTerminalKeys: state.collapsedTerminalKeys,
    hiddenOfflineTerminalScopes: state.hiddenOfflineTerminalScopes,
    terminalOrder: state.terminalOrder,
  };
}

function upsertProjectFront(
  projects: readonly WorkspaceProjectEntry[],
  path: string,
): readonly WorkspaceProjectEntry[] {
  const existing = projects.find((entry) => entry.path === path);
  const nextEntry: WorkspaceProjectEntry = existing
    ? { ...existing }
    : { path, pinned: false, collapsed: false, addedAt: Date.now() };
  return [nextEntry, ...projects.filter((entry) => entry.path !== path)];
}

export interface WorkbenchWorkspaceState {
  readonly selectedRoot: string | null;
  readonly recentRoots: readonly string[];
  readonly projects: readonly WorkspaceProjectEntry[];
  readonly hiddenAutoRoots: readonly string[];
  readonly pinnedSessionIds: readonly string[];
  readonly viewMode: WorkspaceSidebarViewMode;
  readonly sortBy: WorkspaceProjectSortBy;
  readonly generalGroupName: string | null;
  readonly generalCollapsed: boolean;
  readonly collapsedTerminalKeys: readonly string[];
  readonly hiddenOfflineTerminalScopes: readonly string[];
  readonly terminalOrder: readonly string[];
  readonly permissionMode: AgentPermissionMode | null;
  readonly setSelectedRoot: (path: string | null) => void;
  readonly setPermissionMode: (mode: AgentPermissionMode | null) => void;
  readonly setGeneralGroupName: (name: string | null) => void;
  readonly setGeneralCollapsed: (collapsed: boolean) => void;
  readonly toggleGeneralCollapsed: () => void;
  readonly setTerminalCollapsed: (key: string, collapsed: boolean) => void;
  readonly toggleTerminalCollapsed: (key: string) => void;
  readonly hideOfflineTerminalScope: (scopeKey: string) => void;
  readonly unhideOfflineTerminalScope: (scopeKey: string) => void;
  readonly reorderTerminals: (orderedScopeKeys: readonly string[]) => void;
  readonly addProject: (path: string) => void;
  readonly removeProject: (path: string) => void;
  readonly removeRecentRoot: (path: string) => void;
  readonly togglePinProject: (path: string) => void;
  readonly togglePinSession: (sessionId: string) => void;
  readonly unpinSession: (sessionId: string) => void;
  readonly toggleCollapseProject: (path: string) => void;
  readonly setProjectCollapsed: (path: string, collapsed: boolean) => void;
  readonly setViewMode: (mode: WorkspaceSidebarViewMode) => void;
  readonly setSortBy: (sortBy: WorkspaceProjectSortBy) => void;
  readonly reorderProjects: (orderedPaths: readonly string[], pinOverrides?: Readonly<Record<string, boolean>>) => void;
  readonly resetForTests: () => void;
}

const initial = loadPersistedState();

export const useWorkbenchWorkspaceStore = create<WorkbenchWorkspaceState>((set, get) => ({
  selectedRoot: initial.selectedRoot,
  recentRoots: deriveRecentRoots(initial.projects),
  projects: initial.projects,
  hiddenAutoRoots: initial.hiddenAutoRoots,
  pinnedSessionIds: initial.pinnedSessionIds,
  viewMode: initial.viewMode,
  sortBy: initial.sortBy,
  generalGroupName: initial.generalGroupName,
  generalCollapsed: initial.generalCollapsed,
  collapsedTerminalKeys: initial.collapsedTerminalKeys,
  hiddenOfflineTerminalScopes: initial.hiddenOfflineTerminalScopes,
  terminalOrder: initial.terminalOrder,
  permissionMode: null,

  setSelectedRoot: (raw) => {
    const normalized = normalizeWorkbenchRootPath(raw);
    const current = get();
    const previousRoot = current.selectedRoot;
    const nextProjects = !normalized
      ? current.projects
      : current.sortBy === 'manual' && current.projects.some((entry) => entry.path === normalized)
        ? current.projects
        : upsertProjectFront(current.projects, normalized);
    const nextHidden = normalized
      ? current.hiddenAutoRoots.filter((item) => item !== normalized)
      : current.hiddenAutoRoots;
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      selectedRoot: normalized,
      projects: nextProjects,
      hiddenAutoRoots: nextHidden,
    };
    persistState(persisted);
    set((state) => ({
      ...persisted,
      recentRoots: deriveRecentRoots(nextProjects),
      // Never carry fullAccess elevation across different workspace folders.
      permissionMode: previousRoot !== normalized && state.permissionMode === 'fullAccess'
        ? null
        : state.permissionMode,
    }));
  },

  setPermissionMode: (mode) => set({ permissionMode: mode }),

  setGeneralGroupName: (raw) => {
    const generalGroupName = normalizeGeneralGroupName(raw);
    const current = get();
    if (current.generalGroupName === generalGroupName) return;
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      generalGroupName,
    };
    persistState(persisted);
    set({ generalGroupName });
  },

  setGeneralCollapsed: (generalCollapsed) => {
    const current = get();
    if (current.generalCollapsed === generalCollapsed) return;
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      generalCollapsed,
    };
    persistState(persisted);
    set({ generalCollapsed });
  },

  toggleGeneralCollapsed: () => {
    get().setGeneralCollapsed(!get().generalCollapsed);
  },

  setTerminalCollapsed: (rawKey, collapsed) => {
    const key = rawKey.trim();
    if (!key) return;
    const current = get();
    const exists = current.collapsedTerminalKeys.includes(key);
    if (collapsed === exists) return;
    const collapsedTerminalKeys = collapsed
      ? [...current.collapsedTerminalKeys, key]
      : current.collapsedTerminalKeys.filter((item) => item !== key);
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      collapsedTerminalKeys,
    };
    persistState(persisted);
    set({ collapsedTerminalKeys });
  },

  toggleTerminalCollapsed: (rawKey) => {
    const key = rawKey.trim();
    if (!key) return;
    get().setTerminalCollapsed(key, !get().collapsedTerminalKeys.includes(key));
  },

  hideOfflineTerminalScope: (rawScope) => {
    const scopeKey = rawScope.trim();
    if (!scopeKey) return;
    const current = get();
    if (current.hiddenOfflineTerminalScopes.includes(scopeKey)) return;
    const hiddenOfflineTerminalScopes = [...current.hiddenOfflineTerminalScopes, scopeKey];
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      hiddenOfflineTerminalScopes,
    };
    persistState(persisted);
    set({ hiddenOfflineTerminalScopes });
  },

  unhideOfflineTerminalScope: (rawScope) => {
    const scopeKey = rawScope.trim();
    if (!scopeKey) return;
    const current = get();
    if (!current.hiddenOfflineTerminalScopes.includes(scopeKey)) return;
    const hiddenOfflineTerminalScopes = current.hiddenOfflineTerminalScopes.filter((item) => item !== scopeKey);
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      hiddenOfflineTerminalScopes,
    };
    persistState(persisted);
    set({ hiddenOfflineTerminalScopes });
  },

  reorderTerminals: (orderedScopeKeys) => {
    const current = get();
    const seen = new Set<string>();
    const reordered: string[] = [];
    for (const raw of orderedScopeKeys) {
      const key = raw.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      reordered.push(key);
    }
    for (const key of current.terminalOrder) {
      if (!seen.has(key)) reordered.push(key);
    }
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      terminalOrder: reordered,
    };
    persistState(persisted);
    set({ terminalOrder: reordered });
  },

  addProject: (raw) => {
    const normalized = normalizeWorkbenchRootPath(raw);
    if (!normalized) return;
    const current = get();
    const nextProjects = current.projects.some((entry) => entry.path === normalized)
      ? current.projects
      : [{ path: normalized, pinned: false, collapsed: false, addedAt: Date.now() }, ...current.projects];
    const nextHidden = current.hiddenAutoRoots.filter((item) => item !== normalized);
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      projects: nextProjects,
      hiddenAutoRoots: nextHidden,
    };
    persistState(persisted);
    set({
      ...persisted,
      recentRoots: deriveRecentRoots(nextProjects),
    });
  },

  removeProject: (raw) => {
    const normalized = normalizeWorkbenchRootPath(raw);
    if (!normalized) return;
    const current = get();
    const nextProjects = current.projects.filter((entry) => entry.path !== normalized);
    const nextHidden = current.hiddenAutoRoots.includes(normalized)
      ? current.hiddenAutoRoots
      : [...current.hiddenAutoRoots, normalized];
    const clearedSelected = current.selectedRoot === normalized;
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      selectedRoot: clearedSelected ? null : current.selectedRoot,
      projects: nextProjects,
      hiddenAutoRoots: nextHidden,
    };
    persistState(persisted);
    set((state) => ({
      ...persisted,
      recentRoots: deriveRecentRoots(nextProjects),
      permissionMode: clearedSelected && state.permissionMode === 'fullAccess'
        ? null
        : state.permissionMode,
    }));
  },

  removeRecentRoot: (raw) => {
    get().removeProject(raw);
  },

  togglePinProject: (raw) => {
    const normalized = normalizeWorkbenchRootPath(raw);
    if (!normalized) return;
    const current = get();
    const exists = current.projects.some((entry) => entry.path === normalized);
    const nextProjects = exists
      ? current.projects.map((entry) => (
          entry.path === normalized ? { ...entry, pinned: !entry.pinned } : entry
        ))
      : [{ path: normalized, pinned: true, collapsed: false, addedAt: Date.now() }, ...current.projects];
    const nextHidden = current.hiddenAutoRoots.filter((item) => item !== normalized);
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      projects: nextProjects,
      hiddenAutoRoots: nextHidden,
    };
    persistState(persisted);
    set({
      ...persisted,
      recentRoots: deriveRecentRoots(nextProjects),
    });
  },

  togglePinSession: (rawId) => {
    const sessionId = rawId.trim();
    if (!sessionId) return;
    const current = get();
    const exists = current.pinnedSessionIds.includes(sessionId);
    const nextPinned = exists
      ? current.pinnedSessionIds.filter((id) => id !== sessionId)
      : [sessionId, ...current.pinnedSessionIds];
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      pinnedSessionIds: nextPinned,
    };
    persistState(persisted);
    set({ pinnedSessionIds: nextPinned });
  },

  unpinSession: (rawId) => {
    const sessionId = rawId.trim();
    if (!sessionId) return;
    const current = get();
    if (!current.pinnedSessionIds.includes(sessionId)) return;
    const nextPinned = current.pinnedSessionIds.filter((id) => id !== sessionId);
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      pinnedSessionIds: nextPinned,
    };
    persistState(persisted);
    set({ pinnedSessionIds: nextPinned });
  },

  toggleCollapseProject: (raw) => {
    const normalized = normalizeWorkbenchRootPath(raw);
    if (!normalized) return;
    const current = get();
    const existing = current.projects.find((entry) => entry.path === normalized);
    const nextCollapsed = existing ? !existing.collapsed : true;
    get().setProjectCollapsed(normalized, nextCollapsed);
  },

  setProjectCollapsed: (raw, collapsed) => {
    const normalized = normalizeWorkbenchRootPath(raw);
    if (!normalized) return;
    const current = get();
    const exists = current.projects.some((entry) => entry.path === normalized);
    const nextProjects = exists
      ? current.projects.map((entry) => (
          entry.path === normalized ? { ...entry, collapsed } : entry
        ))
      : [...current.projects, { path: normalized, pinned: false, collapsed, addedAt: 0 }];
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      projects: nextProjects,
    };
    persistState(persisted);
    set({
      ...persisted,
      recentRoots: deriveRecentRoots(nextProjects),
    });
  },

  setViewMode: (viewMode) => {
    const current = get();
    if (current.viewMode === viewMode) return;
    const persisted: PersistedWorkbenchWorkspaceV2 = { ...toPersisted(current), viewMode };
    persistState(persisted);
    set({ viewMode });
  },

  setSortBy: (sortBy) => {
    const current = get();
    if (current.sortBy === sortBy) return;
    const persisted: PersistedWorkbenchWorkspaceV2 = { ...toPersisted(current), sortBy };
    persistState(persisted);
    set({ sortBy });
  },

  reorderProjects: (orderedPaths, pinOverrides) => {
    const current = get();
    const existingByPath = new Map(current.projects.map((entry) => [entry.path, entry]));
    const seen = new Set<string>();
    const reordered: WorkspaceProjectEntry[] = [];
    const now = Date.now();
    for (const raw of orderedPaths) {
      const normalized = normalizeWorkbenchRootPath(raw);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      const existing = existingByPath.get(normalized);
      const pinned = pinOverrides && normalized in pinOverrides
        ? pinOverrides[normalized]
        : (existing?.pinned ?? false);
      reordered.push({
        path: normalized,
        pinned,
        collapsed: existing?.collapsed ?? false,
        addedAt: existing?.addedAt ?? now,
      });
    }
    for (const entry of current.projects) {
      if (!seen.has(entry.path)) {
        reordered.push(entry);
      }
    }
    const nextHidden = current.hiddenAutoRoots.filter((item) => !seen.has(item));
    const persisted: PersistedWorkbenchWorkspaceV2 = {
      ...toPersisted(current),
      projects: reordered,
      hiddenAutoRoots: nextHidden,
      sortBy: 'manual',
    };
    persistState(persisted);
    set({
      ...persisted,
      recentRoots: deriveRecentRoots(reordered),
    });
  },

  resetForTests: () => {
    const empty = emptyPersistedState();
    set({
      ...empty,
      recentRoots: [],
      permissionMode: null,
    });
  },
}));

onLocalStateHydrated(() => {
  const loaded = loadPersistedState();
  useWorkbenchWorkspaceStore.setState({
    ...loaded,
    recentRoots: deriveRecentRoots(loaded.projects),
  });
});
