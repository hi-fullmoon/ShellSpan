import { create } from 'zustand';
import { getTerminalGroups, pruneEmptyTerminalGroups, replaceTerminalSessionId, type TerminalLayoutNode, type TerminalSplitState } from '@/components/terminal/terminal-split';
import type {
  ClosedEvent,
  LocalTerminalProfile,
  SessionStatus,
  SessionSummary,
  SessionPtyInfo,
  StatusEvent,
  TerminalBrokerIntegrationState,
  TerminalIntegrationStateEvent,
} from '@/types';
import { generateId } from '@/lib/utils';
import { useAppStore } from './appStore';
import { useProfileStore } from './profileStore';
import { cleanTerminalTitle, formatTabTitle, resolveTabTitleValues } from '@/lib/terminal/tab-title';
import type { TerminalRecordingStatus } from '@/lib/ipc/tauri';
import type { DetectedRemotePort } from '@/lib/terminal/detected-remote-ports';
import { agentTerminalLeaseState } from '@/components/terminal/agent-terminal-lease-state';

export interface TerminalUncertainCommand {
  agentSessionId: string;
  operationId: string;
  startObserved: boolean;
}

export interface TerminalSession {
  sessionId: string;
  restoreDisplay?: true;
  /** Ephemeral broker identity; deliberately excluded from TerminalWorkspaceSession. */
  terminalSessionId?: string;
  terminalGeneration?: number;
  /** Live backend metadata; excluded from persisted workspaces. */
  ptyInfo?: SessionPtyInfo;
  integrationState?: TerminalBrokerIntegrationState;
  integrationReason?: string;
  integrationStateRevision?: number;
  promptReady?: boolean;
  promptReadyRevision?: number;
  foregroundHandoffActive?: boolean;
  vimAttached?: boolean;
  vimEditor?: 'vim' | 'neovim';
  credentialPromptActive?: boolean;
  nativeRecoveryRequired?: boolean;
  uncertainCommand?: TerminalUncertainCommand;
  currentDirectory?: string;
  oscTitle?: string;
  readOnly?: boolean;
  recording?: TerminalRecordingStatus;
  unreadCommand?: 'completed' | 'failed';
  title: string;
  baseTitle?: string;
  manualTitle?: string;
  titleIndex?: number;
  host: string;
  port: number;
  username: string;
  sshRouteKey?: string;
  status: SessionStatus;
  statusMessage?: string;
  closed?: ClosedEvent;
  profileId?: string;
  persistentSessionName?: string;
  localProfile?: LocalTerminalProfile;
  pinned?: boolean;
  color?: string;
  reconnecting?: boolean;
  pendingConnection?: boolean;
  /** Ephemeral marker for a workspace-restored session awaiting its first connection in this process. */
  restoredFromWorkspace?: true;
  /** Ephemeral marker for a workspace-restored local terminal awaiting first visible start. */
  pendingLocalRestore?: true;
  /** Ephemeral predecessor used to keep split layout stable while a connection id changes. */
  replacesSessionId?: string;
  /** Bounded, in-memory reconnect ancestry; never used as backend authorization. */
  replacedSessionIds?: readonly string[];
  /** Ancestry confirmed by consecutive broker generations in this process. */
  brokerReplacedSessionIds?: readonly string[];
}

export interface PendingTerminalConnection {
  title: string;
  host: string;
  port: number;
  username: string;
  profileId?: string;
  persistentSessionName?: string;
  insertAfterId?: string;
  pinned?: boolean;
  color?: string;
}

export type TerminalWorkspaceSession = Pick<
  TerminalSession,
  'sessionId' | 'title' | 'baseTitle' | 'manualTitle' | 'titleIndex' | 'host' | 'port' | 'username' | 'profileId' | 'localProfile' | 'currentDirectory' | 'pinned' | 'color' | 'readOnly'
>;

const sortSessions = (sessions: TerminalSession[]): TerminalSession[] => {
  const pinned = sessions.filter((session) => session.pinned);
  const unpinned = sessions.filter((session) => !session.pinned);
  return [...pinned, ...unpinned];
};

const brokerIdentity = (
  summary: SessionSummary,
): Pick<TerminalSession, 'terminalSessionId' | 'terminalGeneration'> | Record<string, never> => {
  const terminalSessionId = summary.terminalSessionId;
  const terminalGeneration = summary.terminalGeneration;
  return terminalSessionId && terminalGeneration
    ? { terminalSessionId, terminalGeneration }
    : {};
};

export type TerminalWorkspace = 'terminal' | 'agentWorkspace';

interface WorkspaceView {
  activeSessionId: string | null;
  order: string[];
  split: TerminalSplitState | null;
  focusedSlot: string;
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function layoutsEqual(left: TerminalLayoutNode | null, right: TerminalLayoutNode | null): boolean {
  if (left === right) return true;
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.kind === 'group' && right.kind === 'group') {
    return left.id === right.id
      && left.activeSessionId === right.activeSessionId
      && arraysEqual(left.sessionIds, right.sessionIds);
  }
  if (left.kind === 'split' && right.kind === 'split') {
    return left.orientation === right.orientation
      && left.split === right.split
      && layoutsEqual(left.first, right.first)
      && layoutsEqual(left.second, right.second);
  }
  return false;
}

