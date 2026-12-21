import { create } from 'zustand';
import { useTerminalStore } from './terminalStore';
import { useAppStore } from './appStore';
import { useWorkbenchWorkspaceStore } from './workbenchWorkspaceStore';
import { onLocalStateHydrated, readLocalState, saveLocalState } from '@/lib/preferences/local-state';
import type { FocusSessionLane } from '@/lib/ai/session-ownership';

const SPLIT_KEY = 'shellspan.focus.split';
const SIDEBAR_OPEN_KEY = 'shellspan.focus.sidebarOpen';
const SIDEBAR_WIDTH_KEY = 'shellspan.focus.sidebarWidth';
const ACTIVE_LANE_KEY = 'shellspan.focus.activeLane';

const DEFAULT_SIDEBAR_WIDTH = 256;
export const FOCUS_SIDEBAR_MIN_WIDTH = 200;
export const FOCUS_SIDEBAR_MAX_WIDTH = 420;
const MIN_SIDEBAR_WIDTH = FOCUS_SIDEBAR_MIN_WIDTH;
const MAX_SIDEBAR_WIDTH = FOCUS_SIDEBAR_MAX_WIDTH;

function persistFocusValue(key: string, value: string): void {
  try {
    saveLocalState(key, value);
  } catch {
    // Ignore persistence errors when native IPC is partially mocked in tests.
  }
}

function savedSplit(): number {
  try {
    const value = Number(readLocalState(SPLIT_KEY));
    return Number.isFinite(value) && value >= 0.3 && value <= 0.75 ? value : 0.6;
  } catch {
    return 0.6;
  }
}

