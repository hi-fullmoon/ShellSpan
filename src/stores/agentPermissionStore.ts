import { create } from 'zustand';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { remoteGlibcMismatch, windowsPowerShell7Unavailable } from '@/lib/terminal/terminal-surface-semantics';
import type { AgentExecutionSurface } from '@/types/agent-session';
import {
  AGENT_PERMISSION_MODES,
  type AgentPermissionMode,
  type AgentApprovalTarget,
} from '@/types/agent-approval';

export interface AgentPermissionBinding {
  readonly mode: AgentPermissionMode;
  readonly target: Readonly<AgentApprovalTarget>;
}

interface TerminalConversationSurface {
  readonly agentSessionId: string;
  readonly surface: AgentExecutionSurface;
}

type AgentApprovalLoginIdentity = Readonly<Omit<AgentApprovalTarget, 'sessionId'>>;

interface TerminalAgentPreference {
  mode: AgentPermissionMode;
  modeExplicit?: boolean;
  reconnectElevatedTarget?: AgentApprovalLoginIdentity;
  restoreElevationOnConnect?: boolean;
  surface: AgentExecutionSurface;
  surfaceExplicit?: boolean;
  reconnectingSurface?: AgentExecutionSurface;
}

interface AgentPermissionState {
  readonly preferences: Readonly<Partial<Record<string, TerminalAgentPreference>>>;
  getExecutionSurface: (sessionId: string) => AgentExecutionSurface;
  setExecutionSurface: (sessionId: string, surface: AgentExecutionSurface, options?: { readonly persistDefault?: boolean }) => void;
  readonly conversationSurfaces: Readonly<Partial<Record<string, TerminalConversationSurface>>>;
  setConversationSurface: (sessionId: string, selection?: TerminalConversationSurface) => void;
  readonly bindings: Readonly<Record<string, AgentPermissionBinding>>;
  getMode: (sessionId: string) => AgentPermissionMode;
  getBinding: (sessionId: string) => AgentPermissionBinding | undefined;
  setMode: (sessionId: string, mode: AgentPermissionMode | unknown) => boolean;
  applyDefaultMode: (mode: AgentPermissionMode) => void;
  resetSession: (sessionId: string) => void;
  resetAll: () => void;
}

function targetFromSession(session: TerminalSession): Readonly<AgentApprovalTarget> {
  return Object.freeze({
    kind: session.host === 'local' && session.port === 0 ? 'local' : 'remote',
    sessionId: session.sessionId,
    ...(session.profileId ? { profileId: session.profileId } : {}),
    host: session.host,
    port: session.port,
    username: session.username,
  });
}

function loginIdentityFromTarget(target: AgentApprovalTarget): AgentApprovalLoginIdentity {
  return Object.freeze({
    kind: target.kind,
    ...(target.profileId ? { profileId: target.profileId } : {}),
    host: target.host,
    port: target.port,
    username: target.username,
  });
}

function loginIdentityFromSession(session: TerminalSession): AgentApprovalLoginIdentity {
  return loginIdentityFromTarget(targetFromSession(session));
}

function sameLoginIdentity(
  identity: AgentApprovalLoginIdentity,
  session: TerminalSession | undefined,
): boolean {
  if (!session) return false;
  const live = loginIdentityFromSession(session);
  return live.kind === identity.kind
    && live.profileId === identity.profileId
    && live.host === identity.host
    && live.port === identity.port
    && live.username === identity.username;
}

function sameTarget(
  target: AgentApprovalTarget,
  session: TerminalSession | undefined,
): boolean {
  if (!session || session.status !== 'connected') return false;
  const live = targetFromSession(session);
  return live.kind === target.kind
    && live.sessionId === target.sessionId
    && live.profileId === target.profileId
    && live.host === target.host
    && live.port === target.port
    && live.username === target.username;
}

function findLiveSession(sessionId: string): TerminalSession | undefined {
  return useTerminalStore.getState().sessions.find(
    (session) => session.sessionId === sessionId,
  );
}