function reconcileWorkspace(view: WorkspaceView, sessions: TerminalSession[]): WorkspaceView {
  const available = new Set(sessions.map(session => session.sessionId));
  const replacements = new Map<string, string>();
  for (const session of sessions) {
    if (session.replacesSessionId) {
      replacements.set(session.replacesSessionId, session.sessionId);
    }
    if (session.replacedSessionIds) {
      for (const prior of session.replacedSessionIds) {
        replacements.set(prior, session.sessionId);
      }
    }
  }
  const resolve = (id: string): string => replacements.get(id) ?? id;
  const order = [...new Set([...view.order.map(resolve).filter(id => available.has(id)), ...available])];
  const selected = view.activeSessionId ? resolve(view.activeSessionId) : null;
  const activeSessionId = selected && available.has(selected) ? selected : order[0] ?? null;
  let layout: TerminalLayoutNode | null = view.split;
  for (const [before, after] of replacements) {
    if (layout) layout = replaceTerminalSessionId(layout, before, after);
  }
  const prune = (node: TerminalLayoutNode): TerminalLayoutNode => node.kind === 'split'
    ? { ...node, first: prune(node.first), second: prune(node.second) }
    : { ...node, sessionIds: node.sessionIds.filter(id => available.has(id)),
      activeSessionId: available.has(node.activeSessionId) ? node.activeSessionId
        : node.sessionIds.find(id => available.has(id)) ?? '' };
  layout = layout ? pruneEmptyTerminalGroups(prune(layout)) : null;
  if (layout) {
    const groups = getTerminalGroups(layout);
    const assigned = new Set(groups.flatMap(group => group.sessionIds));
    const group = groups.find(item => item.id === view.focusedSlot) ?? groups[0];
    // New shared connections become available without replacing the workspace's selection.
    const unassigned = order.filter(id => !assigned.has(id));
    if (unassigned.length > 0) {
      group.sessionIds = [...group.sessionIds, ...unassigned];
    }
  }
  const split = layout?.kind === 'split' ? layout : null;
  const focusedSlot = split && getTerminalGroups(split).some(group => group.id === view.focusedSlot)
    ? view.focusedSlot : split ? getTerminalGroups(split)[0].id : 'first';
  if (
    activeSessionId === view.activeSessionId
    && focusedSlot === view.focusedSlot
    && arraysEqual(order, view.order)
    && layoutsEqual(split, view.split)
  ) {
    return view;
  }
  return { activeSessionId, order, split, focusedSlot };
}

interface TerminalState {
  sessions: TerminalSession[];
  activeSessionId: string | null;
  workspace: TerminalWorkspace;
  workspaceViews: Partial<Record<TerminalWorkspace, WorkspaceView>>;
  workspaceSplit: TerminalSplitState | null;
  workspaceFocusedSlot: string;
  zoomedGroupSlot: string | null;
  toggleWorkspaceZoom: (slot: string) => void;
  switchWorkspace: (workspace: TerminalWorkspace) => void;
  setWorkspaceSplit: (update: TerminalSplitState | null | ((current: TerminalSplitState | null) => TerminalSplitState | null)) => void;
  setWorkspaceFocusedSlot: (slot: string) => void;
  restoredLayout: TerminalLayoutNode | null;
  beginConnectionAttempt: (
    pending: PendingTerminalConnection,
    attemptId?: string,
  ) => string;
  resolveConnectionAttempt: (
    attemptId: string,
    summary: SessionSummary,
    profileId?: string,
  ) => void;
  endConnectionAttempt: (attemptId: string) => void;
  addSession: (
    summary: SessionSummary,
    profileId?: string,
    options?: {
      insertAfterId?: string;
      pinned?: boolean;
      color?: string;
      replacesSessionId?: string;
    },
  ) => void;
  addRestoredSessions: (
    sessions: TerminalWorkspaceSession[],
    layout?: TerminalLayoutNode | null,
  ) => void;
  removeSession: (sessionId: string) => void;
  reconnectSession: (
    oldSessionId: string,
    summary: SessionSummary,
    profileId?: string,
  ) => void;
  setReconnecting: (sessionId: string, reconnecting: boolean) => void;
  reorderSessions: (activeId: string, insertIndex: number) => void;
  setActiveSession: (sessionId: string | null) => void;
  setRestoredLayout: (layout: TerminalLayoutNode | null) => void;
  clearRestoredLayout: () => void;
  setStatus: (sessionId: string, event: StatusEvent) => void;
  setClosed: (sessionId: string, event: ClosedEvent) => void;
  setIntegrationState: (event: TerminalIntegrationStateEvent) => void;
  updateTitle: (sessionId: string, title: string) => void;
  updateBaseTitle: (sessionId: string, baseTitle: string) => void;
  setOscTitle: (sessionId: string, title: string) => void;
  toggleReadOnly: (sessionId: string) => void;
  setRecording: (sessionId: string, recording?: TerminalRecordingStatus) => void;
  setUnreadCommand: (sessionId: string, unreadCommand?: TerminalSession['unreadCommand']) => void;
  resetTitle: (sessionId: string) => void;
  togglePin: (sessionId: string) => void;
  setTabColor: (sessionId: string, color?: string) => void;
  detectedPortsBySession: Record<string, DetectedRemotePort[]>;
  dismissedPortsBySession: Record<string, number[]>;
  helperPortBaselineBySession: Record<string, number[]>;
  addDetectedRemotePort: (sessionId: string, detected: DetectedRemotePort) => boolean;
  syncRemoteHelperPorts: (sessionId: string, ports: DetectedRemotePort[]) => DetectedRemotePort[];
  dismissDetectedRemotePort: (sessionId: string, port: number) => void;
}