function savedSidebarOpen(): boolean {
  try {
    const raw = readLocalState(SIDEBAR_OPEN_KEY);
    if (raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function savedSidebarWidth(): number {
  try {
    const value = Number(readLocalState(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(value) && value >= MIN_SIDEBAR_WIDTH && value <= MAX_SIDEBAR_WIDTH
      ? value
      : DEFAULT_SIDEBAR_WIDTH;
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

function savedActiveLane(): FocusSessionLane | null {
  try {
    const raw = readLocalState(ACTIVE_LANE_KEY);
    return raw === 'project' || raw === 'terminal' ? raw : null;
  } catch {
    return null;
  }
}

export type FocusRightPaneTab = 'terminal' | 'changes';

export interface FocusChangesTarget {
  readonly sessionId: string | null;
  readonly turnKey: string | null;
  readonly filePath: string | null;
  readonly nonce: number;
}

interface FocusState {
  enabled: boolean;
  hasOpened: boolean;
  activeLane: FocusSessionLane;
  hasExplicitLane: boolean;
  sidebarOpen: boolean;
  sidebarWidth: number;
  terminalOpen: boolean;
  terminalOpenByLane: Record<FocusSessionLane, boolean>;
  rightPaneTab: FocusRightPaneTab;
  rightPaneTabByLane: Record<FocusSessionLane, FocusRightPaneTab>;
  changesTarget: FocusChangesTarget | null;
  targetSessionId: string | null;
  conversationSessionId: string | null;
  split: number;
  enter: () => void;
  enterForProject: (root?: string | null, sessionId?: string | null) => void;
  enterForTerminal: (terminalSessionId?: string | null, sessionId?: string | null) => void;
  leave: () => void;
  setActiveLane: (lane: FocusSessionLane) => void;
  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setSidebarWidth: (width: number) => void;
  setTerminalOpen: (open: boolean) => void;
  setRightPaneOpen: (open: boolean) => void;
  setRightPaneTab: (tab: FocusRightPaneTab) => void;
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

const persistedLane = savedActiveLane();

/** Viewing another terminal in the companion pane never changes the active session's bound terminal. */
export const useFocusStore = create<FocusState>()((set, get) => ({
  enabled: false,
  hasOpened: false,
  activeLane: persistedLane ?? 'terminal',
  hasExplicitLane: persistedLane !== null,
  sidebarOpen: savedSidebarOpen(),
  sidebarWidth: savedSidebarWidth(),
  terminalOpen: (persistedLane ?? 'terminal') === 'terminal',
  terminalOpenByLane: { project: false, terminal: true },
  rightPaneTab: (persistedLane ?? 'terminal') === 'project' ? 'changes' : 'terminal',
  rightPaneTabByLane: { project: 'changes', terminal: 'terminal' },
  changesTarget: null,
  targetSessionId: null,
  conversationSessionId: null,
  split: savedSplit(),

  enter: () => {
    const terminal = useTerminalStore.getState();
    terminal.switchWorkspace('focus');
    const workspace = useTerminalStore.getState();
    const current = workspace.sessions.find((s) => s.sessionId === workspace.activeSessionId && s.status === 'connected');
    const currentSection = useAppStore.getState().activeSection;
    set((state) => {
      const targetStillLive = Boolean(
        state.targetSessionId
        && workspace.sessions.some((s) => s.sessionId === state.targetSessionId),
      );
      const nextLane: FocusSessionLane = state.hasExplicitLane
        ? state.activeLane
        : currentSection === 'terminal' && (current || targetStillLive)
          ? 'terminal'
          : 'project';
      return {
        enabled: true,
        hasOpened: true,
        activeLane: nextLane,
        terminalOpen: state.terminalOpenByLane[nextLane],
        rightPaneTab: state.rightPaneTabByLane[nextLane],
        targetSessionId: state.hasOpened && targetStillLive
          ? state.targetSessionId
          : current?.sessionId ?? null,
      };
    });
    useAppStore.getState().setActiveSection('terminal');
  },

  enterForProject: (root, sessionId) => {
    if (root !== undefined) {
      useWorkbenchWorkspaceStore.getState().setSelectedRoot(root);
    }
    const terminal = useTerminalStore.getState();
    if (terminal.workspace !== 'focus') {
      terminal.switchWorkspace('focus');
    }
    const current = get();
    const nextConversation = sessionId !== undefined ? sessionId : current.conversationSessionId;
    const nextTerminalOpen = current.terminalOpenByLane.project;
    const nextRightPaneTab = current.rightPaneTabByLane.project;
    if (current.activeLane !== 'project' || !current.hasExplicitLane) {
      persistFocusValue(ACTIVE_LANE_KEY, 'project');
    }
    if (
      !current.enabled
      || !current.hasOpened
      || current.activeLane !== 'project'
      || !current.hasExplicitLane
      || current.terminalOpen !== nextTerminalOpen
      || current.rightPaneTab !== nextRightPaneTab
      || current.conversationSessionId !== nextConversation
    ) {
      set((state) => ({
        enabled: true,
        hasOpened: true,
        activeLane: 'project',
        hasExplicitLane: true,
        terminalOpen: state.terminalOpenByLane.project,
        rightPaneTab: state.rightPaneTabByLane.project,
        ...(sessionId !== undefined ? { conversationSessionId: sessionId } : {}),
      }));
    }
    if (useAppStore.getState().activeSection !== 'terminal') {
      useAppStore.getState().setActiveSection('terminal');
    }
  },

  enterForTerminal: (terminalSessionId, sessionId) => {
    const terminal = useTerminalStore.getState();
    if (terminal.workspace !== 'focus') {
      terminal.switchWorkspace('focus');
    }
    const workspace = useTerminalStore.getState();
    const explicitOffline = terminalSessionId === null;
    const requested = typeof terminalSessionId === 'string' && terminalSessionId.length > 0
      ? workspace.sessions.find((s) => s.sessionId === terminalSessionId)
      : undefined;
    const currentTerminal = workspace.sessions.find((s) => s.sessionId === workspace.activeSessionId && s.status === 'connected');
    if (requested && workspace.activeSessionId !== requested.sessionId) {
      workspace.setActiveSession(requested.sessionId);
    }
    const prev = get();
    if (prev.activeLane !== 'terminal' || !prev.hasExplicitLane) {
      persistFocusValue(ACTIVE_LANE_KEY, 'terminal');
    }
    set((state) => {
      const targetStillLive = Boolean(
        state.targetSessionId
        && workspace.sessions.some((s) => s.sessionId === state.targetSessionId),
      );
      const nextTarget = explicitOffline
        ? null
        : requested?.sessionId
          ?? (state.hasOpened && targetStillLive ? state.targetSessionId : currentTerminal?.sessionId ?? null);
      const nextTerminalOpen = explicitOffline ? state.terminalOpen : true;
      const nextTerminalOpenByLane = explicitOffline
        ? state.terminalOpenByLane
        : { ...state.terminalOpenByLane, terminal: true };
      const nextRightPaneTab: FocusRightPaneTab = explicitOffline
        ? state.rightPaneTabByLane.terminal
        : 'terminal';
      const nextRightPaneTabByLane = explicitOffline
        ? state.rightPaneTabByLane
        : { ...state.rightPaneTabByLane, terminal: 'terminal' as const };
      const nextConversation = sessionId !== undefined ? sessionId : state.conversationSessionId;
      if (
        state.enabled
        && state.hasOpened
        && state.activeLane === 'terminal'
        && state.hasExplicitLane
        && state.terminalOpen === nextTerminalOpen
        && state.terminalOpenByLane.terminal === nextTerminalOpenByLane.terminal
        && state.rightPaneTab === nextRightPaneTab
        && state.rightPaneTabByLane.terminal === nextRightPaneTabByLane.terminal
        && state.targetSessionId === nextTarget
        && state.conversationSessionId === nextConversation
      ) {
        return state;
      }
      return {
        enabled: true,
        hasOpened: true,
        activeLane: 'terminal',
        hasExplicitLane: true,
        terminalOpen: nextTerminalOpen,
        terminalOpenByLane: nextTerminalOpenByLane,
        rightPaneTab: nextRightPaneTab,
        rightPaneTabByLane: nextRightPaneTabByLane,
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
    set({ enabled: false });
  },

  setActiveLane: (lane) => {
    persistFocusValue(ACTIVE_LANE_KEY, lane);
    set((state) => ({
      activeLane: lane,
      hasExplicitLane: true,
      terminalOpen: state.terminalOpenByLane[lane],
      rightPaneTab: state.rightPaneTabByLane[lane],
    }));
  },

  setSidebarOpen: (sidebarOpen) => {
    persistFocusValue(SIDEBAR_OPEN_KEY, String(sidebarOpen));
    set({ sidebarOpen });
  },

  toggleSidebar: () => {
    const next = !get().sidebarOpen;
    persistFocusValue(SIDEBAR_OPEN_KEY, String(next));
    set({ sidebarOpen: next });
  },

  setSidebarWidth: (value) => {
    if (!Number.isFinite(value)) return;
    const sidebarWidth = Math.round(Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, value)));
    persistFocusValue(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
    set({ sidebarWidth });
  },

  setTerminalOpen: (terminalOpen) => set((state) => ({
    terminalOpen,
    terminalOpenByLane: {
      ...state.terminalOpenByLane,
      [state.activeLane]: terminalOpen,
    },
    ...(terminalOpen ? {
      rightPaneTab: 'terminal' as const,
      rightPaneTabByLane: {
        ...state.rightPaneTabByLane,
        [state.activeLane]: 'terminal' as const,
      },
    } : {}),
  })),

  setRightPaneOpen: (open) => set((state) => ({
    terminalOpen: open,
    terminalOpenByLane: {
      ...state.terminalOpenByLane,
      [state.activeLane]: open,
    },
  })),

  setRightPaneTab: (tab) => set((state) => ({
    rightPaneTab: tab,
    rightPaneTabByLane: {
      ...state.rightPaneTabByLane,
      [state.activeLane]: tab,
    },
  })),

  openChangesPane: (target) => set((state) => ({
    terminalOpen: true,
    terminalOpenByLane: {
      ...state.terminalOpenByLane,
      [state.activeLane]: true,
    },
    rightPaneTab: 'changes',
    rightPaneTabByLane: {
      ...state.rightPaneTabByLane,
      [state.activeLane]: 'changes',
    },
    changesTarget: {
      sessionId: target?.sessionId !== undefined ? target.sessionId : state.conversationSessionId,
      turnKey: target?.turnKey ?? null,
      filePath: target?.filePath ?? null,
      nonce: (state.changesTarget?.nonce ?? 0) + 1,
    },
  })),

  clearChangesTarget: () => set({ changesTarget: null }),

  alignTargetForSession: (sessionId) => {
    const state = get();
    if (
      !state.enabled
      || !useTerminalStore.getState().sessions.some((s) => s.sessionId === sessionId)
    ) return false;
    persistFocusValue(ACTIVE_LANE_KEY, 'terminal');
    set((prev) => ({
      activeLane: 'terminal',
      hasExplicitLane: true,
      targetSessionId: sessionId,
      terminalOpen: true,
      terminalOpenByLane: { ...prev.terminalOpenByLane, terminal: true },
      rightPaneTab: 'terminal',
      rightPaneTabByLane: { ...prev.rightPaneTabByLane, terminal: 'terminal' },
    }));
    useTerminalStore.getState().setActiveSession(sessionId);
    return true;
  },

  setConversation: (conversationSessionId) => set({ conversationSessionId }),

  setSplit: (value) => {
    if (!Number.isFinite(value)) return;
    const split = Math.max(0.3, Math.min(0.75, value));
    set({ split });
    persistFocusValue(SPLIT_KEY, String(split));
  },
}));

onLocalStateHydrated(() => {
  const lane = savedActiveLane();
  useFocusStore.setState((state) => ({
    split: savedSplit(),
    sidebarOpen: savedSidebarOpen(),
    sidebarWidth: savedSidebarWidth(),
    ...(lane ? {
      activeLane: lane,
      hasExplicitLane: true,
      terminalOpen: state.terminalOpenByLane[lane],
      rightPaneTab: state.rightPaneTabByLane[lane],
    } : {}),
  }));
});

// 1. Follow the replacement of the selected connection, including while Focus
//    is hidden. The Agent controller/backend still enforce broker ancestry.
// 2. On an empty terminal-lane draft with no live bound terminal, adopt a newly
//    connected terminal so connecting from FocusNoTarget immediately unblocks input.
useTerminalStore.subscribe((state, previous) => {
  if (state.sessions === previous.sessions) return;
  const focus = useFocusStore.getState();
  const target = focus.targetSessionId;
  if (target && !state.sessions.some((session) => session.sessionId === target)) {
    const original = previous.sessions.find((session) => session.sessionId === target);
    if (original) {
      const replacement = state.sessions.find((session) => session.replacesSessionId === target
        && session.host === original.host && session.port === original.port
        && session.username === original.username && session.profileId === original.profileId);
      if (replacement) {
        useFocusStore.setState({ targetSessionId: replacement.sessionId });
        return;
      }
    }
  }
  if (focus.enabled && focus.activeLane === 'terminal' && !focus.conversationSessionId) {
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
        useFocusStore.setState({ targetSessionId: newlyConnected.sessionId });
      }
    }
  }
});
