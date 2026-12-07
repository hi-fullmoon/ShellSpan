import { create } from 'zustand';
import { useTerminalStore } from './terminalStore';
import { useAppStore } from './appStore';
import { onLocalStateHydrated, readLocalState, saveLocalState } from '@/lib/preferences/local-state';

const SPLIT_KEY = 'shellspan.focus.split';
function savedSplit(): number {
  try {
    const value = Number(readLocalState(SPLIT_KEY));
    return Number.isFinite(value) && value >= 0.3 && value <= 0.75 ? value : 0.6;
  } catch { return 0.6; }
}

interface FocusState {
  enabled: boolean;
  hasOpened: boolean;
  terminalOpen: boolean;
  targetSessionId: string | null;
  conversationSessionId: string | null;
  busy: boolean;
  split: number;
  enter: () => void;
  leave: () => void;
  setTerminalOpen: (open: boolean) => void;
  setTarget: (sessionId: string) => boolean;
  alignTargetForSession: (sessionId: string) => boolean;
  setBusy: (busy: boolean) => void;
  setConversation: (sessionId: string | null) => void;
  setSplit: (split: number) => void;
}

/** Viewing another terminal never changes the explicit Agent target. */
export const useFocusStore = create<FocusState>()((set, get) => ({
  enabled: false,
  hasOpened: false,
  terminalOpen: true,
  targetSessionId: null,
  conversationSessionId: null,
  busy: false,
  split: savedSplit(),
  enter: () => {
    const terminal = useTerminalStore.getState();
    terminal.switchWorkspace('focus');
    const workspace = useTerminalStore.getState();
    const current = workspace.sessions.find(s => s.sessionId === workspace.activeSessionId && s.status === 'connected');
    set(state => {
      const targetStillLive = Boolean(
        state.targetSessionId
        && workspace.sessions.some(s => s.sessionId === state.targetSessionId),
      );
      return {
        enabled: true,
        hasOpened: true,
        targetSessionId: state.hasOpened && targetStillLive
          ? state.targetSessionId
          : current?.sessionId ?? null,
      };
    });
    useAppStore.getState().setActiveSection('terminal');
  },
  leave: () => {
    useTerminalStore.getState().switchWorkspace('terminal');
    set({ enabled: false });
  },
  setTerminalOpen: (terminalOpen) => set({ terminalOpen }),
  setTarget: (sessionId) => {
    const state = get();
    if (!state.enabled || state.busy
      || !useTerminalStore.getState().sessions.some(s => s.sessionId === sessionId && s.status === 'connected')) return false;
    set({ targetSessionId: sessionId, terminalOpen: true });
    useTerminalStore.getState().setActiveSession(sessionId);
    return true;
  },
  alignTargetForSession: (sessionId) => {
    const state = get();
    if (!state.enabled
      || !useTerminalStore.getState().sessions.some(s => s.sessionId === sessionId)) return false;
    set({ targetSessionId: sessionId, terminalOpen: true });
    useTerminalStore.getState().setActiveSession(sessionId);
    return true;
  },
  setBusy: (busy) => set({ busy }),
  setConversation: (conversationSessionId) => set({ conversationSessionId }),
  setSplit: (value) => {
    if (!Number.isFinite(value)) return;
    const split = Math.max(0.3, Math.min(0.75, value));
    set({ split });
    saveLocalState(SPLIT_KEY, String(split));
  },
}));

onLocalStateHydrated(() => useFocusStore.setState({ split: savedSplit() }));

// Follow the replacement of the selected connection, including while Focus
// is hidden or its Agent is busy. This updates the UI target only; the Agent
// controller/backend still enforce broker ancestry and settled execution.
useTerminalStore.subscribe((state, previous) => {
  const target = useFocusStore.getState().targetSessionId;
  if (!target || state.sessions === previous.sessions
    || state.sessions.some(session => session.sessionId === target)) return;
  const original = previous.sessions.find(session => session.sessionId === target);
  if (!original) return;
  const replacement = state.sessions.find(session => session.replacesSessionId === target
    && session.host === original.host && session.port === original.port
    && session.username === original.username && session.profileId === original.profileId);
  if (replacement) useFocusStore.setState({ targetSessionId: replacement.sessionId });
});
