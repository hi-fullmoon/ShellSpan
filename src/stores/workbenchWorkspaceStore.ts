import { create } from 'zustand';
import { onLocalStateHydrated, readLocalState, saveLocalState } from '@/lib/preferences/local-state';
import type { AgentPermissionMode } from '@/types/agent-approval';

const WORKBENCH_WORKSPACE_STORAGE_KEY_V2 = 'shellspan.workbenchWorkspace.v2';
const WORKBENCH_WORKSPACE_STORAGE_KEY_V3 = 'shellspan.workbenchWorkspace.v3';
const MAX_RECENT_ROOTS = 5;

export type WorkspaceSidebarViewMode = 'grouped' | 'recent';
export type WorkspaceProjectSortBy = 'manual' | 'recent' | 'name';

export interface LocalProjectLocation {
  readonly kind: 'local';
  readonly path: string;
}

export interface RemoteProjectLocation {
  readonly kind: 'remote';
  readonly profileId: string;
  readonly path: string;
  /** Snapshot for offline display only; credentials always come from the OS keychain via profileId. */
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly alias?: string;
}

export type ProjectLocation = LocalProjectLocation | RemoteProjectLocation;

export interface RemoteProjectInput {
  readonly profileId: string;
  readonly path: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly alias?: string;
}

export interface WorkspaceProjectEntry {
  /** Stable unique identifier: `local:<normPath>` or `remote:<profileId>:<normPath>`. */
  readonly key: string;
  readonly location: ProjectLocation;
  /** Mirrors `location.path` for compatibility with path-based callers. */
  readonly path: string;
  /** Optional user-defined display alias; never renames the underlying folder. */
  readonly displayName?: string;
  readonly pinned: boolean;
  readonly collapsed: boolean;
  readonly addedAt: number;
}

export function localProjectKey(path: string): string {
  return `local:${normalizeWorkbenchRootPath(path) ?? path}`;
}

export function remoteProjectKey(profileId: string, path: string): string {
  return `remote:${profileId.trim()}:${normalizeWorkbenchRootPath(path) ?? path}`;
}

export function buildProjectKey(location: ProjectLocation): string {
  return location.kind === 'local'
    ? localProjectKey(location.path)
    : remoteProjectKey(location.profileId, location.path);
}

export function isRemoteProjectEntry(entry: WorkspaceProjectEntry): entry is WorkspaceProjectEntry & { readonly location: RemoteProjectLocation } {
  return entry.location.kind === 'remote';
}

export function projectHostLabel(location: RemoteProjectLocation): string {
  const alias = location.alias?.trim();
  return alias && alias.length > 0 ? alias : location.host;
}

interface PersistedWorkbenchWorkspaceV3 {
  readonly selectedRoot: string | null;
  readonly selectedProjectKey: string | null;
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
const MAX_PROJECT_DISPLAY_NAME_LENGTH = 60;

export function normalizeGeneralGroupName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, MAX_GENERAL_GROUP_NAME_LENGTH);
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeProjectDisplayName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, MAX_PROJECT_DISPLAY_NAME_LENGTH);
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

export function parseRemoteProjectKey(
  key: string,
): { readonly scope: string; readonly path: string } | null {
  const trimmed = key.trim();
  if (!trimmed.startsWith('remote:')) return null;
  const rest = trimmed.slice('remote:'.length);
  // Remote keys are `remote:<profileId>:<absPath>` or fallback `remote:<user>@<host>:<port>:<absPath>`.
  // Locate the `:/` boundary when present so `:port:` in fallback keys is never misparsed as part of the path.
  const pathBoundary = rest.indexOf(':/');
  const colonIndex = pathBoundary >= 0 ? pathBoundary : rest.indexOf(':');
  if (colonIndex <= 0) return null;
  const scope = rest.slice(0, colonIndex).trim();
  const path = normalizeWorkbenchRootPath(rest.slice(colonIndex + 1));
  if (!scope || !path) return null;
  return { scope, path };
}

