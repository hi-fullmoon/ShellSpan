import { create } from 'zustand';
import { invokeCloseSession, invokeOpenLocalSandboxTerminal, isTauriRuntime } from '@/lib/ipc/tauri';
import { useAgentPermissionStore } from '@/stores/agentPermissionStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import type { AgentSandboxNetworkMode } from '@/stores/aiSettingsStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import type { LocalSandboxPtyBinding, SessionSummary } from '@/types';

const pendingOpens = new Map<string, Promise<SessionSummary | null>>();

export const SANDBOX_SYNC_UPDATED_EVENT = 'shellspan:sandbox-sync-updated';
export const EMPTY_SANDBOX_DOMAINS: readonly string[] = [];

const DEV_REGISTRY_DOMAINS = [
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'index.crates.io',
  'static.crates.io',
  'proxy.golang.org',
  'sum.golang.org',
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'rubygems.org',
  'repo.maven.apache.org',
] as const;

interface SessionSandboxDomainsState {
  readonly domainsBySession: Readonly<Record<string, readonly string[]>>;
  readonly setSessionDomains: (sessionId: string, domains: readonly string[]) => void;
  readonly clearSessionDomains: (sessionId: string) => void;
}

export const useSessionSandboxDomainsStore = create<SessionSandboxDomainsState>()((set) => ({
  domainsBySession: {},
  setSessionDomains: (sessionId, domains) => set((state) => ({
    domainsBySession: { ...state.domainsBySession, [sessionId]: domains },
  })),
  clearSessionDomains: (sessionId) => set((state) => {
    if (!(sessionId in state.domainsBySession)) return state;
    const next = { ...state.domainsBySession };
    delete next[sessionId];
    return { domainsBySession: next };
  }),
}));

export type SandboxTerminalVisualState = 'running' | 'drifted' | 'disabled' | 'disconnected';

interface SandboxSessionTitlesState {
  readonly titlesBySession: Readonly<Record<string, string>>;
  readonly setSessionTitle: (agentSessionId: string, title: string) => void;
  readonly removeSessionTitle: (agentSessionId: string) => void;
  readonly clearAll: () => void;
}

export const useSandboxSessionTitleStore = create<SandboxSessionTitlesState>()((set) => ({
  titlesBySession: {},
  setSessionTitle: (agentSessionId, title) => set((state) => (
    state.titlesBySession[agentSessionId] === title
      ? state
      : { titlesBySession: { ...state.titlesBySession, [agentSessionId]: title } }
  )),
  removeSessionTitle: (agentSessionId) => set((state) => {
    if (!(agentSessionId in state.titlesBySession)) return state;
    const next = { ...state.titlesBySession };
    delete next[agentSessionId];
    return { titlesBySession: next };
  }),
  clearAll: () => set({ titlesBySession: {} }),
}));

export function isManagedSandboxSession(
  session: Pick<TerminalSession, 'ptyInfo'> | null | undefined,
): boolean {
  return Boolean(session?.ptyInfo?.sandboxBinding);
}

export function getKnownSandboxSessionTitle(agentSessionId: string): string | undefined {
  return useSandboxSessionTitleStore.getState().titlesBySession[agentSessionId];
}

export function syncManagedSandboxTerminalTitle(
  agentSessionId: string,
  rawTitle: string | null | undefined,
): void {
  const title = rawTitle?.trim();
  if (!agentSessionId || !title) return;
  useSandboxSessionTitleStore.getState().setSessionTitle(agentSessionId, title);
  const store = useTerminalStore.getState();
  for (const session of store.sessions) {
    if (session.ptyInfo?.sandboxBinding?.agentSessionId === agentSessionId) {
      store.updateBaseTitle(session.sessionId, title);
    }
  }
}

export function syncManagedSandboxTerminalTitles(
  entries: readonly { readonly id: string; readonly title?: string | null }[],
): void {
  if (entries.length === 0) return;
  const currentTitles = useSandboxSessionTitleStore.getState().titlesBySession;
  let titlesChanged = false;
  const nextTitles: Record<string, string> = { ...currentTitles };
  for (const entry of entries) {
    const title = entry.title?.trim();
    if (!entry.id || !title) continue;
    if (nextTitles[entry.id] !== title) {
      nextTitles[entry.id] = title;
      titlesChanged = true;
    }
  }
  if (titlesChanged) {
    useSandboxSessionTitleStore.setState({ titlesBySession: nextTitles });
  }
  const store = useTerminalStore.getState();
  for (const session of store.sessions) {
    const agentSessionId = session.ptyInfo?.sandboxBinding?.agentSessionId;
    if (!agentSessionId) continue;
    const title = nextTitles[agentSessionId];
    if (title) {
      store.updateBaseTitle(session.sessionId, title);
    }
  }
}

