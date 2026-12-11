import { create } from 'zustand';
import type { PortForwardKind } from '@/types';

export interface PortForwardInitialDraft {
  readonly name: string;
  readonly kind: PortForwardKind;
  readonly localPort: number;
  readonly remoteHost?: string;
  readonly remotePort?: number;
  readonly autoStart?: boolean;
}

export interface PendingPortForwardDraft {
  readonly token: number;
  readonly profileId: string;
  readonly draft: PortForwardInitialDraft;
}

export interface PendingAgentSecurityRequest {
  readonly token: number;
  readonly profileId: string;
}

interface WorkbenchToolsState {
  portForwardProfileId: string;
  overviewProfileId: string | null;
  pendingPortForwardDraft: PendingPortForwardDraft | null;
  pendingAgentSecurityRequest: PendingAgentSecurityRequest | null;
  selectPortForwardProfile: (profileId: string) => void;
  openHostOverview: (profileId: string) => void;
  closeHostOverview: () => void;
  requestPortForwardDraft: (profileId: string, draft: PortForwardInitialDraft) => void;
  consumePortForwardDraft: (token: number) => void;
  requestAgentSecurity: (profileId: string) => void;
  consumeAgentSecurity: (token: number) => void;
}

let nextDraftToken = 1;

export const useWorkbenchToolsStore = create<WorkbenchToolsState>()((set) => ({
  portForwardProfileId: 'all',
  overviewProfileId: null,
  pendingPortForwardDraft: null,
  pendingAgentSecurityRequest: null,

  selectPortForwardProfile: (portForwardProfileId) => set({ portForwardProfileId }),
  openHostOverview: (overviewProfileId) => set({ overviewProfileId }),
  closeHostOverview: () => set({ overviewProfileId: null }),
  requestPortForwardDraft: (profileId, draft) => set({
    portForwardProfileId: profileId,
    pendingPortForwardDraft: {
      token: nextDraftToken++,
      profileId,
      draft,
    },
  }),
  consumePortForwardDraft: (token) => set((state) => (
    state.pendingPortForwardDraft?.token === token
      ? { pendingPortForwardDraft: null }
      : state
  )),
  requestAgentSecurity: (profileId) => set({
    pendingAgentSecurityRequest: {
      token: nextDraftToken++,
      profileId,
    },
  }),
  consumeAgentSecurity: (token) => set((state) => (
    state.pendingAgentSecurityRequest?.token === token
      ? { pendingAgentSecurityRequest: null }
      : state
  )),
}));