export function extractProjectKeyPath(key: string): string {
  if (key.startsWith('local:')) {
    return normalizeWorkbenchRootPath(key.slice('local:'.length)) ?? key.slice('local:'.length);
  }
  const parsedRemote = parseRemoteProjectKey(key);
  if (parsedRemote) return parsedRemote.path;
  return normalizeWorkbenchRootPath(key) ?? key;
}

export function resolveProjectDisplayName(
  projects: readonly WorkspaceProjectEntry[],
  keyOrPath: string,
): string {
  const trimmed = keyOrPath.trim();
  const isKey = trimmed.startsWith('local:') || trimmed.startsWith('remote:');
  if (isKey) {
    const entry = projects.find((item) => item.key === trimmed);
    if (entry) {
      return entry.displayName ?? workbenchWorkspaceFolderName(entry.path);
    }
    return workbenchWorkspaceFolderName(extractProjectKeyPath(trimmed));
  }
  const normalized = normalizeWorkbenchRootPath(trimmed) ?? trimmed;
  const entry = projects.find((item) => item.key === localProjectKey(normalized));
  return entry?.displayName ?? workbenchWorkspaceFolderName(normalized);
}

function emptyPersistedState(): PersistedWorkbenchWorkspaceV3 {
  return {
    selectedRoot: null,
    selectedProjectKey: null,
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
  return projects
    .filter((entry) => entry.location.kind === 'local')
    .map((entry) => entry.path)
    .slice(0, MAX_RECENT_ROOTS);
}

function normalizeRemoteLocation(raw: Partial<RemoteProjectLocation>): RemoteProjectLocation | null {
  const profileId = typeof raw.profileId === 'string' ? raw.profileId.trim() : '';
  const path = typeof raw.path === 'string' ? normalizeWorkbenchRootPath(raw.path) : null;
  const host = typeof raw.host === 'string' ? raw.host.trim() : '';
  const username = typeof raw.username === 'string' ? raw.username.trim() : '';
  const port = typeof raw.port === 'number' && Number.isFinite(raw.port) && raw.port > 0
    ? Math.trunc(raw.port)
    : 22;
  if (!profileId || !path || !host || !username) return null;
  const alias = typeof raw.alias === 'string' && raw.alias.trim().length > 0 ? raw.alias.trim() : undefined;
  return {
    kind: 'remote',
    profileId,
    path,
    host,
    port,
    username,
    ...(alias ? { alias } : {}),
  };
}

function normalizeProjects(rawProjects: unknown): readonly WorkspaceProjectEntry[] {
  if (!Array.isArray(rawProjects)) return [];
  const seen = new Set<string>();
  const normalized: WorkspaceProjectEntry[] = [];
  for (const item of rawProjects) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<WorkspaceProjectEntry> & { readonly location?: Partial<ProjectLocation> };
    let location: ProjectLocation | null = null;
    if (candidate.location && typeof candidate.location === 'object') {
      if (candidate.location.kind === 'remote') {
        location = normalizeRemoteLocation(candidate.location);
      } else if (candidate.location.kind === 'local' && typeof candidate.location.path === 'string') {
        const path = normalizeWorkbenchRootPath(candidate.location.path);
        if (path) location = { kind: 'local', path };
      }
    } else if (typeof candidate.path === 'string') {
      // Migrate legacy v2 entries (local-only path).
      const path = normalizeWorkbenchRootPath(candidate.path);
      if (path) location = { kind: 'local', path };
    }
    if (!location) continue;
    const key = buildProjectKey(location);
    if (seen.has(key)) continue;
    seen.add(key);
    const folderName = workbenchWorkspaceFolderName(location.path);
    const normalizedDisplayName = normalizeProjectDisplayName(candidate.displayName);
    const displayName = normalizedDisplayName && normalizedDisplayName !== folderName
      ? normalizedDisplayName
      : undefined;
    normalized.push({
      key,
      location,
      path: location.path,
      ...(displayName ? { displayName } : {}),
      pinned: candidate.pinned === true,
      collapsed: candidate.collapsed === true,
      addedAt: typeof candidate.addedAt === 'number' && Number.isFinite(candidate.addedAt)
        ? candidate.addedAt
        : Date.now(),
    });
  }
  return normalized;
}

function normalizeHiddenRootToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('remote:')) {
    const parsed = parseRemoteProjectKey(trimmed);
    return parsed ? `remote:${parsed.scope}:${parsed.path}` : null;
  }
  if (trimmed.startsWith('local:')) {
    const path = normalizeWorkbenchRootPath(trimmed.slice('local:'.length));
    return path ? localProjectKey(path) : null;
  }
  return normalizeWorkbenchRootPath(trimmed);
}

function normalizeHiddenAutoRootList(rawList: unknown): readonly string[] {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const token = normalizeHiddenRootToken(item);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    result.push(token);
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

function loadPersistedState(): PersistedWorkbenchWorkspaceV3 {
  if (typeof window === 'undefined') {
    return emptyPersistedState();
  }
  const raw = readLocalState(WORKBENCH_WORKSPACE_STORAGE_KEY_V3)
    ?? readLocalState(WORKBENCH_WORKSPACE_STORAGE_KEY_V2);
  if (!raw) return emptyPersistedState();
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedWorkbenchWorkspaceV3>;
    const selectedRoot = typeof parsed.selectedRoot === 'string'
      ? normalizeWorkbenchRootPath(parsed.selectedRoot)
      : null;
    const projects = normalizeProjects(parsed.projects);
    const rawSelectedKey = typeof parsed.selectedProjectKey === 'string' && parsed.selectedProjectKey.trim()
      ? parsed.selectedProjectKey.trim()
      : null;
    const selectedProjectKey = rawSelectedKey && projects.some((entry) => entry.key === rawSelectedKey)
      ? rawSelectedKey
      : (selectedRoot ? localProjectKey(selectedRoot) : null);
    const hiddenAutoRoots = normalizeHiddenAutoRootList(parsed.hiddenAutoRoots);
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
      selectedProjectKey,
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

function persistState(state: PersistedWorkbenchWorkspaceV3): void {
  if (typeof window === 'undefined') return;
  saveLocalState(WORKBENCH_WORKSPACE_STORAGE_KEY_V3, JSON.stringify(state));
}

function toPersisted(state: WorkbenchWorkspaceState): PersistedWorkbenchWorkspaceV3 {
  return {
    selectedRoot: state.selectedRoot,
    selectedProjectKey: state.selectedProjectKey,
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

function makeLocalEntry(path: string, overrides?: Partial<Pick<WorkspaceProjectEntry, 'displayName' | 'pinned' | 'collapsed' | 'addedAt'>>): WorkspaceProjectEntry {
  return {
    key: localProjectKey(path),
    location: { kind: 'local', path },
    path,
    ...(overrides?.displayName ? { displayName: overrides.displayName } : {}),
    pinned: overrides?.pinned ?? false,
    collapsed: overrides?.collapsed ?? false,
    addedAt: overrides?.addedAt ?? Date.now(),
  };
}

function makeRemoteEntry(location: RemoteProjectLocation, overrides?: Partial<Pick<WorkspaceProjectEntry, 'displayName' | 'pinned' | 'collapsed' | 'addedAt'>>): WorkspaceProjectEntry {
  return {
    key: remoteProjectKey(location.profileId, location.path),
    location,
    path: location.path,
    ...(overrides?.displayName ? { displayName: overrides.displayName } : {}),
    pinned: overrides?.pinned ?? false,
    collapsed: overrides?.collapsed ?? false,
    addedAt: overrides?.addedAt ?? Date.now(),
  };
}

function upsertProjectFront(
  projects: readonly WorkspaceProjectEntry[],
  path: string,
): readonly WorkspaceProjectEntry[] {
  const key = localProjectKey(path);
  const existing = projects.find((entry) => entry.key === key);
  const nextEntry: WorkspaceProjectEntry = existing
    ? { ...existing }
    : makeLocalEntry(path);
  return [nextEntry, ...projects.filter((entry) => entry.key !== key)];
}

export interface WorkbenchWorkspaceState {
  readonly selectedRoot: string | null;
  readonly selectedProjectKey: string | null;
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
  readonly setSelectedProject: (key: string | null) => void;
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
  readonly addRemoteProject: (input: RemoteProjectInput) => string | null;
  readonly rebindProject: (oldKey: string, input: RemoteProjectInput) => string | null;
  readonly renameProjectByKey: (key: string, displayName: string | null) => void;
  readonly removeProject: (path: string) => void;
  readonly removeProjectByKey: (key: string) => void;
  readonly removeRecentRoot: (path: string) => void;
  readonly togglePinProject: (path: string) => void;
  readonly togglePinProjectByKey: (key: string) => void;
  readonly togglePinSession: (sessionId: string) => void;
  readonly unpinSession: (sessionId: string) => void;
  readonly toggleCollapseProject: (path: string) => void;
  readonly toggleCollapseProjectByKey: (key: string) => void;
  readonly setProjectCollapsed: (path: string, collapsed: boolean) => void;
  readonly setProjectCollapsedByKey: (key: string, collapsed: boolean) => void;
  readonly setViewMode: (mode: WorkspaceSidebarViewMode) => void;
  readonly setSortBy: (sortBy: WorkspaceProjectSortBy) => void;
  readonly reorderProjects: (orderedPaths: readonly string[], pinOverrides?: Readonly<Record<string, boolean>>) => void;
  readonly resetForTests: () => void;
}

const initial = loadPersistedState();

export const useWorkbenchWorkspaceStore = create<WorkbenchWorkspaceState>((set, get) => ({
  selectedRoot: initial.selectedRoot,
  selectedProjectKey: initial.selectedProjectKey,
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
    const previousKey = current.selectedProjectKey;
    const nextKey = normalized ? localProjectKey(normalized) : null;
    const nextProjects = !normalized
      ? current.projects
      : current.sortBy === 'manual' && current.projects.some((entry) => entry.key === nextKey)
        ? current.projects
        : upsertProjectFront(current.projects, normalized);
    const nextHidden = normalized
      ? current.hiddenAutoRoots.filter((item) => item !== normalized && item !== nextKey)
      : current.hiddenAutoRoots;
    const persisted: PersistedWorkbenchWorkspaceV3 = {
      ...toPersisted(current),
      selectedRoot: normalized,
      selectedProjectKey: nextKey,
      projects: nextProjects,
      hiddenAutoRoots: nextHidden,
    };
    persistState(persisted);
    set((state) => ({
      ...persisted,
      recentRoots: deriveRecentRoots(nextProjects),
      // Never carry fullAccess elevation across different workspace folders or hosts.
      permissionMode: previousKey !== nextKey && state.permissionMode === 'fullAccess'
        ? null
        : state.permissionMode,
    }));
  },

  setSelectedProject: (rawKey) => {
    const key = rawKey?.trim() || null;
    const current = get();
    const previousKey = current.selectedProjectKey;
    if (!key) {
      const persisted: PersistedWorkbenchWorkspaceV3 = {
        ...toPersisted(current),
        selectedRoot: null,
        selectedProjectKey: null,
      };
      persistState(persisted);
      set((state) => ({
        ...persisted,
        permissionMode: previousKey !== null && state.permissionMode === 'fullAccess'
          ? null
          : state.permissionMode,
      }));
      return;
    }
    const existing = current.projects.find((entry) => entry.key === key);
    const nextSelectedRoot = existing?.location.kind === 'local'
      ? existing.location.path
      : key.startsWith('local:')
        ? normalizeWorkbenchRootPath(key.slice('local:'.length))
        : null;
    const nextProjects = existing && current.sortBy !== 'manual'
      ? [existing, ...current.projects.filter((entry) => entry.key !== key)]
      : current.projects;
    const nextHidden = current.hiddenAutoRoots.filter((item) => item !== key && item !== nextSelectedRoot);
    const persisted: PersistedWorkbenchWorkspaceV3 = {
      ...toPersisted(current),
      selectedRoot: nextSelectedRoot,
      selectedProjectKey: key,
      projects: nextProjects,
      hiddenAutoRoots: nextHidden,
    };
    persistState(persisted);
    set((state) => ({
      ...persisted,
      recentRoots: deriveRecentRoots(nextProjects),
      permissionMode: previousKey !== key && state.permissionMode === 'fullAccess'
        ? null
        : state.permissionMode,
    }));
  },

  setPermissionMode: (mode) => set({ permissionMode: mode }),

  setGeneralGroupName: (raw) => {
    const generalGroupName = normalizeGeneralGroupName(raw);
    const current = get();
    if (current.generalGroupName === generalGroupName) return;
    const persisted: PersistedWorkbenchWorkspaceV3 = {
      ...toPersisted(current),
      generalGroupName,
    };
    persistState(persisted);
    set({ generalGroupName });
  },

  setGeneralCollapsed: (generalCollapsed) => {
    const current = get();
    if (current.generalCollapsed === generalCollapsed) return;
    const persisted: PersistedWorkbenchWorkspaceV3 = {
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
    const persisted: PersistedWorkbenchWorkspaceV3 = {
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
    const persisted: PersistedWorkbenchWorkspaceV3 = {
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
    const persisted: PersistedWorkbenchWorkspaceV3 = {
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
    const persisted: PersistedWorkbenchWorkspaceV3 = {
      ...toPersisted(current),
      terminalOrder: reordered,
    };
    persistState(persisted);
    set({ terminalOrder: reordered });
  },

  addProject: (raw) => {
    const normalized = normalizeWorkbenchRootPath(raw);
    if (!normalized) return;
    const key = localProjectKey(normalized);
    const current = get();
    const nextProjects = current.projects.some((entry) => entry.key === key)
      ? current.projects
      : [makeLocalEntry(normalized), ...current.projects];
    const nextHidden = current.hiddenAutoRoots.filter((item) => item !== normalized && item !== key);
    const persisted: PersistedWorkbenchWorkspaceV3 = {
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

  addRemoteProject: (input) => {
    const location = normalizeRemoteLocation({ kind: 'remote', ...input });
    if (!location) return null;
    const key = buildProjectKey(location);
    const current = get();
    const exists = current.projects.some((entry) => entry.key === key);
    const nextProjects = exists
      ? current.projects.map((entry) => (
          entry.key === key
            ? { ...entry, location, path: location.path }
            : entry
        ))
      : [makeRemoteEntry(location), ...current.projects];
    const nextHidden = current.hiddenAutoRoots.filter((item) => item !== key);
    const persisted: PersistedWorkbenchWorkspaceV3 = {
      ...toPersisted(current),
      projects: nextProjects,
      hiddenAutoRoots: nextHidden,
    };
    persistState(persisted);
    set({
      ...persisted,
      recentRoots: deriveRecentRoots(nextProjects),
    });
    return key;
  },

  rebindProject: (oldKey, input) => {
    const trimmedOld = oldKey.trim();
    const location = normalizeRemoteLocation({ kind: 'remote', ...input });
    if (!trimmedOld || !location) return null;
    const newKey = buildProjectKey(location);
    const current = get();
    const existing = current.projects.find((entry) => entry.key === trimmedOld);
    if (!existing) return null;
    const collision = newKey !== trimmedOld && current.projects.some((entry) => entry.key === newKey);
    const nextProjects = collision
      ? current.projects
          .filter((entry) => entry.key !== trimmedOld)
          .map((entry) => (entry.key === newKey ? { ...entry, location, path: location.path, collapsed: false } : entry))
      : current.projects.map((entry) => (
          entry.key === trimmedOld
            ? { ...entry, key: newKey, location, path: location.path }
            : entry
        ));
    const nextSelectedKey = current.selectedProjectKey === trimmedOld ? newKey : current.selectedProjectKey;
    const nextSelectedRoot = current.selectedProjectKey === trimmedOld ? null : current.selectedRoot;
    const persisted: PersistedWorkbenchWorkspaceV3 = {
      ...toPersisted(current),
      selectedProjectKey: nextSelectedKey,
      selectedRoot: nextSelectedRoot,
      projects: nextProjects,
      hiddenAutoRoots: current.hiddenAutoRoots.filter((item) => item !== newKey),
    };
    persistState(persisted);
    set((state) => ({
      ...persisted,
      recentRoots: deriveRecentRoots(nextProjects),
      permissionMode: current.selectedProjectKey === trimmedOld && state.permissionMode === 'fullAccess'
        ? null
        : state.permissionMode,
    }));
    return newKey;
  },

  renameProjectByKey: (rawKey, rawName) => {
    const key = rawKey.trim();
    if (!key) return;
    const current = get();
    const existing = current.projects.find((entry) => entry.key === key);
    const cleaned = normalizeProjectDisplayName(rawName);
    let nextProjects: readonly WorkspaceProjectEntry[];
    if (existing) {
      const folderName = workbenchWorkspaceFolderName(existing.path);
      const nextDisplayName = cleaned && cleaned !== folderName ? cleaned : undefined;
      if (existing.displayName === nextDisplayName) return;
      nextProjects = current.projects.map((entry) => {
        if (entry.key !== key) return entry;
        if (nextDisplayName) return { ...entry, displayName: nextDisplayName };
        const { displayName: _removed, ...rest } = entry;
        return rest;
      });
    } else if (key.startsWith('local:')) {
      const path = normalizeWorkbenchRootPath(key.slice('local:'.length));
      if (!path) return;
      const folderName = workbenchWorkspaceFolderName(path);
      const nextDisplayName = cleaned && cleaned !== folderName ? cleaned : undefined;
      if (!nextDisplayName) return;
      nextProjects = [...current.projects, makeLocalEntry(path, { displayName: nextDisplayName, addedAt: 0 })];
    } else {
      return;
    }
    const persisted: PersistedWorkbenchWorkspaceV3 = {
      ...toPersisted(current),
      projects: nextProjects,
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
    get().removeProjectByKey(localProjectKey(normalized));
  },

  removeProjectByKey: (rawKey) => {
    const key = rawKey.trim();
    if (!key) return;
    const current = get();
    const target = current.projects.find((entry) => entry.key === key);
    const hideToken = key.startsWith('local:')
      ? normalizeWorkbenchRootPath(key.slice('local:'.length)) ?? key
      : key;
    const nextProjects = current.projects.filter((entry) => entry.key !== key);
    const nextHidden = current.hiddenAutoRoots.includes(hideToken)
      ? current.hiddenAutoRoots
      : [...current.hiddenAutoRoots, hideToken];
    const clearedSelected = current.selectedProjectKey === key
      || (target?.location.kind === 'local' && current.selectedRoot === target.location.path)
      || (key.startsWith('local:') && current.selectedRoot === hideToken);
    const persisted: PersistedWorkbenchWorkspaceV3 = {
      ...toPersisted(current),
      selectedRoot: clearedSelected ? null : current.selectedRoot,
      selectedProjectKey: clearedSelected ? null : current.selectedProjectKey,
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
    get().togglePinProjectByKey(localProjectKey(normalized));
  },

  togglePinProjectByKey: (rawKey) => {
    const key = rawKey.trim();
    if (!key) return;
    const current = get();
    const exists = current.projects.some((entry) => entry.key === key);
    let nextProjects = current.projects;
    if (exists) {
      nextProjects = current.projects.map((entry) => (
        entry.key === key ? { ...entry, pinned: !entry.pinned } : entry
      ));
    } else if (key.startsWith('local:')) {
      const path = normalizeWorkbenchRootPath(key.slice('local:'.length));
      if (!path) return;
      nextProjects = [makeLocalEntry(path, { pinned: true }), ...current.projects];
    } else {
      return;
    }
    const hideToken = key.startsWith('local:')
      ? normalizeWorkbenchRootPath(key.slice('local:'.length)) ?? key
      : key;
    const nextHidden = current.hiddenAutoRoots.filter((item) => item !== key && item !== hideToken);
    const persisted: PersistedWorkbenchWorkspaceV3 = {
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
    const persisted: PersistedWorkbenchWorkspaceV3 = {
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
    const persisted: PersistedWorkbenchWorkspaceV3 = {
      ...toPersisted(current),
      pinnedSessionIds: nextPinned,
    };
    persistState(persisted);
    set({ pinnedSessionIds: nextPinned });
  },

  toggleCollapseProject: (raw) => {
    const normalized = normalizeWorkbenchRootPath(raw);
    if (!normalized) return;
    get().toggleCollapseProjectByKey(localProjectKey(normalized));
  },

  toggleCollapseProjectByKey: (rawKey) => {
    const key = rawKey.trim();
    if (!key) return;
    const current = get();
    const existing = current.projects.find((entry) => entry.key === key);
    const nextCollapsed = existing ? !existing.collapsed : true;
    get().setProjectCollapsedByKey(key, nextCollapsed);
  },

  setProjectCollapsed: (raw, collapsed) => {
    const normalized = normalizeWorkbenchRootPath(raw);
    if (!normalized) return;
    get().setProjectCollapsedByKey(localProjectKey(normalized), collapsed);
  },

  setProjectCollapsedByKey: (rawKey, collapsed) => {
    const key = rawKey.trim();
    if (!key) return;
    const current = get();
    const exists = current.projects.some((entry) => entry.key === key);
    let nextProjects = current.projects;
    if (exists) {
      nextProjects = current.projects.map((entry) => (
        entry.key === key ? { ...entry, collapsed } : entry
      ));
    } else if (key.startsWith('local:')) {
      const path = normalizeWorkbenchRootPath(key.slice('local:'.length));
      if (!path) return;
      nextProjects = [...current.projects, makeLocalEntry(path, { collapsed, addedAt: 0 })];
    } else {
      return;
    }
    const persisted: PersistedWorkbenchWorkspaceV3 = {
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
    const persisted: PersistedWorkbenchWorkspaceV3 = { ...toPersisted(current), viewMode };
    persistState(persisted);
    set({ viewMode });
  },

  setSortBy: (sortBy) => {
    const current = get();
    if (current.sortBy === sortBy) return;
    const persisted: PersistedWorkbenchWorkspaceV3 = { ...toPersisted(current), sortBy };
    persistState(persisted);
    set({ sortBy });
  },

  reorderProjects: (orderedTokens, pinOverrides) => {
    const current = get();
    const existingByKey = new Map(current.projects.map((entry) => [entry.key, entry]));
    const seen = new Set<string>();
    const reordered: WorkspaceProjectEntry[] = [];
    const now = Date.now();
    for (const raw of orderedTokens) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const isKey = trimmed.startsWith('local:') || trimmed.startsWith('remote:');
      const resolvedKey = isKey
        ? trimmed
        : (() => {
            const normalized = normalizeWorkbenchRootPath(trimmed);
            return normalized ? localProjectKey(normalized) : null;
          })();
      if (!resolvedKey || seen.has(resolvedKey)) continue;
      seen.add(resolvedKey);
      const existing = existingByKey.get(resolvedKey);
      const pinned = pinOverrides && trimmed in pinOverrides
        ? pinOverrides[trimmed]
        : pinOverrides && resolvedKey in pinOverrides
          ? pinOverrides[resolvedKey]
          : (existing?.pinned ?? false);
      if (existing) {
        reordered.push({ ...existing, pinned });
      } else if (resolvedKey.startsWith('local:')) {
        const path = normalizeWorkbenchRootPath(resolvedKey.slice('local:'.length));
        if (path) {
          reordered.push(makeLocalEntry(path, { pinned, addedAt: now }));
        }
      }
    }
    for (const entry of current.projects) {
      if (!seen.has(entry.key)) {
        reordered.push(entry);
      }
    }
    const nextHidden = current.hiddenAutoRoots.filter((item) => !seen.has(item) && !seen.has(localProjectKey(item)));
    const persisted: PersistedWorkbenchWorkspaceV3 = {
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