export function resolveSandboxTerminalVisualState(
  session: Pick<TerminalSession, 'status' | 'ptyInfo'>,
  options: {
    readonly sandboxEnabled: boolean;
    readonly liveNetworkMode: AgentSandboxNetworkMode;
    readonly liveAllowlist: readonly string[];
    readonly sessionExtraDomains?: readonly string[];
  },
): SandboxTerminalVisualState {
  if (session.status === 'disconnected' || session.status === 'error') {
    return 'disconnected';
  }
  if (!options.sandboxEnabled) {
    return 'disabled';
  }
  const binding = session.ptyInfo?.sandboxBinding;
  if (
    binding
    && hasSandboxPtyPolicyDrifted(
      binding,
      options.liveNetworkMode,
      options.liveAllowlist,
      options.sessionExtraDomains ?? EMPTY_SANDBOX_DOMAINS,
    )
  ) {
    return 'drifted';
  }
  return 'running';
}

export function notifySandboxSyncUpdated(sessionId: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(SANDBOX_SYNC_UPDATED_EVENT, { detail: sessionId }));
}

function isIpLiteral(value: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) {
    return value.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255);
  }
  return value.includes(':');
}

/** Mirrors `normalize_domain_rule` in `src-tauri/src/agent_runtime/native/sandbox_proxy.rs`. */
export function normalizeSandboxDomainRule(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/\.+$/, '');
  if (!trimmed || trimmed.length > 253) return null;
  const wildcard = trimmed.startsWith('*.');
  const base = wildcard ? trimmed.slice(2) : trimmed;
  if (!base || base.includes('*') || isIpLiteral(base)) return null;
  const labels = base.split('.');
  if (labels.length < 2) return null;
  const validLabels = labels.every((label) => (
    label.length > 0
    && label.length <= 63
    && !label.startsWith('-')
    && !label.endsWith('-')
    && /^[a-z0-9-]+$/.test(label)
  ));
  if (!validLabels) return null;
  return wildcard ? `*.${base}` : base;
}

export function validateSandboxAllowlistInput(raw: string): {
  readonly valid: string[];
  readonly invalid: string[];
} {
  const tokens = raw
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const validSet = new Set<string>();
  const invalid: string[] = [];
  for (const token of tokens) {
    const normalized = normalizeSandboxDomainRule(token);
    if (normalized) validSet.add(normalized);
    else invalid.push(token);
  }
  return { valid: Array.from(validSet), invalid };
}

export function effectiveSandboxNetworkPolicy(
  liveMode: AgentSandboxNetworkMode,
  liveAllowlist: readonly string[],
  sessionExtraDomains: readonly string[] = EMPTY_SANDBOX_DOMAINS,
): {
  readonly mode: AgentSandboxNetworkMode;
  readonly rules: readonly string[];
} {
  const baseRules = liveMode === 'devRegistries'
    ? [...DEV_REGISTRY_DOMAINS]
    : liveMode === 'customAllowlist'
      ? liveAllowlist
          .map((d) => normalizeSandboxDomainRule(d))
          .filter((d): d is string => d !== null)
      : [];
  const extraRules = sessionExtraDomains
    .map((d) => normalizeSandboxDomainRule(d))
    .filter((d): d is string => d !== null);
  if (extraRules.length === 0) {
    return {
      mode: liveMode,
      rules: Array.from(new Set(baseRules)).sort(),
    };
  }
  return {
    mode: 'customAllowlist',
    rules: Array.from(new Set([...baseRules, ...extraRules])).sort(),
  };
}

export function hasSandboxPtyPolicyDrifted(
  binding: LocalSandboxPtyBinding,
  liveMode: AgentSandboxNetworkMode,
  liveAllowlist: readonly string[],
  sessionExtraDomains: readonly string[] = EMPTY_SANDBOX_DOMAINS,
): boolean {
  const effective = effectiveSandboxNetworkPolicy(liveMode, liveAllowlist, sessionExtraDomains);
  if (binding.networkMode !== effective.mode) return true;
  if (effective.mode === 'customAllowlist' && binding.allowedDomains !== undefined) {
    const boundRules = Array.from(
      new Set(binding.allowedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean)),
    ).sort();
    if (boundRules.length !== effective.rules.length) return true;
    return boundRules.some((rule, idx) => rule !== effective.rules[idx]);
  }
  return false;
}

export function findManagedSandboxTerminal(agentSessionId: string): TerminalSession | undefined {
  return useTerminalStore.getState().sessions.find(
    (session) => session.ptyInfo?.sandboxBinding?.agentSessionId === agentSessionId
      && session.status !== 'disconnected'
      && session.status !== 'error',
  );
}

export interface EnsureSandboxTerminalOptions {
  readonly insertAfterId?: string;
  readonly replacesSessionId?: string;
  readonly formatTitle?: (shell: string) => string;
  readonly activate?: boolean;
  readonly cols?: number;
  readonly rows?: number;
}

