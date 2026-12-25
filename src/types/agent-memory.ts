export type AgentMemoryScope = 'user' | 'profile';
export type AgentMemoryKind = 'fact' | 'rule' | 'preference';
export type AgentMemorySource = 'auto' | 'proposed' | 'manual';
export type AgentMemoryStatus = 'active' | 'proposed' | 'stale' | 'disabled';

export interface AgentMemoryEntry {
  id: string;
  scope: AgentMemoryScope;
  profileId?: string | null;
  kind: AgentMemoryKind;
  factKey?: string | null;
  content: string;
  reason?: string | null;
  source: AgentMemorySource;
  pinned: boolean;
  status: AgentMemoryStatus;
  hitCount: number;
  createdAt: number;
  updatedAt: number;
  verifiedAt: number;
}

export interface AgentMemorySettings {
  autoHostFacts: boolean;
  proposalsEnabled: boolean;
}

export interface ProfileMemorySummary {
  profileId: string;
  activeRuleCount: number;
  activeFactCount: number;
  staleCount: number;
  pendingProposalCount: number;
}

export interface CreateAgentMemoryInput {
  scope: AgentMemoryScope;
  profileId?: string;
  kind: AgentMemoryKind;
  factKey?: string;
  content: string;
  pinned?: boolean;
}

export interface UpdateAgentMemoryInput {
  id: string;
  content?: string;
  pinned?: boolean;
  status?: 'active' | 'disabled' | 'stale';
}

export interface DecideMemoryProposalInput {
  id: string;
  action: 'save' | 'dismiss';
  content?: string;
  scope?: AgentMemoryScope;
  profileId?: string;
}

export interface DecideMemoryProposalResult {
  status: 'saved' | 'deleted' | 'dismissed';
  entry?: AgentMemoryEntry | null;
}

export type ProfileApprovalRuleKind = 'commandPrefix' | 'tool';

export interface ProfileApprovalRule {
  id: string;
  profileId: string;
  ruleKind: ProfileApprovalRuleKind;
  ruleKey: string;
  executable?: string | null;
  subcommand?: string | null;
  toolName?: string | null;
  status: 'observed' | 'allowed';
  manualApprovals: number;
  autoHits: number;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number | null;
}

export interface ProfileApprovalRuleSummary {
  profileId: string;
  allowedCount: number;
  totalAutoHits: number;
}

export interface AgentSessionDigest {
  id: string;
  sessionId: string;
  turnId: string;
  profileId?: string | null;
  targetKind: 'local' | 'remote';
  hostLabel?: string | null;
  sessionTitle?: string | null;
  userRequest: string;
  outcomeSummary: string;
  commandsSummary: string;
  createdAt: number;
  updatedAt: number;
}

export interface ActiveMemoryCounts {
  hostCount: number;
  userCount: number;
}
