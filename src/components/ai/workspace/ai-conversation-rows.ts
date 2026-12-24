import type {
  AiConversationNode,
  AiConversationNodeOf,
  AiTurnProcessChildNode,
} from '@/lib/ai/conversation-node';
import { isAutomaticApprovalReason } from '@/lib/ai/approval-presentation';
import { isSubagentDelegationTool, subagentToolAction } from '@/lib/ai/subagent-lineage';
import { classifyAiTool } from './ai-tool-presentation';

export interface AiGroupedTurnProcessEntry {
  readonly node: AiTurnProcessChildNode;
  readonly groupedTools?: readonly AiConversationNodeOf<'tool'>[];
}

export interface AiConversationRow {
  readonly node: AiConversationNode;
  readonly process?: AiConversationNodeOf<'turnProcess'>;
  readonly processMember?: boolean;
  readonly hasResponse?: boolean;
  readonly groupedTools?: readonly AiConversationNodeOf<'tool'>[];
  readonly processChildKeys?: readonly string[];
}

export function isHiddenInternalTool(node: AiConversationNode): boolean {
  if (node.kind !== 'tool') return false;
  if (node.name !== 'read_tool_result' && node.nativeName !== 'read_tool_result') return false;
  if (node.state === 'succeeded' || node.state === 'preparing' || node.state === 'running') return true;
  return node.output === null && node.error === null;
}

const supersededSkillToolKeysCache = new WeakMap<readonly AiTurnProcessChildNode[], ReadonlySet<string>>();

function supersededSkillToolKeys(children: readonly AiTurnProcessChildNode[]): ReadonlySet<string> {
  const cached = supersededSkillToolKeysCache.get(children);
  if (cached) return cached;
  const invocationCallIds = new Set<string>();
  const invocationNames = new Set<string>();
  for (const child of children) {
    if (child.kind !== 'contextInjection' || child.provenance.kind !== 'skill-invocation' || !child.loadedSkill) {
      continue;
    }
    if (child.loadedSkill.provenance.callId) {
      invocationCallIds.add(child.loadedSkill.provenance.callId);
    }
    if (child.loadedSkill.name) {
      invocationNames.add(child.loadedSkill.name);
    }
  }
  const hidden = new Set<string>();
  if (invocationCallIds.size > 0 || invocationNames.size > 0) {
    for (const child of children) {
      if (child.kind !== 'tool' || child.state !== 'succeeded') continue;
      if (child.name !== 'skill' && child.nativeName !== 'skill') continue;
      if (invocationCallIds.has(child.callId)) {
        hidden.add(child.key);
        continue;
      }
      const output = typeof child.output === 'object' && child.output !== null && !Array.isArray(child.output)
        ? child.output as Record<string, unknown>
        : null;
      const skillName = typeof output?.name === 'string' ? output.name : null;
      if (skillName && invocationNames.has(skillName)) {
        hidden.add(child.key);
      }
    }
  }
  supersededSkillToolKeysCache.set(children, hidden);
  return hidden;
}

export function isHiddenApprovalMarker(node: AiConversationNode): boolean {
  if (node.kind !== 'approvalMarker' || node.status !== 'approved') return false;
  return Boolean(node.automatic || isAutomaticApprovalReason(node.reason));
}

export function isHiddenTurnProcessTool(
  node: AiConversationNode,
  siblings?: readonly AiTurnProcessChildNode[],
): boolean {
  if (isHiddenInternalTool(node)) return true;
  if (!siblings || node.kind !== 'tool') return false;
  return supersededSkillToolKeys(siblings).has(node.key);
}

export function isGroupableReadOnlyTool(node: AiConversationNode): node is AiConversationNodeOf<'tool'> {
  if (node.kind !== 'tool') return false;
  if (isHiddenInternalTool(node)) return false;
  if (node.state !== 'succeeded') return false;
  if (node.recoveredByToolKey) return false;
  if (isSubagentDelegationTool(node.name, node.nativeName) || subagentToolAction(node.name, node.nativeName) !== null) {
    return false;
  }
  const variant = classifyAiTool(node.name, node.nativeName);
  return variant === 'read' || variant === 'search';
}