export async function ensureManagedSandboxTerminal(
  agentSessionId: string,
  options?: EnsureSandboxTerminalOptions,
): Promise<SessionSummary | null> {
  if (!isTauriRuntime()) return null;
  if (!options?.replacesSessionId) {
    const existing = findManagedSandboxTerminal(agentSessionId);
    if (existing) {
      useAgentPermissionStore.getState().setConversationSurface(existing.sessionId, {
        agentSessionId,
        surface: 'boundTerminal',
      });
      if (options?.activate !== false) {
        useTerminalStore.getState().setActiveSession(existing.sessionId);
      }
      return {
        sessionId: existing.sessionId,
        title: existing.title,
        host: existing.host,
        port: existing.port,
        username: existing.username,
        terminalSessionId: existing.terminalSessionId,
        terminalGeneration: existing.terminalGeneration,
        ptyInfo: existing.ptyInfo,
      };
    }
  }
  const key = options?.replacesSessionId ? `${agentSessionId}:replace:${options.replacesSessionId}` : agentSessionId;
  const inflight = pendingOpens.get(key);
  if (inflight) return inflight;

  const shouldActivate = options?.activate !== false;
  const sectionBefore = useAppStore.getState().activeSection;
  const agentWorkspaceBefore = useAgentWorkspaceStore.getState();
  const agentWorkspaceEnabledBefore = agentWorkspaceBefore.enabled;
  const agentWorkspaceLaneBefore = agentWorkspaceBefore.activeLane;
  const agentWorkspaceConversationBefore = agentWorkspaceBefore.conversationSessionId;
  const activeTerminalBefore = useTerminalStore.getState().activeSessionId;

  const task = (async (): Promise<SessionSummary | null> => {
    const summary = await invokeOpenLocalSandboxTerminal(
      agentSessionId,
      options?.cols ?? 120,
      options?.rows ?? 30,
      options?.replacesSessionId,
    );
    const knownTitle = summary.ptyInfo?.sandboxBinding
      ? getKnownSandboxSessionTitle(agentSessionId)
      : undefined;
    const title = knownTitle ?? (options?.formatTitle ? options.formatTitle(summary.title) : summary.title);
    const titledSummary: SessionSummary = { ...summary, title };
    const store = useTerminalStore.getState();
    const appNow = useAppStore.getState();
    const agentWorkspaceNow = useAgentWorkspaceStore.getState();
    const activeBeforeAdd = store.activeSessionId;
    const userMovedAway = appNow.activeSection !== sectionBefore
      || agentWorkspaceNow.enabled !== agentWorkspaceEnabledBefore
      || (agentWorkspaceNow.enabled && (
        agentWorkspaceNow.activeLane !== agentWorkspaceLaneBefore
        || agentWorkspaceNow.conversationSessionId !== agentWorkspaceConversationBefore
      ))
      || (activeTerminalBefore !== null && activeBeforeAdd !== activeTerminalBefore);
    store.addSession(titledSummary, undefined, {
      insertAfterId: options?.replacesSessionId ?? options?.insertAfterId,
      replacesSessionId: options?.replacesSessionId,
    });
    if (options?.replacesSessionId) {
      store.removeSession(options.replacesSessionId);
      if (options.replacesSessionId !== titledSummary.sessionId) {
        void invokeCloseSession(options.replacesSessionId).catch(() => undefined);
      }
    }
    useAgentPermissionStore.getState().setConversationSurface(titledSummary.sessionId, {
      agentSessionId,
      surface: 'boundTerminal',
    });
    if (shouldActivate && !userMovedAway) {
      useTerminalStore.getState().setActiveSession(titledSummary.sessionId);
    } else if (
      activeBeforeAdd
      && activeBeforeAdd !== options?.replacesSessionId
      && useTerminalStore.getState().sessions.some((session) => session.sessionId === activeBeforeAdd)
    ) {
      useTerminalStore.getState().setActiveSession(activeBeforeAdd);
    }
    return titledSummary;
  })();

  pendingOpens.set(key, task);
  try {
    return await task;
  } finally {
    if (pendingOpens.get(key) === task) {
      pendingOpens.delete(key);
    }
  }
}

export function isManagedSandboxTerminalBusy(session: TerminalSession): boolean {
  return session.status === 'connecting'
    || session.promptReady === false
    || Boolean(session.foregroundHandoffActive);
}

export async function restartManagedSandboxTerminalIfOpen(
  agentSessionId: string,
  options?: Pick<EnsureSandboxTerminalOptions, 'formatTitle' | 'activate'>,
): Promise<'restarted' | 'not_open' | 'busy' | 'failed'> {
  if (!isTauriRuntime()) return 'not_open';
  const existing = findManagedSandboxTerminal(agentSessionId);
  if (!existing) return 'not_open';
  if (isManagedSandboxTerminalBusy(existing)) return 'busy';
  try {
    const restarted = await ensureManagedSandboxTerminal(agentSessionId, {
      replacesSessionId: existing.sessionId,
      insertAfterId: existing.sessionId,
      formatTitle: options?.formatTitle,
      activate: options?.activate ?? false,
    });
    return restarted ? 'restarted' : 'failed';
  } catch {
    return 'failed';
  }
}