function pickNextActiveSessionId(
  state: Pick<TerminalState, 'activeSessionId' | 'workspaceSplit'>,
  removedSessionId: string,
  remainingSessions: readonly TerminalSession[],
): string | null {
  if (state.activeSessionId !== removedSessionId) {
    return state.activeSessionId;
  }
  if (state.workspaceSplit) {
    const groups = getTerminalGroups(state.workspaceSplit);
    const group = groups.find((candidate) => candidate.sessionIds.includes(removedSessionId));
    if (group) {
      const remainingIds = new Set(remainingSessions.map((session) => session.sessionId));
      const removedIndex = group.sessionIds.indexOf(removedSessionId);
      const groupRemaining = group.sessionIds.filter(
        (id) => id !== removedSessionId && remainingIds.has(id),
      );
      if (groupRemaining.length > 0) {
        return groupRemaining[Math.min(removedIndex, groupRemaining.length - 1)];
      }
      const fallbackGroup = groups.find(
        (candidate) => candidate.id !== group.id && candidate.sessionIds.some((id) => remainingIds.has(id)),
      );
      if (fallbackGroup) {
        if (remainingIds.has(fallbackGroup.activeSessionId)) {
          return fallbackGroup.activeSessionId;
        }
        const firstRemaining = fallbackGroup.sessionIds.find((id) => remainingIds.has(id));
        if (firstRemaining) return firstRemaining;
      }
    }
  }
  return remainingSessions[remainingSessions.length - 1]?.sessionId ?? null;
}