export const useAgentPermissionStore = create<AgentPermissionState>()((set, get) => ({
  preferences: {},
  getExecutionSurface: (sessionId) => get().preferences[sessionId]?.surface
    ?? useAiSettingsStore.getState().agentExecutionSurface,
  setExecutionSurface: (sessionId, surface, options) => {
    const preference = get().preferences[sessionId];
    if (!preference && !findLiveSession(sessionId)) return;
    const defaultMode = useAiSettingsStore.getState().agentPermissionMode;
    const base = preference ?? {
      mode: defaultMode,
      surface,
    };
    set((state) => ({
      preferences: {
        ...state.preferences,
        [sessionId]: { ...base, surface, surfaceExplicit: true },
      },
    }));
    if (options?.persistDefault !== false) {
      useAiSettingsStore.getState().setAgentExecutionSurface(surface);
    }
  },
  conversationSurfaces: {},
  setConversationSurface: (sessionId, selection) => {
    if (!findLiveSession(sessionId)) return;
    set((state) => {
      const previous = state.conversationSurfaces[sessionId];
      if (previous?.agentSessionId === selection?.agentSessionId && previous?.surface === selection?.surface) return state;
      const conversationSurfaces = { ...state.conversationSurfaces };
      if (selection) conversationSurfaces[sessionId] = selection;
      else delete conversationSurfaces[sessionId];
      return { conversationSurfaces };
    });
  },
  bindings: {},
  getMode: (sessionId) => {
    const live = findLiveSession(sessionId);
    if (live?.status !== 'connected') return 'autoApproveReadOnly';
    const binding = get().bindings[sessionId];
    if (binding?.mode === 'fullAccess' && sameTarget(binding.target, live)) {
      return 'fullAccess';
    }
    const fallback = get().preferences[sessionId]?.mode ?? useAiSettingsStore.getState().agentPermissionMode;
    return fallback;
  },
  getBinding: (sessionId) => {
    const binding = get().bindings[sessionId];
    return binding && sameTarget(binding.target, findLiveSession(sessionId))
      ? binding
      : undefined;
  },
  setMode: (sessionId, mode) => {
    const session = findLiveSession(sessionId);
    if (
      !session
      || session.status !== 'connected'
      || !AGENT_PERMISSION_MODES.some((candidate) => candidate === mode)
    ) {
      set((state) => {
        if (!(sessionId in state.bindings)) return state;
        const { [sessionId]: _removed, ...bindings } = state.bindings;
        return { bindings };
      });
      return false;
    }
    const target = targetFromSession(session);
    const isFullAccess = mode === 'fullAccess';
    const defaultMode = useAiSettingsStore.getState().agentPermissionMode;
    set((state) => {
      const existing = state.preferences[sessionId];
      // Keep session-only fullAccess elevation out of preferences.mode so losing
      // the target binding (disconnect or target identity change) drops back cleanly.
      const nextPrefMode = isFullAccess
        ? (existing?.mode ?? defaultMode)
        : (mode as AgentPermissionMode);
      return {
        preferences: {
          ...state.preferences,
          [sessionId]: {
            ...existing,
            mode: nextPrefMode,
            ...(isFullAccess
              ? {
                reconnectElevatedTarget: loginIdentityFromTarget(target),
                restoreElevationOnConnect: undefined,
              }
              : {
                modeExplicit: true,
                reconnectElevatedTarget: undefined,
                restoreElevationOnConnect: undefined,
              }),
            surface: get().getExecutionSurface(sessionId),
          },
        },
        bindings: {
          ...state.bindings,
          [sessionId]: Object.freeze({ mode: mode as AgentPermissionMode, target }),
        },
      };
    });
    return true;
  },
  applyDefaultMode: (mode) => set((state) => {
    let changed = false;
    const nextPreferences: Record<string, TerminalAgentPreference> = {};
    for (const [sessionId, preference] of Object.entries(state.preferences)) {
      if (!preference) continue;
      if (!preference.modeExplicit && preference.mode !== mode) {
        nextPreferences[sessionId] = { ...preference, mode };
        changed = true;
      } else {
        nextPreferences[sessionId] = preference;
      }
    }
    return changed ? { preferences: nextPreferences } : state;
  }),
  resetSession: (sessionId) => set((state) => {
    const existingPref = state.preferences[sessionId];
    const hasElevation = Boolean(existingPref?.reconnectElevatedTarget || existingPref?.restoreElevationOnConnect);
    if (!(sessionId in state.bindings) && !hasElevation) return state;
    const { [sessionId]: _removed, ...bindings } = state.bindings;
    return {
      bindings,
      ...(hasElevation && existingPref
        ? {
          preferences: {
            ...state.preferences,
            [sessionId]: {
              ...existingPref,
              reconnectElevatedTarget: undefined,
              restoreElevationOnConnect: undefined,
            },
          },
        }
        : {}),
    };
  }),
  resetAll: () => set((state) => {
    const nextPreferences: Record<string, TerminalAgentPreference> = {};
    let preferencesChanged = false;
    for (const [sessionId, preference] of Object.entries(state.preferences)) {
      if (!preference) continue;
      if (preference.reconnectElevatedTarget || preference.restoreElevationOnConnect) {
        preferencesChanged = true;
        nextPreferences[sessionId] = {
          ...preference,
          reconnectElevatedTarget: undefined,
          restoreElevationOnConnect: undefined,
        };
      } else {
        nextPreferences[sessionId] = preference;
      }
    }
    return {
      bindings: {},
      ...(preferencesChanged ? { preferences: nextPreferences } : {}),
    };
  }),
}));

