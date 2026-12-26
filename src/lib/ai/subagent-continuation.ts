import type { AgentSessionSnapshot } from '@/types/agent-session';

export function childContinuationDeadline(snapshot: AgentSessionSnapshot | null | undefined): number | null {
  if (!snapshot?.header.subagent) return null;
  return snapshot.childContinuation?.expiresAtUnixMs ?? null;
}

export function childBudgetExhausted(snapshot: AgentSessionSnapshot | null | undefined, now = Date.now()): boolean {
  const deadline = childContinuationDeadline(snapshot);
  return deadline !== null && (snapshot?.childContinuation?.budgetExhausted === true || now >= deadline);
}
