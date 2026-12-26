import { create } from 'zustand';
import { useTerminalStore } from './terminalStore';
import { useAppStore } from './appStore';
import { useWorkbenchWorkspaceStore } from './workbenchWorkspaceStore';
import {
  buildLocalDocumentKey,
  useCodeEditorDocumentStore,
} from './codeEditorDocumentStore';
import { onLocalStateHydrated, readLocalState, saveLocalState } from '@/lib/preferences/local-state';
import {
  resolveAgentWorkspaceSessionLane,
  type AgentWorkspaceSessionLane,
} from '@/lib/ai/session-ownership';

const SPLIT_KEY = 'shellspan.agentWorkspace.split';
const LEGACY_SPLIT_KEY = 'shellspan.focus.split';
const SIDEBAR_OPEN_KEY = 'shellspan.agentWorkspace.sidebarOpen';
const LEGACY_SIDEBAR_OPEN_KEY = 'shellspan.focus.sidebarOpen';
const SIDEBAR_WIDTH_KEY = 'shellspan.agentWorkspace.sidebarWidth';
const LEGACY_SIDEBAR_WIDTH_KEY = 'shellspan.focus.sidebarWidth';
const FILE_EXPLORER_WIDTH_KEY = 'shellspan.agentWorkspace.fileExplorerWidth';
const LEGACY_FILE_EXPLORER_WIDTH_KEY = 'shellspan.focus.fileExplorerWidth';
const ACTIVE_LANE_KEY = 'shellspan.agentWorkspace.activeLane';
const LEGACY_ACTIVE_LANE_KEY = 'shellspan.focus.activeLane';
const CONVERSATION_SESSION_ID_KEY = 'shellspan.agentWorkspace.conversationSessionId';

const DEFAULT_SIDEBAR_WIDTH = 256;
export const AGENT_WORKSPACE_SIDEBAR_MIN_WIDTH = 200;
export const AGENT_WORKSPACE_SIDEBAR_MAX_WIDTH = 420;
const MIN_SIDEBAR_WIDTH = AGENT_WORKSPACE_SIDEBAR_MIN_WIDTH;
const MAX_SIDEBAR_WIDTH = AGENT_WORKSPACE_SIDEBAR_MAX_WIDTH;

export const AGENT_WORKSPACE_FILE_EXPLORER_DEFAULT_WIDTH = 224;
export const AGENT_WORKSPACE_FILE_EXPLORER_MIN_WIDTH = 160;
export const AGENT_WORKSPACE_FILE_EXPLORER_MAX_WIDTH = 420;

function readAgentWorkspaceValue(key: string, legacyKey: string): string | null {
  return readLocalState(key) ?? readLocalState(legacyKey);
}

function persistAgentWorkspaceValue(key: string, value: string): void {
  try {
    saveLocalState(key, value);
  } catch {
    // Ignore persistence errors when native IPC is partially mocked in tests.
  }
}

function savedSplit(): number {
  try {
    const value = Number(readAgentWorkspaceValue(SPLIT_KEY, LEGACY_SPLIT_KEY));
    return Number.isFinite(value) && value >= 0.3 && value <= 0.75 ? value : 0.6;
  } catch {
    return 0.6;
  }
}