export const useTerminalStore = create<TerminalState>()((set) => ({
  sessions: [],
  activeSessionId: null,
  workspace: 'terminal',
  workspaceViews: {},
  workspaceSplit: null,
  workspaceFocusedSlot: 'first',
  zoomedGroupSlot: null,
  toggleWorkspaceZoom: (slot) => set(state => ({
    zoomedGroupSlot: state.zoomedGroupSlot !== slot && state.workspaceSplit
      && getTerminalGroups(state.workspaceSplit).some(group => group.id === slot) ? slot : null,
  })),
  switchWorkspace: (workspace) => set(state => {
    if (state.workspace === workspace) return state;
    const current: WorkspaceView = { activeSessionId: state.activeSessionId,
      order: state.sessions.map(session => session.sessionId), split: state.workspaceSplit,
      focusedSlot: state.workspaceFocusedSlot };
    const next = reconcileWorkspace(state.workspaceViews[workspace] ?? {
      activeSessionId: state.activeSessionId, order: current.order, split: null, focusedSlot: 'first',
    }, state.sessions);
    const byId = new Map(state.sessions.map(session => [session.sessionId, session]));
    return { workspace, workspaceViews: { ...state.workspaceViews, [state.workspace]: current },
      sessions: sortSessions(next.order.map(id => byId.get(id)!)), activeSessionId: next.activeSessionId,
      workspaceSplit: next.split, workspaceFocusedSlot: next.focusedSlot, zoomedGroupSlot: null };
  }),
  setWorkspaceSplit: (update) => set(state => {
    const workspaceSplit = typeof update === 'function' ? update(state.workspaceSplit) : update;
    const zoomedGroupSlot = state.zoomedGroupSlot && workspaceSplit
      && getTerminalGroups(workspaceSplit).some(group => group.id === state.zoomedGroupSlot)
      ? state.zoomedGroupSlot : null;
    if (workspaceSplit === state.workspaceSplit && zoomedGroupSlot === state.zoomedGroupSlot) {
      return state;
    }
    return { workspaceSplit, zoomedGroupSlot };
  }),
  setWorkspaceFocusedSlot: (workspaceFocusedSlot) => set(state => {
    const zoomedGroupSlot = state.zoomedGroupSlot === workspaceFocusedSlot ? state.zoomedGroupSlot : null;
    if (workspaceFocusedSlot === state.workspaceFocusedSlot && zoomedGroupSlot === state.zoomedGroupSlot) {
      return state;
    }
    return { workspaceFocusedSlot, zoomedGroupSlot };
  }),
  restoredLayout: null,
  detectedPortsBySession: {},
  dismissedPortsBySession: {},
  helperPortBaselineBySession: {},
  addDetectedRemotePort: (sessionId, detected) => {
    let added = false;
    set((state) => {
      const dismissed = state.dismissedPortsBySession[sessionId];
      if (dismissed?.includes(detected.port)) return state;
      const existing = state.detectedPortsBySession[sessionId] ?? [];
      const existingIdx = existing.findIndex((item) => item.port === detected.port);
      if (existingIdx !== -1) {
        const current = existing[existingIdx];
        const nextProcessName = detected.processName ?? current.processName;
        const promotedFromBaseline = current.isBaseline === true && detected.isBaseline === false;
        if (!promotedFromBaseline && nextProcessName === current.processName) {
          return state;
        }
        added = promotedFromBaseline;
        const updated = existing.slice();
        updated[existingIdx] = {
          ...current,
          processName: nextProcessName,
          source: detected.source ?? current.source,
          isBaseline: promotedFromBaseline ? false : current.isBaseline,
        };
        return {
          detectedPortsBySession: {
            ...state.detectedPortsBySession,
            [sessionId]: updated,
          },
        };
      }
      added = true;
      return {
        detectedPortsBySession: {
          ...state.detectedPortsBySession,
          [sessionId]: [...existing.slice(-23), detected],
        },
      };
    });
    return added;
  },
  syncRemoteHelperPorts: (sessionId, ports) => {
    let newlyAppeared: DetectedRemotePort[] = [];
    set((state) => {
      const hasBaseline = Object.prototype.hasOwnProperty.call(
        state.helperPortBaselineBySession,
        sessionId,
      );
      const existing = state.detectedPortsBySession[sessionId] ?? [];
      const dismissed = state.dismissedPortsBySession[sessionId] ?? [];
      const incomingByPort = new Map<number, DetectedRemotePort>();
      for (const entry of ports) {
        if (!incomingByPort.has(entry.port)) {
          incomingByPort.set(entry.port, entry);
        }
      }

      if (!hasBaseline) {
        const baselinePorts = [...incomingByPort.keys()];
        const merged: DetectedRemotePort[] = existing.map((item) => {
          const match = incomingByPort.get(item.port);
          return match && match.processName && match.processName !== item.processName
            ? { ...item, processName: match.processName }
            : item;
        });
        const existingPorts = new Set(merged.map((item) => item.port));
        for (const entry of incomingByPort.values()) {
          if (existingPorts.has(entry.port) || dismissed.includes(entry.port)) continue;
          merged.push({
            ...entry,
            source: 'helper',
            isBaseline: true,
          });
        }
        return {
          helperPortBaselineBySession: {
            ...state.helperPortBaselineBySession,
            [sessionId]: baselinePorts,
          },
          detectedPortsBySession: {
            ...state.detectedPortsBySession,
            [sessionId]: merged.slice(-24),
          },
        };
      }

      const baselineSet = new Set(state.helperPortBaselineBySession[sessionId] ?? []);
      const existingByPort = new Map(existing.map((item) => [item.port, item]));
      const nextList: DetectedRemotePort[] = [];

      for (const item of existing) {
        const match = incomingByPort.get(item.port);
        if (match) {
          nextList.push({
            ...item,
            processName: match.processName ?? item.processName,
          });
        } else if (item.source !== 'helper') {
          nextList.push(item);
        }
      }

      const added: DetectedRemotePort[] = [];
      for (const entry of incomingByPort.values()) {
        if (existingByPort.has(entry.port) || dismissed.includes(entry.port)) continue;
        const isBaseline = baselineSet.has(entry.port);
        const record: DetectedRemotePort = {
          ...entry,
          source: 'helper',
          isBaseline,
        };
        nextList.push(record);
        if (!isBaseline) {
          added.push(record);
        }
      }
      newlyAppeared = added;

      return {
        detectedPortsBySession: {
          ...state.detectedPortsBySession,
          [sessionId]: nextList.slice(-24),
        },
      };
    });
    return newlyAppeared;
  },
  dismissDetectedRemotePort: (sessionId, port) =>
    set((state) => {
      const existing = state.detectedPortsBySession[sessionId] ?? [];
      const dismissed = state.dismissedPortsBySession[sessionId] ?? [];
      return {
        detectedPortsBySession: {
          ...state.detectedPortsBySession,
          [sessionId]: existing.filter((item) => item.port !== port),
        },
        dismissedPortsBySession: {
          ...state.dismissedPortsBySession,
          [sessionId]: dismissed.includes(port) ? dismissed : [...dismissed, port],
        },
      };
    }),
  beginConnectionAttempt: (pending, attemptId = `pending-${generateId()}`) => {
    set((state) => {
      const existingIndex = state.sessions.findIndex(
        (session) => session.sessionId === attemptId && session.pendingConnection,
      );
      if (existingIndex >= 0) {
        const sessions = [...state.sessions];
        const existing = sessions[existingIndex];
        sessions[existingIndex] = {
          ...existing,
          title: pending.title,
          baseTitle: pending.title,
          host: pending.host,
          port: pending.port,
          username: pending.username,
          profileId: pending.profileId ?? existing.profileId,
          pinned: pending.pinned ?? existing.pinned,
          color: pending.color ?? existing.color,
        };
        return { sessions, activeSessionId: attemptId };
      }

      const pendingSession: TerminalSession = {
        sessionId: attemptId,
        title: pending.title,
        host: pending.host,
        port: pending.port,
        username: pending.username,
        status: 'connecting',
        profileId: pending.profileId,
        persistentSessionName: pending.persistentSessionName,
        pinned: pending.pinned,
        color: pending.color,
        pendingConnection: true,
      };
      const sourceIndex = pending.insertAfterId
        ? state.sessions.findIndex((session) => session.sessionId === pending.insertAfterId)
        : -1;
      const sessions = [...state.sessions];
      if (sourceIndex >= 0) {
        sessions.splice(sourceIndex + 1, 0, pendingSession);
      } else {
        sessions.push(pendingSession);
      }
      return {
        sessions: sortSessions(sessions),
        activeSessionId: attemptId,
      };
    });
    return attemptId;
  },
  resolveConnectionAttempt: (attemptId, summary, profileId) =>
    set((state) => {
      const pendingIndex = state.sessions.findIndex(
        (session) => session.sessionId === attemptId && session.pendingConnection,
      );
      if (pendingIndex < 0) return state;

      const pending = state.sessions[pendingIndex];
      const sessions = [...state.sessions];
      sessions[pendingIndex] = {
        sessionId: summary.sessionId,
        ...brokerIdentity(summary),
        ptyInfo: summary.ptyInfo,
        title: summary.title,
        baseTitle: summary.title,
        manualTitle: pending.manualTitle,
        titleIndex: pending.titleIndex,
        host: summary.host,
        port: summary.port,
        username: summary.username,
        sshRouteKey: summary.sshRouteKey,
        status: 'connecting',
        profileId: profileId ?? pending.profileId,
        persistentSessionName: pending.persistentSessionName,
        pinned: pending.pinned,
        color: pending.color,
        replacesSessionId: attemptId,
      };
      return {
        sessions,
        activeSessionId: state.activeSessionId === attemptId
          ? summary.sessionId
          : state.activeSessionId,
      };
    }),
  endConnectionAttempt: (attemptId) =>
    set((state) => {
      const pendingIndex = state.sessions.findIndex(
        (session) => session.sessionId === attemptId && session.pendingConnection,
      );
      if (pendingIndex < 0) return state;
      const sessions = state.sessions.filter((session) => session.sessionId !== attemptId);
      return {
        sessions,
        activeSessionId: pickNextActiveSessionId(state, attemptId, sessions),
      };
    }),
  addSession: (summary, profileId, options) =>
    set((state) => {
      const exists = state.sessions.some(
        (session) => session.sessionId === summary.sessionId,
      );
      if (exists) return state;

      const sourceIndex = options?.insertAfterId
        ? state.sessions.findIndex(
            (session) => session.sessionId === options.insertAfterId,
          )
        : -1;
      const newSession: TerminalSession = {
        sessionId: summary.sessionId,
        ...brokerIdentity(summary),
        ptyInfo: summary.ptyInfo,
        title: summary.title,
        host: summary.host,
        port: summary.port,
        username: summary.username,
        sshRouteKey: summary.sshRouteKey,
        status: 'connecting',
        profileId,
        pinned: options?.pinned,
        color: options?.color,
        replacesSessionId: options?.replacesSessionId,
      };

      let sessions: TerminalSession[];
      if (sourceIndex >= 0) {
        sessions = [...state.sessions];
        sessions.splice(sourceIndex + 1, 0, newSession);
        sessions = sortSessions(sessions);
      } else {
        sessions = sortSessions([...state.sessions, newSession]);
      }

      return {
        sessions,
        activeSessionId: summary.sessionId,
      };
    }),
  addRestoredSessions: (restored, layout) =>
    set((state) => {
      if (state.sessions.length > 0 || restored.length === 0) return state;
      const sessions = restored.map((session) => {
        const isLocal = session.host === 'local' && session.port === 0 && !session.profileId;
        return {
          sessionId: session.sessionId,
          title: session.title,
          baseTitle: session.baseTitle ?? session.title,
          manualTitle: session.manualTitle ?? (!isLocal && session.baseTitle === undefined
            && session.title !== (useProfileStore.getState().getProfile(session.profileId ?? '')?.name || session.host)
            ? session.title : undefined),
          titleIndex: session.titleIndex,
          host: session.host,
          port: session.port,
          username: session.username,
          profileId: isLocal ? undefined : session.profileId,
          localProfile: isLocal ? session.localProfile : undefined,
          currentDirectory: isLocal ? session.currentDirectory : undefined,
          pinned: session.pinned,
          color: session.color,
          readOnly: session.readOnly,
          restoredFromWorkspace: true as const,
          pendingLocalRestore: isLocal ? true as const : undefined,
          status: 'disconnected' as const,
          closed: {
            sessionId: session.sessionId,
            reasonKind: 'transport_disconnect' as const,
            retryable: true,
          },
        };
      });
      return {
        sessions,
        activeSessionId: sessions[0]?.sessionId ?? null,
        restoredLayout: layout ?? null,
      };
    }),
  setRestoredLayout: (layout) => set({ restoredLayout: layout }),
  clearRestoredLayout: () => set({ restoredLayout: null }),
  removeSession: (sessionId) =>
    set((state) => {
      if (!state.sessions.some((session) => session.sessionId === sessionId)) {
        return state;
      }
      const sessions = state.sessions.filter(
        (session) => session.sessionId !== sessionId,
      );
      const activeSessionId = pickNextActiveSessionId(state, sessionId, sessions);
      const { [sessionId]: _removedPorts, ...detectedPortsBySession } = state.detectedPortsBySession;
      const { [sessionId]: _removedDismissed, ...dismissedPortsBySession } = state.dismissedPortsBySession;
      const { [sessionId]: _removedBaseline, ...helperPortBaselineBySession } = state.helperPortBaselineBySession;
      return {
        sessions,
        activeSessionId,
        detectedPortsBySession,
        dismissedPortsBySession,
        helperPortBaselineBySession,
      };
    }),
  reconnectSession: (oldSessionId, summary, profileId) =>
    set((state) => {
      const oldIndex = state.sessions.findIndex(
        (session) => session.sessionId === oldSessionId,
      );
      // The old session may have been closed while the reconnect was in flight;
      // never resurrect it.
      if (oldIndex === -1) return state;
      const old = state.sessions[oldIndex];
      const brokerContinued = Boolean(old.terminalSessionId
        && summary.terminalSessionId === old.terminalSessionId
        && summary.terminalGeneration === (old.terminalGeneration ?? 0) + 1);
      const newSession: TerminalSession = {
        sessionId: summary.sessionId,
        ...brokerIdentity(summary),
        ptyInfo: summary.ptyInfo,
        title: old.title ?? summary.title,
        baseTitle: old.baseTitle ?? old.title,
        manualTitle: old.manualTitle,
        titleIndex: old.titleIndex,
        host: summary.host,
        port: summary.port,
        username: summary.username,
        sshRouteKey: summary.sshRouteKey,
        status: 'connecting',
        profileId,
        persistentSessionName: old.persistentSessionName,
        localProfile: profileId ? undefined : (summary.ptyInfo?.localProfile ?? old.localProfile),
        pinned: old.pinned,
        color: old.color,
        readOnly: old.readOnly,
        reconnecting: true,
        pendingLocalRestore: old.pendingLocalRestore,
        replacesSessionId: oldSessionId,
        replacedSessionIds: [...(old.replacedSessionIds ?? []), oldSessionId].slice(-32),
        brokerReplacedSessionIds: brokerContinued
          ? [...(old.brokerReplacedSessionIds ?? []), oldSessionId].slice(-32) : [],
      };
      const sessions = state.sessions.filter(
        (session) => session.sessionId !== oldSessionId,
      );
      sessions.splice(oldIndex, 0, newSession);
      const { [oldSessionId]: _droppedPorts, ...detectedPortsBySession } = state.detectedPortsBySession;
      const { [oldSessionId]: oldDismissed, ...restDismissed } = state.dismissedPortsBySession;
      const { [oldSessionId]: _droppedBaseline, ...helperPortBaselineBySession } = state.helperPortBaselineBySession;
      const dismissedPortsBySession = oldDismissed
        ? { ...restDismissed, [summary.sessionId]: oldDismissed }
        : restDismissed;
      return {
        sessions: sortSessions(sessions),
        activeSessionId: state.activeSessionId === oldSessionId
          ? summary.sessionId
          : state.activeSessionId,
        detectedPortsBySession,
        dismissedPortsBySession,
        helperPortBaselineBySession,
      };
    }),
  setActiveSession: (sessionId) => set((state) => (
    state.activeSessionId === sessionId ? state : { activeSessionId: sessionId }
  )),
  setReconnecting: (sessionId, reconnecting) =>
    set((state) => {
      let changed = false;
      const sessions = state.sessions.map((session) => {
        if (session.sessionId !== sessionId || session.reconnecting === reconnecting) return session;
        changed = true;
        return { ...session, reconnecting };
      });
      return changed ? { sessions } : state;
    }),
  reorderSessions: (activeId, insertIndex) =>
    set((state) => {
      const fromIndex = state.sessions.findIndex(
        (session) => session.sessionId === activeId,
      );
      if (fromIndex === -1) return state;
      const sessions = [...state.sessions];
      const [moved] = sessions.splice(fromIndex, 1);
      const clampedIndex = Math.max(0, Math.min(insertIndex, sessions.length));
      sessions.splice(clampedIndex, 0, moved);
      return { sessions: sortSessions(sessions) };
    }),
  setStatus: (sessionId, event) =>
    set((state) => {
      let changed = false;
      const sessions = state.sessions.map((session) => {
        if (session.sessionId !== sessionId) return session;
        const nextPending = event.status === 'error' ? false : session.pendingConnection;
        const nextReconnecting = event.status === 'connecting' ? session.reconnecting : false;
        const nextPendingLocalRestore = event.status === 'connecting'
          ? session.pendingLocalRestore
          : undefined;
        if (
          session.status === event.status
          && session.statusMessage === event.message
          && session.pendingConnection === nextPending
          && session.reconnecting === nextReconnecting
          && session.pendingLocalRestore === nextPendingLocalRestore
        ) {
          return session;
        }
        changed = true;
        return {
          ...session,
          status: event.status,
          statusMessage: event.message,
          pendingConnection: nextPending,
          reconnecting: nextReconnecting,
          pendingLocalRestore: nextPendingLocalRestore,
        };
      });
      return changed ? { sessions } : state;
    }),
  setClosed: (sessionId, event) =>
    set((state) => {
      let changed = false;
      const sessions: TerminalSession[] = state.sessions.map((session) => {
        if (session.sessionId !== sessionId) return session;
        changed = true;
        return {
          ...session,
          closed: event,
          status: event.reasonKind === 'error' ? 'error' : 'disconnected',
          reconnecting: false,
          pendingLocalRestore: undefined,
          recording: undefined,
          vimAttached: false,
          vimEditor: undefined,
        };
      });
      return changed ? { sessions } : state;
    }),
  setIntegrationState: (event) =>
    set((state) => {
      let changed = false;
      const sessions = state.sessions.map((session) => {
        if (session.sessionId !== event.sessionId) return session;
        if (
          session.terminalSessionId
          && (session.terminalSessionId !== event.terminalSessionId
            || session.terminalGeneration !== event.terminalGeneration)
        ) return session;
        const sameTerminalGeneration = session.terminalSessionId === event.terminalSessionId
          && session.terminalGeneration === event.terminalGeneration;
        if (
          sameTerminalGeneration
          && session.integrationStateRevision !== undefined
          && event.integrationStateRevision <= session.integrationStateRevision
        ) return session;
        const activeCommand = event.inputObservation?.activeCommand;
        const uncertainCommand: TerminalUncertainCommand | undefined = (
          !event.inputObservation?.foregroundHandoffActive
          && activeCommand
          && (activeCommand.phase === 'uncertain' || activeCommand.phase === 'recoveryRequired')
        )
          ? {
              agentSessionId: activeCommand.agentSessionId,
              operationId: activeCommand.operationId,
              startObserved: activeCommand.executionEvidence === 'startObserved',
            }
          : undefined;
        if (
          session.integrationState === event.state
          && session.integrationReason === event.reason
          && session.integrationStateRevision === event.integrationStateRevision
          && session.promptReady === event.promptReady
          && session.promptReadyRevision === event.promptReadyRevision
          && session.currentDirectory === event.currentDirectory
          && session.foregroundHandoffActive === event.inputObservation?.foregroundHandoffActive
          && session.vimAttached === event.inputObservation?.vimAttached
          && session.vimEditor === event.inputObservation?.vimEditor
          && session.credentialPromptActive === event.inputObservation?.credentialPromptActive
          && session.nativeRecoveryRequired === event.inputObservation?.nativeRecoveryRequired
          && session.uncertainCommand?.agentSessionId === uncertainCommand?.agentSessionId
          && session.uncertainCommand?.operationId === uncertainCommand?.operationId
          && session.uncertainCommand?.startObserved === uncertainCommand?.startObserved
        ) return session;
        changed = true;
        return {
          ...session,
          terminalSessionId: event.terminalSessionId,
          terminalGeneration: event.terminalGeneration,
          integrationState: event.state,
          integrationReason: event.reason,
          integrationStateRevision: event.integrationStateRevision,
          promptReady: event.promptReady,
          promptReadyRevision: event.promptReadyRevision,
          currentDirectory: event.currentDirectory,
          foregroundHandoffActive: event.inputObservation?.foregroundHandoffActive,
          vimAttached: event.inputObservation?.vimAttached,
          vimEditor: event.inputObservation?.vimEditor,
          credentialPromptActive: event.inputObservation?.credentialPromptActive,
          nativeRecoveryRequired: event.inputObservation?.nativeRecoveryRequired,
          uncertainCommand,
        };
      });
      return changed ? { sessions } : state;
    }),
  updateTitle: (sessionId, title) =>
    set((state) => {
      const normalized = cleanTerminalTitle(title);
      if (!normalized) return state;
      let changed = false;
      const sessions = state.sessions.map((session) => {
        if (session.sessionId !== sessionId) return session;
        if (session.title === normalized && session.manualTitle === normalized) return session;
        changed = true;
        return { ...session, title: normalized, manualTitle: normalized };
      });
      return changed ? { sessions } : state;
    }),
  updateBaseTitle: (sessionId, baseTitle) =>
    set((state) => {
      let changed = false;
      const sessions = state.sessions.map((session) => {
        if (session.sessionId !== sessionId) return session;
        const nextTitle = session.manualTitle ?? baseTitle;
        if (session.baseTitle === baseTitle && (session.manualTitle !== undefined || session.title === nextTitle)) {
          return session;
        }
        changed = true;
        return {
          ...session,
          baseTitle,
          ...(session.manualTitle === undefined ? { title: nextTitle } : {}),
        };
      });
      return changed ? { sessions } : state;
    }),
  setOscTitle: (sessionId, title) => set((state) => {
    const oscTitle = cleanTerminalTitle(title, 256) || undefined;
    const target = state.sessions.find((session) => session.sessionId === sessionId);
    if (!target || target.oscTitle === oscTitle) return state;
    return { sessions: state.sessions.map((session) => session === target ? { ...session, oscTitle } : session) };
  }),
  toggleReadOnly: (sessionId) => set((state) => {
    const target = state.sessions.find((session) => session.sessionId === sessionId);
    if (!target || target.pendingConnection) return state;
    return {
      sessions: state.sessions.map((session) => session === target
        ? { ...session, readOnly: !session.readOnly } : session),
    };
  }),
  setRecording: (sessionId, recording) => set((state) => {
    const target = state.sessions.find((session) => session.sessionId === sessionId);
    if (!target) return state;
    const nextRecording = target.status === 'connected' ? recording : undefined;
    if (target.recording === nextRecording) return state;
    return {
      sessions: state.sessions.map((session) => session === target
        ? { ...session, recording: nextRecording } : session),
    };
  }),
  setUnreadCommand: (sessionId, unreadCommand) => set((state) => {
    const target = state.sessions.find((session) => session.sessionId === sessionId);
    return !target || target.unreadCommand === unreadCommand ? state : {
      sessions: state.sessions.map((session) => session === target ? { ...session, unreadCommand } : session),
    };
  }),
  resetTitle: (sessionId) => set((state) => {
    const target = state.sessions.find((session) => session.sessionId === sessionId);
    if (!target || target.manualTitle === undefined) return state;
    return {
      sessions: state.sessions.map((session) => session === target
        ? { ...session, manualTitle: undefined } : session),
    };
  }),
  togglePin: (sessionId) =>
    set((state) => {
      let changed = false;
      const sessions = state.sessions.map((session) => {
        if (session.sessionId !== sessionId) return session;
        changed = true;
        return { ...session, pinned: !session.pinned };
      });
      return changed ? { sessions: sortSessions(sessions) } : state;
    }),
  setTabColor: (sessionId, color) =>
    set((state) => {
      let changed = false;
      const sessions = state.sessions.map((session) => {
        if (session.sessionId !== sessionId || session.color === color) return session;
        changed = true;
        return { ...session, color };
      });
      return changed ? { sessions } : state;
    }),
}));