const groupedChildrenCache = new WeakMap<readonly AiTurnProcessChildNode[], AiGroupedTurnProcessEntry[]>();
const processChildKeysCache = new WeakMap<readonly AiGroupedTurnProcessEntry[], readonly string[]>();

export function groupTurnProcessChildren(
  children: readonly AiTurnProcessChildNode[],
): AiGroupedTurnProcessEntry[] {
  const cached = groupedChildrenCache.get(children);
  if (cached) return cached;
  const entries: AiGroupedTurnProcessEntry[] = [];
  let run: AiConversationNodeOf<'tool'>[] = [];
  const flushRun = (): void => {
    if (run.length === 0) return;
    if (run.length >= 2) {
      entries.push({ node: run[0], groupedTools: run });
    } else {
      entries.push({ node: run[0] });
    }
    run = [];
  };
  for (const child of children) {
    if (isHiddenTurnProcessTool(child, children) || isHiddenApprovalMarker(child)) continue;
    if (isGroupableReadOnlyTool(child)) {
      run.push(child);
    } else {
      flushRun();
      entries.push({ node: child });
    }
  }
  flushRun();
  groupedChildrenCache.set(children, entries);
  return entries;
}

/** Keep message keys and parents stable when streamed text becomes tool-bearing progress. */
export function conversationRows(nodes: readonly AiConversationNode[]): AiConversationRow[] {
  const rows: AiConversationRow[] = [];
  let process: AiConversationNodeOf<'turnProcess'> | undefined;
  let turnProcesses: AiConversationNodeOf<'turnProcess'>[] = [];
  let controlIndex = -1;
  for (const node of nodes) {
    if (node.kind === 'turnProcess') {
      if (
        turnProcesses.length === 0
        || turnProcesses[0].sessionId !== node.sessionId
        || turnProcesses[0].turnId !== node.turnId
      ) {
        turnProcesses = [node];
      } else {
        turnProcesses.push(node);
      }
      process = node;
      controlIndex = rows.length;
      const entries = groupTurnProcessChildren(node.children);
      let processChildKeys = processChildKeysCache.get(entries);
      if (!processChildKeys) {
        processChildKeys = entries.map((entry) => entry.node.key);
        processChildKeysCache.set(entries, processChildKeys);
      }
      rows.push({
        node,
        process,
        processChildKeys,
      });
      for (const entry of entries) {
        rows.push({
          node: entry.node,
          process,
          processMember: true,
          groupedTools: entry.groupedTools,
        });
      }
    } else {
      if (process && (process.sessionId !== node.sessionId || process.turnId !== node.turnId
        || node.kind === 'userMessage')) {
        if (process.sessionId !== node.sessionId || process.turnId !== node.turnId
          || (node.kind === 'userMessage' && node.inputKind !== 'steer')) {
          turnProcesses = [];
        }
        process = undefined;
      }
      if (node.kind === 'assistantMessage' && process) {
        rows[controlIndex] = { ...rows[controlIndex], hasResponse: true };
      }
      const tailProcess = node.kind === 'turnTail' && process && turnProcesses.length > 1
        ? {
            ...process,
            firstSeq: turnProcesses[0].firstSeq,
            hasStartBoundary: turnProcesses[0].hasStartBoundary,
            children: turnProcesses.flatMap((segment) => segment.children),
            childKeys: turnProcesses.flatMap((segment) => segment.childKeys),
          }
        : process;
      rows.push({
        node,
        process: node.kind === 'assistantMessage'
          ? process
          : node.kind === 'turnTail'
            ? tailProcess
            : undefined,
      });
    }
  }
  return rows;
}