// Target bindings remain connection-scoped, while same-login in-place reconnects
// carry forward the user's explicit terminal permission choice once reconnected.
const unsubscribeTerminalStore = useTerminalStore.subscribe((terminalState, previous) => {
  if (terminalState.sessions === previous.sessions) return;
  const permissionState = useAgentPermissionStore.getState();
  const defaults = useAiSettingsStore.getState();
  const nextPreferences: Record<string, TerminalAgentPreference> = {};
  let preferencesChanged = Object.keys(permissionState.preferences).length !== terminalState.sessions.length;
  for (const session of terminalState.sessions) {
    const current = permissionState.preferences[session.sessionId];
    if (current) {
      if (current.reconnectElevatedTarget && !sameLoginIdentity(current.reconnectElevatedTarget, session)) {
        preferencesChanged = true;
        nextPreferences[session.sessionId] = {
          ...current,
          reconnectElevatedTarget: undefined,
          restoreElevationOnConnect: undefined,
        };
      } else {
        nextPreferences[session.sessionId] = current;
      }
      continue;
    }
    preferencesChanged = true;
    const predecessorId = session.replacesSessionId;
    const predecessor = predecessorId ? previous.sessions.find(item => item.sessionId === predecessorId) : undefined;
    const previousPreference = predecessor ? permissionState.preferences[predecessor.sessionId] : undefined;
    const sameIdentityPredecessor = Boolean(
      predecessor && sameLoginIdentity(loginIdentityFromSession(predecessor), session),
    );
    const inheritedElevation = sameIdentityPredecessor
      && previousPreference?.reconnectElevatedTarget
      && sameLoginIdentity(previousPreference.reconnectElevatedTarget, session)
      ? previousPreference.reconnectElevatedTarget
      : undefined;
    // Keep the last mode during same-identity in-place reconnect. The replacement still
    // needs its own connected target binding and backend validation once connected.
    const reconnectingSurface = session.reconnecting && predecessor
      ? permissionState.conversationSurfaces[predecessor.sessionId]?.surface
        ?? (remoteGlibcMismatch(predecessor.integrationReason) || windowsPowerShell7Unavailable(predecessor.integrationReason)
          ? 'direct' : previousPreference?.reconnectingSurface)
      : undefined;
    nextPreferences[session.sessionId] = {
      mode: sameIdentityPredecessor && previousPreference?.modeExplicit
        ? previousPreference.mode
        : defaults.agentPermissionMode,
      ...(sameIdentityPredecessor && previousPreference?.modeExplicit ? { modeExplicit: true } : {}),
      ...(inheritedElevation
        ? { reconnectElevatedTarget: inheritedElevation, restoreElevationOnConnect: true }
        : {}),
      surface: previousPreference?.surface ?? defaults.agentExecutionSurface,
      ...(previousPreference?.surfaceExplicit ? { surfaceExplicit: true } : {}),
      reconnectingSurface,
    };
  }
  const nextConversationSurfaces: Record<string, TerminalConversationSurface | undefined> = {};
  let surfacesChanged = false;
  for (const [sessionId, surface] of Object.entries(permissionState.conversationSurfaces)) {
    if (Object.prototype.hasOwnProperty.call(nextPreferences, sessionId)) {
      nextConversationSurfaces[sessionId] = surface;
    } else {
      surfacesChanged = true;
    }
  }
  const nextBindings: Record<string, AgentPermissionBinding> = {};
  let bindingsChanged = false;
  for (const [sessionId, binding] of Object.entries(permissionState.bindings)) {
    const session = terminalState.sessions.find((item) => item.sessionId === sessionId);
    if (sameTarget(binding.target, session)) {
      nextBindings[sessionId] = binding;
    } else {
      bindingsChanged = true;
    }
  }
  for (const session of terminalState.sessions) {
    if (session.status !== 'connected') continue;
    const preference = nextPreferences[session.sessionId];
    if (!preference?.restoreElevationOnConnect) continue;
    preferencesChanged = true;
    nextPreferences[session.sessionId] = {
      ...preference,
      restoreElevationOnConnect: undefined,
    };
    if (
      preference.reconnectElevatedTarget
      && sameLoginIdentity(preference.reconnectElevatedTarget, session)
      && !nextBindings[session.sessionId]
    ) {
      nextBindings[session.sessionId] = Object.freeze({
        mode: 'fullAccess',
        target: targetFromSession(session),
      });
      bindingsChanged = true;
    }
  }
  if (!preferencesChanged && !surfacesChanged && !bindingsChanged) return;
  useAgentPermissionStore.setState({
    ...(preferencesChanged ? { preferences: nextPreferences } : {}),
    ...(surfacesChanged ? { conversationSurfaces: nextConversationSurfaces } : {}),
    ...(bindingsChanged ? { bindings: nextBindings } : {}),
  });
});

const unsubscribeSettingsHydration = useAiSettingsStore.subscribe(
  (state) => state.initialized,
  (initialized, previous) => {
    if (initialized && !previous) {
      useAgentPermissionStore.getState().applyDefaultMode(
        useAiSettingsStore.getState().agentPermissionMode,
      );
    }
  },
);

import.meta.hot?.dispose(() => {
  unsubscribeTerminalStore();
  unsubscribeSettingsHydration();
});