function computeRefreshedTabTitles(sessions: TerminalSession[]): TerminalSession[] | null {
  const preferences = useAppStore.getState();
  const profiles = useProfileStore.getState();
  const identity = (session: TerminalSession) => session.profileId ?? `${session.username}@${session.host}:${session.port}`;
  const maxima = new Map<string, number>();
  for (const session of sessions) {
    maxima.set(identity(session), Math.max(maxima.get(identity(session)) ?? 0, session.titleIndex ?? 0));
  }
  let changed = false;
  const next = sessions.map((session) => {
    const key = identity(session);
    const index = session.titleIndex ?? (maxima.get(key) ?? 0) + 1;
    maxima.set(key, Math.max(maxima.get(key) ?? 0, index));
    const baseTitle = session.baseTitle ?? session.title;
    const profile = session.profileId ? profiles.getProfile(session.profileId) : undefined;
    const template = (session.profileId && preferences.terminalTabTitleOverrides[session.profileId]) || preferences.terminalTabTitleTemplate;
    const custom = session.profileId && preferences.terminalTabTitleOverrides[session.profileId] !== undefined
      ? preferences.terminalTabTitleCustomOverrides[session.profileId] === true
      : preferences.terminalTabTitleCustom;
    const title = session.ptyInfo?.sandboxBinding
      ? (session.manualTitle ?? baseTitle)
      : (session.manualTitle ?? formatTabTitle(template,
          resolveTabTitleValues({ ...session, titleIndex: index }, profile), custom));
    if (title === session.title && baseTitle === session.baseTitle && index === session.titleIndex) return session;
    changed = true;
    return { ...session, title, baseTitle, titleIndex: index };
  });
  return changed ? next : null;
}

