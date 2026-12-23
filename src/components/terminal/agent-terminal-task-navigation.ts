import { create } from 'zustand';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useAppStore } from '@/stores/appStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { isAgentWorkspaceTerminalSessionId } from '@/lib/ai/session-ownership';
import type { AgentTerminalLeaseView } from './agent-terminal-lease-state';

export interface TerminalTaskRequest {
  agentSessionId: string;
  terminalSessionId: string;
  workspace: 'terminal' | 'agentWorkspace';
}

export const useTerminalTaskNavigation = create<{
  request: TerminalTaskRequest | null;
  setRequest: (request: TerminalTaskRequest | null) => void;
  displayedSessionByWorkspace: Record<TerminalTaskRequest['workspace'], string | null>;
  setDisplayedSession: (workspace: TerminalTaskRequest['workspace'], sessionId: string | null) => void;
}>(set => ({
  request: null,
  setRequest: request => set({ request }),
  displayedSessionByWorkspace: { terminal: null, agentWorkspace: null },
  setDisplayedSession: (workspace, sessionId) => set(state => (
    state.displayedSessionByWorkspace[workspace] === sessionId ? state : {
      displayedSessionByWorkspace: { ...state.displayedSessionByWorkspace, [workspace]: sessionId },
    }
  )),
}));

export function terminalTaskWorkspace(lease: AgentTerminalLeaseView): 'terminal' | 'agentWorkspace' {
  return lease.workspace ?? (isAgentWorkspaceTerminalSessionId(lease.rootAgentSessionId ?? lease.agentSessionId) ? 'agentWorkspace' : 'terminal');
}

export function openTerminalTask(lease: AgentTerminalLeaseView): boolean {
  const workspace = terminalTaskWorkspace(lease);
  const rootSessionId = lease.rootAgentSessionId ?? lease.agentSessionId;
  if (workspace === 'agentWorkspace') {
    useAgentWorkspaceStore.getState().enterForTerminal(lease.sessionId, rootSessionId);
  } else {
    useAgentWorkspaceStore.getState().leave();
    useTerminalStore.getState().setActiveSession(lease.sessionId);
    useAppStore.getState().setActiveSection('terminal');
    useAiPanelStore.getState().setOpen(true, 'terminal');
  }
  useTerminalTaskNavigation.getState().setRequest({
    workspace, agentSessionId: lease.agentSessionId, terminalSessionId: lease.sessionId,
  });
  return true;
}