function savedSidebarOpen(): boolean {
  try {
    const raw = readAgentWorkspaceValue(SIDEBAR_OPEN_KEY, LEGACY_SIDEBAR_OPEN_KEY);
    if (raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function savedSidebarWidth(): number {
  try {
    const value = Number(readAgentWorkspaceValue(SIDEBAR_WIDTH_KEY, LEGACY_SIDEBAR_WIDTH_KEY));
    return Number.isFinite(value) && value >= MIN_SIDEBAR_WIDTH && value <= MAX_SIDEBAR_WIDTH
      ? value
      : DEFAULT_SIDEBAR_WIDTH;
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

function savedFileExplorerWidth(): number {
  try {
    const value = Number(readAgentWorkspaceValue(FILE_EXPLORER_WIDTH_KEY, LEGACY_FILE_EXPLORER_WIDTH_KEY));
    return Number.isFinite(value)
      && value >= AGENT_WORKSPACE_FILE_EXPLORER_MIN_WIDTH
      && value <= AGENT_WORKSPACE_FILE_EXPLORER_MAX_WIDTH
      ? value
      : AGENT_WORKSPACE_FILE_EXPLORER_DEFAULT_WIDTH;
  } catch {
    return AGENT_WORKSPACE_FILE_EXPLORER_DEFAULT_WIDTH;
  }
}

function savedActiveLane(): AgentWorkspaceSessionLane | null {
  try {
    const raw = readAgentWorkspaceValue(ACTIVE_LANE_KEY, LEGACY_ACTIVE_LANE_KEY);
    return raw === 'project' || raw === 'terminal' ? raw : null;
  } catch {
    return null;
  }
}

function normalizePersistedConversationSessionId(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return resolveAgentWorkspaceSessionLane(trimmed) !== null ? trimmed : null;
}

function savedConversationSessionId(): string | null {
  try {
    return normalizePersistedConversationSessionId(readLocalState(CONVERSATION_SESSION_ID_KEY));
  } catch {
    return null;
  }
}

function persistConversationSessionId(sessionId: string | null): void {
  const next = normalizePersistedConversationSessionId(sessionId) ?? '';
  try {
    if ((readLocalState(CONVERSATION_SESSION_ID_KEY) ?? '') === next) return;
  } catch {
    // Proceed to persist when read fails in partial test mocks.
  }
  persistAgentWorkspaceValue(CONVERSATION_SESSION_ID_KEY, next);
}

function resolvePersistedLaneAndConversation(): {
  readonly lane: AgentWorkspaceSessionLane | null;
  readonly conversationSessionId: string | null;
} {
  const lane = savedActiveLane();
  const conversation = savedConversationSessionId();
  const conversationLane = conversation ? resolveAgentWorkspaceSessionLane(conversation) : null;
  if (lane) {
    return {
      lane,
      conversationSessionId: conversationLane === lane ? conversation : null,
    };
  }
  if (conversation && conversationLane) {
    return {
      lane: conversationLane,
      conversationSessionId: conversation,
    };
  }
  return { lane: null, conversationSessionId: null };
}

export type AgentWorkspaceRightPaneTab = 'terminal' | 'changes' | 'file' | 'launcher';

export const AGENT_WORKSPACE_CHANGES_TAB_ID = 'changes';
export const AGENT_WORKSPACE_LAUNCHER_TAB_ID = 'launcher';
const MAX_RECENT_FILE_PATHS = 8;

export interface AgentWorkspaceCompanionChangesTab {
  readonly id: typeof AGENT_WORKSPACE_CHANGES_TAB_ID;
  readonly kind: 'changes';
}

export interface AgentWorkspaceCompanionFileTab {
  readonly id: string;
  readonly kind: 'file';
  readonly path: string;
  readonly title: string;
  readonly preview?: boolean;
}

export interface AgentWorkspaceCompanionLauncherTab {
  readonly id: typeof AGENT_WORKSPACE_LAUNCHER_TAB_ID;
  readonly kind: 'launcher';
}

export type AgentWorkspaceCompanionTab =
  | AgentWorkspaceCompanionChangesTab
  | AgentWorkspaceCompanionFileTab
  | AgentWorkspaceCompanionLauncherTab;

export function agentWorkspaceFileTabId(path: string): string {
  return `file:${path.trim()}`;
}

export function agentWorkspaceTerminalTabKey(sessionId: string): string {
  return `terminal:${sessionId}`;
}

function extractFileTabTitle(path: string): string {
  const trimmed = path.trim();
  const segments = trimmed.split(/[/\\]+/).filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : trimmed;
}

function ensureChangesTab(tabs: readonly AgentWorkspaceCompanionTab[]): readonly AgentWorkspaceCompanionTab[] {
  if (tabs.some((tab) => tab.id === AGENT_WORKSPACE_CHANGES_TAB_ID)) return tabs;
  return [{ id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' }, ...tabs];
}

function ensureLauncherTab(tabs: readonly AgentWorkspaceCompanionTab[]): readonly AgentWorkspaceCompanionTab[] {
  if (tabs.some((tab) => tab.id === AGENT_WORKSPACE_LAUNCHER_TAB_ID)) return tabs;
  return [...tabs, { id: AGENT_WORKSPACE_LAUNCHER_TAB_ID, kind: 'launcher' }];
}

function stripLauncherTab(
  tabs: readonly AgentWorkspaceCompanionTab[],
  order: readonly string[],
  replacementKey?: string,
): { readonly companionTabs: readonly AgentWorkspaceCompanionTab[]; readonly rightPaneTabOrder: readonly string[] } {
  const companionTabs = tabs.filter((tab) => tab.id !== AGENT_WORKSPACE_LAUNCHER_TAB_ID);
  if (replacementKey && order.includes(AGENT_WORKSPACE_LAUNCHER_TAB_ID)) {
    const nextOrder: string[] = [];
    for (const key of order) {
      if (key === AGENT_WORKSPACE_LAUNCHER_TAB_ID) {
        if (!nextOrder.includes(replacementKey)) nextOrder.push(replacementKey);
      } else if (!nextOrder.includes(key)) {
        nextOrder.push(key);
      }
    }
    return { companionTabs, rightPaneTabOrder: nextOrder };
  }
  return {
    companionTabs,
    rightPaneTabOrder: order.filter((key) => key !== AGENT_WORKSPACE_LAUNCHER_TAB_ID),
  };
}

function recordRecentFilePath(paths: readonly string[], filePath: string): readonly string[] {
  return [filePath, ...paths.filter((item) => item !== filePath)].slice(0, MAX_RECENT_FILE_PATHS);
}

function appendOrderKey(order: readonly string[], key: string): readonly string[] {
  return order.includes(key) ? order : [...order, key];
}

export function resolveOrderedRightPaneKeys(
  order: readonly string[],
  companionTabs: readonly AgentWorkspaceCompanionTab[],
  terminalSessionIds: readonly string[],
): string[] {
  const validKeys = new Set<string>([
    ...companionTabs.map((tab) => tab.id),
    ...terminalSessionIds.map((sessionId) => agentWorkspaceTerminalTabKey(sessionId)),
  ]);
  const ordered: string[] = [];
  for (const key of order) {
    if (validKeys.has(key) && !ordered.includes(key)) {
      ordered.push(key);
    }
  }
  for (const tab of companionTabs) {
    if (!ordered.includes(tab.id)) ordered.push(tab.id);
  }
  for (const sessionId of terminalSessionIds) {
    const key = agentWorkspaceTerminalTabKey(sessionId);
    if (!ordered.includes(key)) ordered.push(key);
  }
  return ordered;
}

function resolveLaneRightPaneTab(
  lane: AgentWorkspaceSessionLane,
  desired: AgentWorkspaceRightPaneTab,
  companionTabs: readonly AgentWorkspaceCompanionTab[],
  activeCompanionTabId: string | null,
): { readonly rightPaneTab: AgentWorkspaceRightPaneTab; readonly activeCompanionTabId: string | null } {
  if (desired === 'file') {
    const activeFile = companionTabs.find((tab) => tab.kind === 'file' && tab.id === activeCompanionTabId)
      ?? companionTabs.find((tab) => tab.kind === 'file');
    if (activeFile) {
      return { rightPaneTab: 'file', activeCompanionTabId: activeFile.id };
    }
    const fallback: AgentWorkspaceRightPaneTab = lane === 'project'
      && companionTabs.some((tab) => tab.id === AGENT_WORKSPACE_CHANGES_TAB_ID)
      ? 'changes'
      : 'terminal';
    return { rightPaneTab: fallback, activeCompanionTabId: fallback === 'changes' ? AGENT_WORKSPACE_CHANGES_TAB_ID : activeCompanionTabId };
  }
  if (desired === 'changes') {
    if (companionTabs.some((tab) => tab.id === AGENT_WORKSPACE_CHANGES_TAB_ID)) {
      return { rightPaneTab: 'changes', activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID };
    }
    const fallbackFile = companionTabs.find((tab) => tab.kind === 'file');
    if (fallbackFile) {
      return { rightPaneTab: 'file', activeCompanionTabId: fallbackFile.id };
    }
    return { rightPaneTab: 'terminal', activeCompanionTabId: null };
  }
  if (desired === 'launcher') {
    if (companionTabs.some((tab) => tab.id === AGENT_WORKSPACE_LAUNCHER_TAB_ID)) {
      return { rightPaneTab: 'launcher', activeCompanionTabId: AGENT_WORKSPACE_LAUNCHER_TAB_ID };
    }
    const fallback: AgentWorkspaceRightPaneTab = lane === 'project'
      && companionTabs.some((tab) => tab.id === AGENT_WORKSPACE_CHANGES_TAB_ID)
      ? 'changes'
      : 'terminal';
    return {
      rightPaneTab: fallback,
      activeCompanionTabId: fallback === 'changes' ? AGENT_WORKSPACE_CHANGES_TAB_ID : activeCompanionTabId,
    };
  }
  return { rightPaneTab: 'terminal', activeCompanionTabId };
}

export interface AgentWorkspaceChangesTarget {
  readonly sessionId: string | null;
  readonly turnKey: string | null;
  readonly filePath: string | null;
  readonly nonce: number;
}

export interface AgentWorkspaceState {
  enabled: boolean;
  hasOpened: boolean;
  activeLane: AgentWorkspaceSessionLane;
  hasExplicitLane: boolean;
  sidebarOpen: boolean;
  sidebarWidth: number;
  terminalOpen: boolean;
  terminalOpenByLane: Record<AgentWorkspaceSessionLane, boolean>;
  rightPaneMaximized: boolean;
  fileExplorerOpen: boolean;
  fileExplorerWidth: number;
  rightPaneTab: AgentWorkspaceRightPaneTab;
  rightPaneTabByLane: Record<AgentWorkspaceSessionLane, AgentWorkspaceRightPaneTab>;
  companionTabs: readonly AgentWorkspaceCompanionTab[];
  activeCompanionTabId: string | null;
  rightPaneTabOrder: readonly string[];
  rightPaneTabRevealNonce: number;
  recentFilePaths: readonly string[];
  changesTarget: AgentWorkspaceChangesTarget | null;
  targetSessionId: string | null;
  conversationSessionId: string | null;
  split: number;
  enter: () => void;
  enterForProject: (root?: string | null, sessionId?: string | null) => void;
  enterForTerminal: (terminalSessionId?: string | null, sessionId?: string | null) => void;
  leave: () => void;
  setActiveLane: (lane: AgentWorkspaceSessionLane) => void;
  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setSidebarWidth: (width: number) => void;
  setTerminalOpen: (open: boolean) => void;
  setRightPaneOpen: (open: boolean) => void;
  setRightPaneMaximized: (maximized: boolean) => void;
  toggleRightPaneMaximized: () => void;
  setFileExplorerOpen: (open: boolean) => void;
  toggleFileExplorer: () => void;
  setFileExplorerWidth: (width: number) => void;
  setRightPaneTab: (tab: AgentWorkspaceRightPaneTab) => void;
  openLauncherTab: () => void;
  openFileTab: (path: string, title?: string, options?: { readonly preview?: boolean }) => void;
  pinFileTab: (tabId: string) => void;
  activateCompanionTab: (tabId: string) => void;
  closeCompanionTab: (tabId: string) => void;
  closeOtherCompanionTabs: (keepKey: string) => void;
  closeCompanionTabsToRight: (anchorKey: string) => void;
  closeAllFileTabs: () => void;
  activateTerminalTab: (sessionId: string) => void;
  openChangesPane: (target?: {
    readonly sessionId?: string | null;
    readonly turnKey?: string | null;
    readonly filePath?: string | null;
  }) => void;
  clearChangesTarget: () => void;
  alignTargetForSession: (sessionId: string) => boolean;
  setConversation: (sessionId: string | null) => void;
  setSplit: (split: number) => void;
}

export function isAgentWorkspaceTerminalVisible(
  state: Pick<AgentWorkspaceState, 'enabled' | 'terminalOpen' | 'rightPaneTab'>,
): boolean {
  return !state.enabled || (state.terminalOpen && state.rightPaneTab === 'terminal');
}

export function isAgentWorkspaceAgentVisible(
  state: Pick<AgentWorkspaceState, 'enabled' | 'rightPaneMaximized'>,
): boolean {
  return state.enabled && !state.rightPaneMaximized;
}

const persistedSelection = resolvePersistedLaneAndConversation();
const persistedLane = persistedSelection.lane;

/** Viewing another terminal in the companion pane never changes the active session's bound terminal. */
export const useAgentWorkspaceStore = create<AgentWorkspaceState>()((set, get) => ({
  enabled: false,
  hasOpened: false,
  activeLane: persistedLane ?? 'terminal',
  hasExplicitLane: persistedLane !== null,
  sidebarOpen: savedSidebarOpen(),
  sidebarWidth: savedSidebarWidth(),
  terminalOpen: (persistedLane ?? 'terminal') === 'terminal',
  terminalOpenByLane: { project: false, terminal: true },
  rightPaneMaximized: false,
  fileExplorerOpen: false,
  fileExplorerWidth: savedFileExplorerWidth(),
  rightPaneTab: (persistedLane ?? 'terminal') === 'project' ? 'changes' : 'terminal',
  rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
  companionTabs: [{ id: AGENT_WORKSPACE_CHANGES_TAB_ID, kind: 'changes' }],
  activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
  rightPaneTabOrder: [AGENT_WORKSPACE_CHANGES_TAB_ID],
  rightPaneTabRevealNonce: 0,
  recentFilePaths: [],
  changesTarget: null,
  targetSessionId: null,
  conversationSessionId: persistedSelection.conversationSessionId,
  split: savedSplit(),

  enter: () => {
    const terminal = useTerminalStore.getState();
    terminal.switchWorkspace('agentWorkspace');
    const workspace = useTerminalStore.getState();
    const current = workspace.sessions.find(
      (s) => s.sessionId === workspace.activeSessionId
        && s.status === 'connected'
        && !s.ptyInfo?.sandboxBinding,
    );
    const currentSection = useAppStore.getState().activeSection;
    set((state) => {
      const targetStillLive = Boolean(
        state.targetSessionId
        && workspace.sessions.some(
          (s) => s.sessionId === state.targetSessionId && !s.ptyInfo?.sandboxBinding,
        ),
      );
      const nextLane: AgentWorkspaceSessionLane = state.hasExplicitLane
        ? state.activeLane
        : currentSection === 'terminal' && (current || targetStillLive)
          ? 'terminal'
          : 'project';
      const resolved = resolveLaneRightPaneTab(
        nextLane,
        state.rightPaneTabByLane[nextLane],
        state.companionTabs,
        state.activeCompanionTabId,
      );
      const nextTarget = state.hasOpened && targetStillLive
        ? state.targetSessionId
        : current?.sessionId ?? null;
      const restoredOfflineTerminalSession = !state.hasOpened
        && nextLane === 'terminal'
        && nextTarget === null
        && Boolean(
          state.conversationSessionId
          && resolveAgentWorkspaceSessionLane(state.conversationSessionId) === 'terminal',
        );
      return {
        enabled: true,
        hasOpened: true,
        activeLane: nextLane,
        terminalOpen: restoredOfflineTerminalSession ? false : state.terminalOpenByLane[nextLane],
        ...(restoredOfflineTerminalSession
          ? { terminalOpenByLane: { ...state.terminalOpenByLane, terminal: false } }
          : {}),
        rightPaneMaximized: false,
        rightPaneTab: resolved.rightPaneTab,
        activeCompanionTabId: resolved.activeCompanionTabId,
        rightPaneTabOrder: resolveOrderedRightPaneKeys(
          state.rightPaneTabOrder,
          state.companionTabs,
          workspace.sessions.map((session) => session.sessionId),
        ),
        targetSessionId: nextTarget,
      };
    });
    useAppStore.getState().setActiveSection('terminal');
  },

  enterForProject: (root, sessionId) => {
    if (root !== undefined) {
      useWorkbenchWorkspaceStore.getState().setSelectedRoot(root);
    }
    const terminal = useTerminalStore.getState();
    if (terminal.workspace !== 'agentWorkspace') {
      terminal.switchWorkspace('agentWorkspace');
    }
    const current = get();
    const nextConversation = sessionId !== undefined ? sessionId : current.conversationSessionId;
    const nextTerminalOpen = current.terminalOpenByLane.project;
    const resolvedProject = resolveLaneRightPaneTab(
      'project',
      current.rightPaneTabByLane.project,
      current.companionTabs,
      current.activeCompanionTabId,
    );
    const nextRightPaneTab = resolvedProject.rightPaneTab;
    if (current.activeLane !== 'project' || !current.hasExplicitLane) {
      persistAgentWorkspaceValue(ACTIVE_LANE_KEY, 'project');
    }
    if (sessionId !== undefined) {
      persistConversationSessionId(sessionId);
    }
    if (
      !current.enabled
      || !current.hasOpened
      || current.activeLane !== 'project'
      || !current.hasExplicitLane
      || current.terminalOpen !== nextTerminalOpen
      || current.rightPaneMaximized
      || current.rightPaneTab !== nextRightPaneTab
      || current.activeCompanionTabId !== resolvedProject.activeCompanionTabId
      || current.conversationSessionId !== nextConversation
    ) {
      set((state) => {
        const resolved = resolveLaneRightPaneTab(
          'project',
          state.rightPaneTabByLane.project,
          state.companionTabs,
          state.activeCompanionTabId,
        );
        return {
          enabled: true,
          hasOpened: true,
          activeLane: 'project',
          hasExplicitLane: true,
          terminalOpen: state.terminalOpenByLane.project,
          rightPaneMaximized: false,
          rightPaneTab: resolved.rightPaneTab,
          activeCompanionTabId: resolved.activeCompanionTabId,
          ...(sessionId !== undefined ? { conversationSessionId: sessionId } : {}),
        };
      });
    }
    if (useAppStore.getState().activeSection !== 'terminal') {
      useAppStore.getState().setActiveSection('terminal');
    }
  },

  enterForTerminal: (terminalSessionId, sessionId) => {
    const terminal = useTerminalStore.getState();
    if (terminal.workspace !== 'agentWorkspace') {
      terminal.switchWorkspace('agentWorkspace');
    }
    const workspace = useTerminalStore.getState();
    const explicitOffline = terminalSessionId === null;
    const requested = typeof terminalSessionId === 'string' && terminalSessionId.length > 0
      ? workspace.sessions.find((s) => s.sessionId === terminalSessionId)
      : undefined;
    const currentTerminal = workspace.sessions.find(
      (s) => s.sessionId === workspace.activeSessionId
        && s.status === 'connected'
        && !s.ptyInfo?.sandboxBinding,
    );
    if (requested && workspace.activeSessionId !== requested.sessionId) {
      workspace.setActiveSession(requested.sessionId);
    }
    const prev = get();
    if (prev.activeLane !== 'terminal' || !prev.hasExplicitLane) {
      persistAgentWorkspaceValue(ACTIVE_LANE_KEY, 'terminal');
    }
    if (sessionId !== undefined) {
      persistConversationSessionId(sessionId);
    }
    set((state) => {
      const targetStillLive = Boolean(
        state.targetSessionId
        && workspace.sessions.some(
          (s) => s.sessionId === state.targetSessionId && !s.ptyInfo?.sandboxBinding,
        ),
      );
      const nextTarget = explicitOffline
        ? null
        : requested?.sessionId
          ?? (state.hasOpened && targetStillLive ? state.targetSessionId : currentTerminal?.sessionId ?? null);
      const nextTerminalOpen = explicitOffline ? false : true;
      const nextTerminalOpenByLane = explicitOffline
        ? state.terminalOpenByLane
        : { ...state.terminalOpenByLane, terminal: true };
      const resolvedOffline = explicitOffline
        ? resolveLaneRightPaneTab(
            'terminal',
            state.rightPaneTabByLane.terminal,
            state.companionTabs,
            state.activeCompanionTabId,
          )
        : null;
      const nextRightPaneTab: AgentWorkspaceRightPaneTab = resolvedOffline
        ? resolvedOffline.rightPaneTab
        : 'terminal';
      const nextActiveCompanionTabId = resolvedOffline
        ? resolvedOffline.activeCompanionTabId
        : state.activeCompanionTabId;
      const nextRightPaneTabByLane = resolvedOffline
        ? { ...state.rightPaneTabByLane, terminal: resolvedOffline.rightPaneTab }
        : { ...state.rightPaneTabByLane, terminal: 'terminal' as const };
      const nextConversation = sessionId !== undefined ? sessionId : state.conversationSessionId;
      if (
        state.enabled
        && state.hasOpened
        && state.activeLane === 'terminal'
        && state.hasExplicitLane
        && state.terminalOpen === nextTerminalOpen
        && !state.rightPaneMaximized
        && state.terminalOpenByLane.terminal === nextTerminalOpenByLane.terminal
        && state.rightPaneTab === nextRightPaneTab
        && state.activeCompanionTabId === nextActiveCompanionTabId
        && state.rightPaneTabByLane.terminal === nextRightPaneTabByLane.terminal
        && state.targetSessionId === nextTarget
        && state.conversationSessionId === nextConversation
      ) {
        return requested
          ? { rightPaneTabRevealNonce: state.rightPaneTabRevealNonce + 1 }
          : state;
      }
      return {
        enabled: true,
        hasOpened: true,
        activeLane: 'terminal',
        hasExplicitLane: true,
        terminalOpen: nextTerminalOpen,
        rightPaneMaximized: false,
        terminalOpenByLane: nextTerminalOpenByLane,
        rightPaneTab: nextRightPaneTab,
        activeCompanionTabId: nextActiveCompanionTabId,
        rightPaneTabByLane: nextRightPaneTabByLane,
        ...(!explicitOffline ? { rightPaneTabRevealNonce: state.rightPaneTabRevealNonce + 1 } : {}),
        targetSessionId: nextTarget,
        ...(sessionId !== undefined ? { conversationSessionId: sessionId } : {}),
      };
    });
    if (useAppStore.getState().activeSection !== 'terminal') {
      useAppStore.getState().setActiveSection('terminal');
    }
  },

  leave: () => {
    useTerminalStore.getState().switchWorkspace('terminal');
    set({ enabled: false, rightPaneMaximized: false });
  },

  setActiveLane: (lane) => {
    persistAgentWorkspaceValue(ACTIVE_LANE_KEY, lane);
    set((state) => {
      const resolved = resolveLaneRightPaneTab(
        lane,
        state.rightPaneTabByLane[lane],
        state.companionTabs,
        state.activeCompanionTabId,
      );
      return {
        activeLane: lane,
        hasExplicitLane: true,
        terminalOpen: state.terminalOpenByLane[lane],
        rightPaneMaximized: false,
        rightPaneTab: resolved.rightPaneTab,
        activeCompanionTabId: resolved.activeCompanionTabId,
      };
    });
  },

  setSidebarOpen: (sidebarOpen) => {
    persistAgentWorkspaceValue(SIDEBAR_OPEN_KEY, String(sidebarOpen));
    set({ sidebarOpen });
  },

  toggleSidebar: () => {
    const next = !get().sidebarOpen;
    persistAgentWorkspaceValue(SIDEBAR_OPEN_KEY, String(next));
    set({ sidebarOpen: next });
  },

  setSidebarWidth: (value) => {
    if (!Number.isFinite(value)) return;
    const sidebarWidth = Math.round(Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, value)));
    persistAgentWorkspaceValue(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
    set({ sidebarWidth });
  },

  setTerminalOpen: (terminalOpen) => set((state) => ({
    terminalOpen,
    rightPaneMaximized: terminalOpen ? state.rightPaneMaximized : false,
    terminalOpenByLane: {
      ...state.terminalOpenByLane,
      [state.activeLane]: terminalOpen,
    },
    ...(terminalOpen ? {
      ...(state.rightPaneTab === 'launcher'
        ? stripLauncherTab(state.companionTabs, state.rightPaneTabOrder)
        : {}),
      rightPaneTab: 'terminal' as const,
      rightPaneTabByLane: {
        ...state.rightPaneTabByLane,
        [state.activeLane]: 'terminal' as const,
      },
    } : {}),
  })),

  setRightPaneOpen: (open) => set((state) => {
    if (!open) {
      return {
        terminalOpen: false,
        rightPaneMaximized: false,
        terminalOpenByLane: {
          ...state.terminalOpenByLane,
          [state.activeLane]: false,
        },
      };
    }
    const terminalSessions = useTerminalStore.getState().sessions;
    const hasOpenTabs = state.companionTabs.length > 0 || terminalSessions.length > 0;
    if (!hasOpenTabs && state.activeLane === 'project') {
      const companionTabs = ensureChangesTab(state.companionTabs);
      return {
        terminalOpen: true,
        terminalOpenByLane: {
          ...state.terminalOpenByLane,
          [state.activeLane]: true,
        },
        companionTabs,
        activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
        rightPaneTabOrder: appendOrderKey(state.rightPaneTabOrder, AGENT_WORKSPACE_CHANGES_TAB_ID),
        rightPaneTab: 'changes',
        rightPaneTabByLane: {
          ...state.rightPaneTabByLane,
          [state.activeLane]: 'changes',
        },
      };
    }
    const resolved = resolveLaneRightPaneTab(
      state.activeLane,
      state.rightPaneTab,
      state.companionTabs,
      state.activeCompanionTabId,
    );
    return {
      terminalOpen: true,
      terminalOpenByLane: {
        ...state.terminalOpenByLane,
        [state.activeLane]: true,
      },
      rightPaneTab: resolved.rightPaneTab,
      activeCompanionTabId: resolved.activeCompanionTabId,
      rightPaneTabByLane: {
        ...state.rightPaneTabByLane,
        [state.activeLane]: resolved.rightPaneTab,
      },
    };
  }),

  setRightPaneMaximized: (rightPaneMaximized) => set((state) => ({
    rightPaneMaximized: rightPaneMaximized && state.terminalOpen,
  })),

  toggleRightPaneMaximized: () => set((state) => ({
    rightPaneMaximized: state.terminalOpen ? !state.rightPaneMaximized : false,
  })),

  setFileExplorerOpen: (open) => set({ fileExplorerOpen: open }),

  toggleFileExplorer: () => set((state) => ({ fileExplorerOpen: !state.fileExplorerOpen })),

  setFileExplorerWidth: (value) => {
    if (!Number.isFinite(value)) return;
    const fileExplorerWidth = Math.round(
      Math.max(AGENT_WORKSPACE_FILE_EXPLORER_MIN_WIDTH, Math.min(AGENT_WORKSPACE_FILE_EXPLORER_MAX_WIDTH, value)),
    );
    persistAgentWorkspaceValue(FILE_EXPLORER_WIDTH_KEY, String(fileExplorerWidth));
    set({ fileExplorerWidth });
  },

  setRightPaneTab: (tab) => set((state) => {
    if (tab === 'launcher') {
      const companionTabs = ensureLauncherTab(state.companionTabs);
      return {
        companionTabs,
        activeCompanionTabId: AGENT_WORKSPACE_LAUNCHER_TAB_ID,
        rightPaneTabOrder: appendOrderKey(state.rightPaneTabOrder, AGENT_WORKSPACE_LAUNCHER_TAB_ID),
        rightPaneTab: 'launcher',
        rightPaneTabByLane: {
          ...state.rightPaneTabByLane,
          [state.activeLane]: 'launcher',
        },
        rightPaneTabRevealNonce: state.rightPaneTabRevealNonce + 1,
      };
    }
    if (tab === 'changes') {
      const companionTabs = ensureChangesTab(state.companionTabs);
      return {
        companionTabs,
        activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
        rightPaneTabOrder: appendOrderKey(state.rightPaneTabOrder, AGENT_WORKSPACE_CHANGES_TAB_ID),
        rightPaneTab: 'changes',
        rightPaneTabByLane: {
          ...state.rightPaneTabByLane,
          [state.activeLane]: 'changes',
        },
        rightPaneTabRevealNonce: state.rightPaneTabRevealNonce + 1,
      };
    }
    if (tab === 'file') {
      const target = state.companionTabs.find((item) => item.kind === 'file' && item.id === state.activeCompanionTabId)
        ?? state.companionTabs.find((item) => item.kind === 'file');
      if (!target) return state;
      return {
        activeCompanionTabId: target.id,
        rightPaneTab: 'file',
        rightPaneTabByLane: {
          ...state.rightPaneTabByLane,
          [state.activeLane]: 'file',
        },
        rightPaneTabRevealNonce: state.rightPaneTabRevealNonce + 1,
      };
    }
    return {
      rightPaneTab: 'terminal',
      rightPaneTabByLane: {
        ...state.rightPaneTabByLane,
        [state.activeLane]: 'terminal',
      },
      rightPaneTabRevealNonce: state.rightPaneTabRevealNonce + 1,
    };
  }),

  openLauncherTab: () => set((state) => {
    const companionTabs = ensureLauncherTab(state.companionTabs);
    return {
      terminalOpen: true,
      terminalOpenByLane: {
        ...state.terminalOpenByLane,
        [state.activeLane]: true,
      },
      companionTabs,
      activeCompanionTabId: AGENT_WORKSPACE_LAUNCHER_TAB_ID,
      rightPaneTabOrder: appendOrderKey(state.rightPaneTabOrder, AGENT_WORKSPACE_LAUNCHER_TAB_ID),
      rightPaneTab: 'launcher',
      rightPaneTabByLane: {
        ...state.rightPaneTabByLane,
        [state.activeLane]: 'launcher',
      },
      rightPaneTabRevealNonce: state.rightPaneTabRevealNonce + 1,
    };
  }),

  openFileTab: (path, title, options) => {
    const trimmedPath = path.trim();
    if (!trimmedPath) return;
    const id = agentWorkspaceFileTabId(trimmedPath);
    const resolvedTitle = title?.trim() || extractFileTabTitle(trimmedPath);
    const isPreview = options?.preview === true;
    let replacedPreviewPath: string | null = null;
    set((state) => {
      const withoutLauncherTabs = state.rightPaneTab === 'launcher'
        ? state.companionTabs.filter((tab) => tab.id !== AGENT_WORKSPACE_LAUNCHER_TAB_ID)
        : state.companionTabs;
      const existingIndex = withoutLauncherTabs.findIndex((tab) => tab.id === id);
      const existingPreviewIndex = existingIndex < 0 && isPreview
        ? withoutLauncherTabs.findIndex((tab) => tab.kind === 'file' && tab.preview === true)
        : -1;
      const shouldReplaceLauncherSlot = existingIndex < 0 && existingPreviewIndex < 0;
      const stripped = state.rightPaneTab === 'launcher'
        ? stripLauncherTab(
            state.companionTabs,
            state.rightPaneTabOrder,
            shouldReplaceLauncherSlot ? id : undefined,
          )
        : { companionTabs: state.companionTabs, rightPaneTabOrder: state.rightPaneTabOrder };
      let companionTabs: readonly AgentWorkspaceCompanionTab[];
      let rightPaneTabOrder: readonly string[];

      if (existingIndex >= 0) {
        const existing = stripped.companionTabs[existingIndex];
        if (!isPreview && existing.kind === 'file' && existing.preview) {
          companionTabs = stripped.companionTabs.map((tab, idx) => (
            idx === existingIndex ? { ...existing, preview: false } : tab
          ));
        } else {
          companionTabs = stripped.companionTabs;
        }
        rightPaneTabOrder = appendOrderKey(stripped.rightPaneTabOrder, id);
      } else if (isPreview) {
        if (existingPreviewIndex >= 0) {
          const replacedTab = stripped.companionTabs[existingPreviewIndex];
          const replacedId = replacedTab.id;
          if (replacedTab.kind === 'file' && replacedTab.path !== trimmedPath) {
            replacedPreviewPath = replacedTab.path;
          }
          const nextTab: AgentWorkspaceCompanionFileTab = {
            id,
            kind: 'file',
            path: trimmedPath,
            title: resolvedTitle,
            preview: true,
          };
          companionTabs = stripped.companionTabs.map((tab, idx) => (
            idx === existingPreviewIndex ? nextTab : tab
          ));
          rightPaneTabOrder = stripped.rightPaneTabOrder.includes(replacedId)
            ? stripped.rightPaneTabOrder.map((key) => (key === replacedId ? id : key))
            : appendOrderKey(stripped.rightPaneTabOrder, id);
        } else {
          companionTabs = [
            ...stripped.companionTabs,
            { id, kind: 'file', path: trimmedPath, title: resolvedTitle, preview: true },
          ];
          rightPaneTabOrder = appendOrderKey(stripped.rightPaneTabOrder, id);
        }
      } else {
        companionTabs = [
          ...stripped.companionTabs,
          { id, kind: 'file', path: trimmedPath, title: resolvedTitle, preview: false },
        ];
        rightPaneTabOrder = appendOrderKey(stripped.rightPaneTabOrder, id);
      }

      return {
        terminalOpen: true,
        terminalOpenByLane: {
          ...state.terminalOpenByLane,
          [state.activeLane]: true,
        },
        companionTabs,
        activeCompanionTabId: id,
        rightPaneTabOrder,
        recentFilePaths: recordRecentFilePath(state.recentFilePaths, trimmedPath),
        rightPaneTab: 'file',
        rightPaneTabByLane: {
          ...state.rightPaneTabByLane,
          [state.activeLane]: 'file',
        },
        rightPaneTabRevealNonce: state.rightPaneTabRevealNonce + 1,
      };
    });
    if (replacedPreviewPath) {
      const stillOpen = useAgentWorkspaceStore
        .getState()
        .companionTabs.some((tab) => tab.kind === 'file' && tab.path === replacedPreviewPath);
      if (!stillOpen) {
        const key = buildLocalDocumentKey(replacedPreviewPath);
        const docStore = useCodeEditorDocumentStore.getState();
        const existingDoc = docStore.documents[key];
        if (existingDoc && !existingDoc.dirty) {
          docStore.closeDocument(key);
        }
      }
    }
  },

  pinFileTab: (tabId) => set((state) => {
    const target = state.companionTabs.find((tab) => tab.id === tabId && tab.kind === 'file' && tab.preview);
    if (!target) return state;
    return {
      companionTabs: state.companionTabs.map((tab) => (
        tab.id === tabId && tab.kind === 'file' ? { ...tab, preview: false } : tab
      )),
    };
  }),

  activateCompanionTab: (tabId) => set((state) => {
    const target = state.companionTabs.find((tab) => tab.id === tabId);
    if (!target) return state;
    const shouldStripLauncher = state.rightPaneTab === 'launcher' && target.id !== AGENT_WORKSPACE_LAUNCHER_TAB_ID;
    const stripped = shouldStripLauncher
      ? stripLauncherTab(state.companionTabs, state.rightPaneTabOrder)
      : { companionTabs: state.companionTabs, rightPaneTabOrder: state.rightPaneTabOrder };
    return {
      terminalOpen: true,
      terminalOpenByLane: {
        ...state.terminalOpenByLane,
        [state.activeLane]: true,
      },
      companionTabs: stripped.companionTabs,
      rightPaneTabOrder: stripped.rightPaneTabOrder,
      activeCompanionTabId: target.id,
      rightPaneTab: target.kind,
      rightPaneTabByLane: {
        ...state.rightPaneTabByLane,
        [state.activeLane]: target.kind,
      },
      rightPaneTabRevealNonce: state.rightPaneTabRevealNonce + 1,
    };
  }),

  closeCompanionTab: (tabId) => {
    const state = get();
    if (!state.companionTabs.some((tab) => tab.id === tabId)) return;
    const terminalSessions = useTerminalStore.getState().sessions;
    const orderedBefore = resolveOrderedRightPaneKeys(
      state.rightPaneTabOrder,
      state.companionTabs,
      terminalSessions.map((session) => session.sessionId),
    );
    const closedVisualIndex = orderedBefore.indexOf(tabId);
    const nextCompanionTabs = state.companionTabs.filter((tab) => tab.id !== tabId);
    const nextOrder = state.rightPaneTabOrder.filter((key) => key !== tabId);
    const wasActive = (state.rightPaneTab === 'changes' && tabId === AGENT_WORKSPACE_CHANGES_TAB_ID)
      || (state.rightPaneTab === 'launcher' && tabId === AGENT_WORKSPACE_LAUNCHER_TAB_ID)
      || (state.rightPaneTab === 'file' && state.activeCompanionTabId === tabId);

    if (!wasActive) {
      set({
        companionTabs: nextCompanionTabs,
        rightPaneTabOrder: nextOrder,
        activeCompanionTabId: state.activeCompanionTabId === tabId
          ? (nextCompanionTabs[0]?.id ?? null)
          : state.activeCompanionTabId,
      });
      return;
    }

    const remainingKeys = orderedBefore.filter((key) => key !== tabId);
    if (remainingKeys.length === 0) {
      set((prev) => ({
        companionTabs: nextCompanionTabs,
        rightPaneTabOrder: nextOrder,
        activeCompanionTabId: null,
        terminalOpen: false,
        rightPaneMaximized: false,
        terminalOpenByLane: {
          ...prev.terminalOpenByLane,
          [prev.activeLane]: false,
        },
      }));
      return;
    }

    const nextKey = remainingKeys[Math.min(Math.max(closedVisualIndex, 0), remainingKeys.length - 1)];
    if (nextKey.startsWith('terminal:')) {
      const nextSessionId = nextKey.slice('terminal:'.length);
      useTerminalStore.getState().setActiveSession(nextSessionId);
      set((prev) => ({
        companionTabs: nextCompanionTabs,
        rightPaneTabOrder: nextOrder,
        activeCompanionTabId: nextCompanionTabs[0]?.id ?? null,
        rightPaneTab: 'terminal',
        rightPaneTabByLane: {
          ...prev.rightPaneTabByLane,
          [prev.activeLane]: 'terminal',
        },
      }));
      return;
    }

    const nextCompanion = nextCompanionTabs.find((tab) => tab.id === nextKey) ?? nextCompanionTabs[0];
    set((prev) => ({
      companionTabs: nextCompanionTabs,
      rightPaneTabOrder: nextOrder,
      activeCompanionTabId: nextCompanion?.id ?? null,
      rightPaneTab: nextCompanion?.kind ?? 'terminal',
      rightPaneTabByLane: {
        ...prev.rightPaneTabByLane,
        [prev.activeLane]: nextCompanion?.kind ?? 'terminal',
      },
    }));
  },

  closeOtherCompanionTabs: (keepKey) => {
    const state = get();
    const toRemove = new Set(
      state.companionTabs.filter((tab) => tab.id !== keepKey).map((tab) => tab.id),
    );
    if (toRemove.size === 0) return;
    const nextCompanionTabs = state.companionTabs.filter((tab) => !toRemove.has(tab.id));
    const nextOrder = state.rightPaneTabOrder.filter((key) => !toRemove.has(key));
    if (keepKey.startsWith('terminal:')) {
      const sessionId = keepKey.slice('terminal:'.length);
      useTerminalStore.getState().setActiveSession(sessionId);
      set((prev) => ({
        companionTabs: nextCompanionTabs,
        rightPaneTabOrder: nextOrder,
        activeCompanionTabId: null,
        rightPaneTab: 'terminal',
        rightPaneTabByLane: {
          ...prev.rightPaneTabByLane,
          [prev.activeLane]: 'terminal',
        },
      }));
      return;
    }
    const kept = nextCompanionTabs.find((tab) => tab.id === keepKey) ?? nextCompanionTabs[0];
    set((prev) => ({
      companionTabs: nextCompanionTabs,
      rightPaneTabOrder: nextOrder,
      activeCompanionTabId: kept?.id ?? null,
      rightPaneTab: kept?.kind ?? 'terminal',
      rightPaneTabByLane: {
        ...prev.rightPaneTabByLane,
        [prev.activeLane]: kept?.kind ?? 'terminal',
      },
    }));
  },

  closeCompanionTabsToRight: (anchorKey) => {
    const state = get();
    const terminalSessions = useTerminalStore.getState().sessions;
    const ordered = resolveOrderedRightPaneKeys(
      state.rightPaneTabOrder,
      state.companionTabs,
      terminalSessions.map((session) => session.sessionId),
    );
    const anchorIndex = ordered.indexOf(anchorKey);
    if (anchorIndex < 0) return;
    const companionIds = new Set(state.companionTabs.map((tab) => tab.id));
    const toRemove = new Set(ordered.slice(anchorIndex + 1).filter((key) => companionIds.has(key)));
    if (toRemove.size === 0) return;
    const nextCompanionTabs = state.companionTabs.filter((tab) => !toRemove.has(tab.id));
    const nextOrder = state.rightPaneTabOrder.filter((key) => !toRemove.has(key));
    const activeWasRemoved = (state.rightPaneTab === 'changes' && toRemove.has(AGENT_WORKSPACE_CHANGES_TAB_ID))
      || (state.rightPaneTab === 'launcher' && toRemove.has(AGENT_WORKSPACE_LAUNCHER_TAB_ID))
      || (state.rightPaneTab === 'file' && state.activeCompanionTabId !== null && toRemove.has(state.activeCompanionTabId));
    if (!activeWasRemoved) {
      set({
        companionTabs: nextCompanionTabs,
        rightPaneTabOrder: nextOrder,
      });
      return;
    }
    if (anchorKey.startsWith('terminal:')) {
      const sessionId = anchorKey.slice('terminal:'.length);
      useTerminalStore.getState().setActiveSession(sessionId);
      set((prev) => ({
        companionTabs: nextCompanionTabs,
        rightPaneTabOrder: nextOrder,
        activeCompanionTabId: nextCompanionTabs[0]?.id ?? null,
        rightPaneTab: 'terminal',
        rightPaneTabByLane: {
          ...prev.rightPaneTabByLane,
          [prev.activeLane]: 'terminal',
        },
      }));
      return;
    }
    const anchorCompanion = nextCompanionTabs.find((tab) => tab.id === anchorKey) ?? nextCompanionTabs[0];
    set((prev) => ({
      companionTabs: nextCompanionTabs,
      rightPaneTabOrder: nextOrder,
      activeCompanionTabId: anchorCompanion?.id ?? null,
      rightPaneTab: anchorCompanion?.kind ?? 'terminal',
      rightPaneTabByLane: {
        ...prev.rightPaneTabByLane,
        [prev.activeLane]: anchorCompanion?.kind ?? 'terminal',
      },
    }));
  },

  closeAllFileTabs: () => {
    const state = get();
    const toRemove = new Set(
      state.companionTabs.filter((tab) => tab.kind === 'file').map((tab) => tab.id),
    );
    if (toRemove.size === 0) return;
    const terminalSessions = useTerminalStore.getState().sessions;
    const orderedBefore = resolveOrderedRightPaneKeys(
      state.rightPaneTabOrder,
      state.companionTabs,
      terminalSessions.map((session) => session.sessionId),
    );
    const nextCompanionTabs = state.companionTabs.filter((tab) => !toRemove.has(tab.id));
    const nextOrder = state.rightPaneTabOrder.filter((key) => !toRemove.has(key));
    if (state.rightPaneTab !== 'file') {
      set({
        companionTabs: nextCompanionTabs,
        rightPaneTabOrder: nextOrder,
      });
      return;
    }
    const remaining = orderedBefore.filter((key) => !toRemove.has(key));
    if (remaining.length === 0) {
      set((prev) => ({
        companionTabs: nextCompanionTabs,
        rightPaneTabOrder: nextOrder,
        activeCompanionTabId: null,
        terminalOpen: false,
        rightPaneMaximized: false,
        terminalOpenByLane: {
          ...prev.terminalOpenByLane,
          [prev.activeLane]: false,
        },
      }));
      return;
    }
    const nextKey = remaining[0];
    if (nextKey.startsWith('terminal:')) {
      useTerminalStore.getState().setActiveSession(nextKey.slice('terminal:'.length));
      set((prev) => ({
        companionTabs: nextCompanionTabs,
        rightPaneTabOrder: nextOrder,
        activeCompanionTabId: nextCompanionTabs[0]?.id ?? null,
        rightPaneTab: 'terminal',
        rightPaneTabByLane: {
          ...prev.rightPaneTabByLane,
          [prev.activeLane]: 'terminal',
        },
      }));
      return;
    }
    const nextCompanion = nextCompanionTabs.find((tab) => tab.id === nextKey) ?? nextCompanionTabs[0];
    set((prev) => ({
      companionTabs: nextCompanionTabs,
      rightPaneTabOrder: nextOrder,
      activeCompanionTabId: nextCompanion?.id ?? null,
      rightPaneTab: nextCompanion?.kind ?? 'terminal',
      rightPaneTabByLane: {
        ...prev.rightPaneTabByLane,
        [prev.activeLane]: nextCompanion?.kind ?? 'terminal',
      },
    }));
  },

  activateTerminalTab: (sessionId) => {
    const terminal = useTerminalStore.getState();
    if (terminal.activeSessionId !== sessionId) {
      terminal.setActiveSession(sessionId);
    }
    const key = agentWorkspaceTerminalTabKey(sessionId);
    set((state) => {
      const stripped = state.rightPaneTab === 'launcher'
        ? stripLauncherTab(state.companionTabs, state.rightPaneTabOrder)
        : { companionTabs: state.companionTabs, rightPaneTabOrder: state.rightPaneTabOrder };
      return {
        terminalOpen: true,
        terminalOpenByLane: {
          ...state.terminalOpenByLane,
          [state.activeLane]: true,
        },
        companionTabs: stripped.companionTabs,
        rightPaneTabOrder: appendOrderKey(stripped.rightPaneTabOrder, key),
        rightPaneTab: 'terminal',
        rightPaneTabByLane: {
          ...state.rightPaneTabByLane,
          [state.activeLane]: 'terminal',
        },
        rightPaneTabRevealNonce: state.rightPaneTabRevealNonce + 1,
      };
    });
  },

  openChangesPane: (target) => set((state) => {
    const stripped = state.rightPaneTab === 'launcher'
      ? stripLauncherTab(state.companionTabs, state.rightPaneTabOrder, AGENT_WORKSPACE_CHANGES_TAB_ID)
      : { companionTabs: state.companionTabs, rightPaneTabOrder: state.rightPaneTabOrder };
    const companionTabs = ensureChangesTab(stripped.companionTabs);
    return {
      terminalOpen: true,
      terminalOpenByLane: {
        ...state.terminalOpenByLane,
        [state.activeLane]: true,
      },
      companionTabs,
      activeCompanionTabId: AGENT_WORKSPACE_CHANGES_TAB_ID,
      rightPaneTabOrder: appendOrderKey(stripped.rightPaneTabOrder, AGENT_WORKSPACE_CHANGES_TAB_ID),
      rightPaneTab: 'changes',
      rightPaneTabByLane: {
        ...state.rightPaneTabByLane,
        [state.activeLane]: 'changes',
      },
      rightPaneTabRevealNonce: state.rightPaneTabRevealNonce + 1,
      changesTarget: {
        sessionId: target?.sessionId !== undefined ? target.sessionId : state.conversationSessionId,
        turnKey: target?.turnKey ?? null,
        filePath: target?.filePath ?? null,
        nonce: (state.changesTarget?.nonce ?? 0) + 1,
      },
    };
  }),

  clearChangesTarget: () => set({ changesTarget: null }),

  alignTargetForSession: (sessionId) => {
    const state = get();
    if (
      !state.enabled
      || !useTerminalStore.getState().sessions.some((s) => s.sessionId === sessionId)
    ) return false;
    persistAgentWorkspaceValue(ACTIVE_LANE_KEY, 'terminal');
    set((prev) => ({
      activeLane: 'terminal',
      hasExplicitLane: true,
      targetSessionId: sessionId,
      terminalOpen: true,
      rightPaneMaximized: false,
      terminalOpenByLane: { ...prev.terminalOpenByLane, terminal: true },
      rightPaneTab: 'terminal',
      rightPaneTabByLane: { ...prev.rightPaneTabByLane, terminal: 'terminal' },
      rightPaneTabRevealNonce: prev.rightPaneTabRevealNonce + 1,
    }));
    useTerminalStore.getState().setActiveSession(sessionId);
    return true;
  },

  setConversation: (conversationSessionId) => {
    persistConversationSessionId(conversationSessionId);
    set((state) => (
      state.conversationSessionId === conversationSessionId
        ? state
        : {
            conversationSessionId,
            ...(state.rightPaneMaximized ? { rightPaneMaximized: false } : {}),
          }
    ));
  },

  setSplit: (value) => {
    if (!Number.isFinite(value)) return;
    const split = Math.max(0.3, Math.min(0.75, value));
    set({ split });
    persistAgentWorkspaceValue(SPLIT_KEY, String(split));
  },
}));

onLocalStateHydrated(() => {
  const { lane, conversationSessionId } = resolvePersistedLaneAndConversation();
  useAgentWorkspaceStore.setState((state) => ({
    split: savedSplit(),
    sidebarOpen: savedSidebarOpen(),
    sidebarWidth: savedSidebarWidth(),
    fileExplorerWidth: savedFileExplorerWidth(),
    conversationSessionId,
    ...(lane ? {
      activeLane: lane,
      hasExplicitLane: true,
      terminalOpen: state.terminalOpenByLane[lane],
      rightPaneTab: state.rightPaneTabByLane[lane],
    } : {}),
  }));
});

useAppStore.subscribe((state, previous) => {
  if (previous.showAgentWorkspace && !state.showAgentWorkspace && useAgentWorkspaceStore.getState().enabled) {
    useAgentWorkspaceStore.getState().leave();
  }
});

// 1. Follow the replacement of the selected connection, including while Agent Workspace
//    is hidden. The Agent controller/backend still enforce broker ancestry.
// 2. On an empty terminal-lane draft with no live bound terminal, adopt a newly
//    connected terminal so connecting from AgentWorkspaceNoTarget immediately unblocks input.
useTerminalStore.subscribe((state, previous) => {
  if (state.sessions === previous.sessions) return;
  const agentWorkspace = useAgentWorkspaceStore.getState();

  // Keep Agent Workspace right-pane tab order synced with Agent Workspace terminal sessions.
  if (state.workspace === 'agentWorkspace') {
    const liveIds = new Set(state.sessions.map((session) => session.sessionId));
    const replacementByOldId = new Map<string, string>();
    for (const session of state.sessions) {
      if (session.replacesSessionId) {
        replacementByOldId.set(session.replacesSessionId, session.sessionId);
      }
    }
    const nextOrder: string[] = [];
    for (const key of agentWorkspace.rightPaneTabOrder) {
      if (!key.startsWith('terminal:')) {
        if (!nextOrder.includes(key)) nextOrder.push(key);
        continue;
      }
      const id = key.slice('terminal:'.length);
      const resolvedId = liveIds.has(id) ? id : replacementByOldId.get(id);
      if (resolvedId && liveIds.has(resolvedId)) {
        const resolvedKey = agentWorkspaceTerminalTabKey(resolvedId);
        if (!nextOrder.includes(resolvedKey)) nextOrder.push(resolvedKey);
      }
    }
    for (const session of state.sessions) {
      const key = agentWorkspaceTerminalTabKey(session.sessionId);
      if (!nextOrder.includes(key)) nextOrder.push(key);
    }
    const orderChanged = nextOrder.length !== agentWorkspace.rightPaneTabOrder.length
      || nextOrder.some((key, index) => key !== agentWorkspace.rightPaneTabOrder[index]);
    if (orderChanged) {
      useAgentWorkspaceStore.setState({ rightPaneTabOrder: nextOrder });
    }
  }

  const target = agentWorkspace.targetSessionId;
  if (target && !state.sessions.some((session) => session.sessionId === target)) {
    const original = previous.sessions.find((session) => session.sessionId === target);
    if (original) {
      const replacement = state.sessions.find((session) => session.replacesSessionId === target
        && session.host === original.host && session.port === original.port
        && session.username === original.username && session.profileId === original.profileId);
      if (replacement) {
        useAgentWorkspaceStore.setState({ targetSessionId: replacement.sessionId });
        return;
      }
    }
  }
  if (agentWorkspace.enabled && agentWorkspace.activeLane === 'terminal' && !agentWorkspace.conversationSessionId) {
    const hasLiveTarget = Boolean(target && state.sessions.some((session) => session.sessionId === target));
    if (!hasLiveTarget) {
      const previouslyConnected = new Set(
        previous.sessions.filter((session) => session.status === 'connected').map((session) => session.sessionId),
      );
      const newlyConnected = state.sessions.find(
        (session) => session.status === 'connected'
          && !session.ptyInfo?.sandboxBinding
          && !previouslyConnected.has(session.sessionId),
      );
      if (newlyConnected) {
        useAgentWorkspaceStore.setState({ targetSessionId: newlyConnected.sessionId });
      }
    }
  }
});