function refreshTabTitles(): void {
  const next = computeRefreshedTabTitles(useTerminalStore.getState().sessions);
  if (next) useTerminalStore.setState({ sessions: next });
}

function sessionsTopologyChanged(current: TerminalSession[], previous: TerminalSession[]): boolean {
  if (current.length !== previous.length) return true;
  for (let index = 0; index < current.length; index += 1) {
    if (
      current[index].sessionId !== previous[index].sessionId
      || current[index].replacesSessionId !== previous[index].replacesSessionId
    ) {
      return true;
    }
  }
  return false;
}

function sessionsTitleInputsChanged(current: TerminalSession[], previous: TerminalSession[]): boolean {
  if (current.length !== previous.length) return true;
  let oscOrCwdOnly = false;
  for (let index = 0; index < current.length; index += 1) {
    const next = current[index];
    const prev = previous[index];
    if (
      next.sessionId !== prev.sessionId
      || next.manualTitle !== prev.manualTitle
      || next.profileId !== prev.profileId
      || next.titleIndex !== prev.titleIndex
      || next.baseTitle !== prev.baseTitle
      || next.username !== prev.username
      || next.host !== prev.host
      || next.port !== prev.port
    ) {
      return true;
    }
    if (next.oscTitle !== prev.oscTitle || next.currentDirectory !== prev.currentDirectory) {
      oscOrCwdOnly = true;
    }
  }
  if (!oscOrCwdOnly) return false;
  const preferences = useAppStore.getState();
  const templates = [
    preferences.terminalTabTitleTemplate,
    ...Object.values(preferences.terminalTabTitleOverrides),
  ];
  return templates.some(
    (template) => template.includes('{title}') || template.includes('{cwd}'),
  );
}

const unsubscribeTerminalStore = useTerminalStore.subscribe((state, previous) => {
  if (state.sessions !== previous.sessions) {
    agentTerminalLeaseState.syncForegroundHandoff(
      state.sessions.filter((session) => session.foregroundHandoffActive === true).map((session) => session.sessionId),
    );
    const patch: Partial<TerminalState> = {};
    if (
      state.workspace === previous.workspace
      && Object.keys(state.workspaceViews).length > 0
      && sessionsTopologyChanged(state.sessions, previous.sessions)
    ) {
      let viewsChanged = false;
      const workspaceViews = { ...state.workspaceViews };
      for (const workspace of ['terminal', 'agentWorkspace'] as const) {
        const view = workspaceViews[workspace];
        if (workspace !== state.workspace && view) {
          const reconciled = reconcileWorkspace(view, state.sessions);
          if (reconciled !== view) {
            workspaceViews[workspace] = reconciled;
            viewsChanged = true;
          }
        }
      }
      if (viewsChanged) patch.workspaceViews = workspaceViews;
    }
    if (sessionsTitleInputsChanged(state.sessions, previous.sessions)) {
      const nextSessions = computeRefreshedTabTitles(state.sessions);
      if (nextSessions) patch.sessions = nextSessions;
    }
    if (patch.workspaceViews !== undefined || patch.sessions !== undefined) {
      useTerminalStore.setState(patch);
    }
  }
});
const unsubscribeAppStore = useAppStore.subscribe((state, previous) => {
  if (state.terminalTabTitleTemplate !== previous.terminalTabTitleTemplate
    || state.terminalTabTitleCustom !== previous.terminalTabTitleCustom
    || state.terminalTabTitleCustomOverrides !== previous.terminalTabTitleCustomOverrides
    || state.terminalTabTitleOverrides !== previous.terminalTabTitleOverrides) refreshTabTitles();
});
const unsubscribeProfileStore = useProfileStore.subscribe((state, previous) => {
  if (state.profiles !== previous.profiles) refreshTabTitles();
});
import.meta.hot?.dispose(() => {
  unsubscribeTerminalStore();
  unsubscribeAppStore();
  unsubscribeProfileStore();
});
