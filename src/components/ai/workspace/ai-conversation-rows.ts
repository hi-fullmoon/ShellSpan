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

export function isHiddenContextInjection(node: AiConversationNode): boolean {
  if (node.kind !== 'contextInjection') return false;
  return node.provenance.kind === 'runtime'
    || node.provenance.kind === 'agent-instructions'
    || node.provenance.kind === 'skill-catalog';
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

function mergeReasoningNodes(
  nodes: readonly AiConversationNodeOf<'reasoning'>[],
): AiConversationNodeOf<'reasoning'> {
  if (nodes.length === 1) return nodes[0];
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  let content = '';
  for (const item of nodes) {
    if (!item.content) continue;
    if (!content) {
      content = item.content;
    } else {
      const trimmedPrev = content.trimEnd();
      const trimmedNext = item.content.trimStart();
      if (!trimmedPrev) {
        content = item.content;
      } else if (trimmedNext) {
        content = `${trimmedPrev}\n\n${trimmedNext}`;
      }
    }
  }

  let priorDurationMs = 0;
  for (let index = 0; index < nodes.length - 1; index += 1) {
    const duration = nodes[index].durationMs;
    if (typeof duration === 'number') priorDurationMs += duration;
  }

  let durationMs: number | null;
  let startedAtUnixMs = first.startedAtUnixMs;
  if (last.state === 'streaming') {
    durationMs = null;
    if (typeof last.startedAtUnixMs === 'number') {
      startedAtUnixMs = last.startedAtUnixMs - priorDurationMs;
    }
  } else {
    let totalDurationMs = 0;
    let hasDuration = false;
    for (const item of nodes) {
      if (typeof item.durationMs === 'number') {
        totalDurationMs += item.durationMs;
        hasDuration = true;
      }
    }
    durationMs = hasDuration ? totalDurationMs : null;
  }

  return {
    ...first,
    lastSeq: last.lastSeq,
    requestId: last.requestId,
    summary: first.summary || last.summary,
    content,
    state: last.state,
    startedAtUnixMs,
    durationMs,
  };
}

const groupedChildrenCache = new WeakMap<readonly AiTurnProcessChildNode[], AiGroupedTurnProcessEntry[]>();
const processChildKeysCache = new WeakMap<readonly AiGroupedTurnProcessEntry[], readonly string[]>();

export function groupTurnProcessChildren(
  children: readonly AiTurnProcessChildNode[],
): AiGroupedTurnProcessEntry[] {
  const cached = groupedChildrenCache.get(children);
  if (cached) return cached;
  const entries: AiGroupedTurnProcessEntry[] = [];
  let toolRun: AiConversationNodeOf<'tool'>[] = [];
  let reasoningRun: AiConversationNodeOf<'reasoning'>[] = [];
  const flushToolRun = (): void => {
    if (toolRun.length === 0) return;
    if (toolRun.length >= 2) {
      entries.push({ node: toolRun[0], groupedTools: toolRun });
    } else {
      entries.push({ node: toolRun[0] });
    }
    toolRun = [];
  };
  const flushReasoningRun = (): void => {
    if (reasoningRun.length === 0) return;
    entries.push({ node: mergeReasoningNodes(reasoningRun) });
    reasoningRun = [];
  };
  for (const child of children) {
    if (
      isHiddenTurnProcessTool(child, children)
      || isHiddenApprovalMarker(child)
      || isHiddenContextInjection(child)
    ) {
      continue;
    }
    if (child.kind === 'reasoning') {
      flushToolRun();
      reasoningRun.push(child);
    } else if (isGroupableReadOnlyTool(child)) {
      flushReasoningRun();
      toolRun.push(child);
    } else {
      flushReasoningRun();
      flushToolRun();
      entries.push({ node: child });
    }
  }
  flushReasoningRun();
  flushToolRun();
  groupedChildrenCache.set(children, entries);
  return entries;
}

const tailProcessCache = new WeakMap<
  AiConversationNodeOf<'turnProcess'>,
  { readonly segments: readonly AiConversationNodeOf<'turnProcess'>[]; readonly merged: AiConversationNodeOf<'turnProcess'> }
>();

function mergedTailProcess(
  process: AiConversationNodeOf<'turnProcess'>,
  turnProcesses: readonly AiConversationNodeOf<'turnProcess'>[],
): AiConversationNodeOf<'turnProcess'> {
  const cached = tailProcessCache.get(process);
  if (
    cached
    && cached.segments.length === turnProcesses.length
    && cached.segments.every((segment, index) => segment === turnProcesses[index])
  ) {
    return cached.merged;
  }
  const merged: AiConversationNodeOf<'turnProcess'> = {
    ...process,
    firstSeq: turnProcesses[0].firstSeq,
    hasStartBoundary: turnProcesses[0].hasStartBoundary,
    children: turnProcesses.flatMap((segment) => segment.children),
    childKeys: turnProcesses.flatMap((segment) => segment.childKeys),
  };
  tailProcessCache.set(process, { segments: [...turnProcesses], merged });
  return merged;
}

/** Keep message keys and parents stable when streamed text becomes tool-bearing progress. */
export function conversationRows(nodes: readonly AiConversationNode[]): AiConversationRow[] {
  const rows: AiConversationRow[] = [];
  let process: AiConversationNodeOf<'turnProcess'> | undefined;
  let turnProcesses: AiConversationNodeOf<'turnProcess'>[] = [];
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
      const tailProcess = node.kind === 'turnTail' && process && turnProcesses.length > 1
        ? mergedTailProcess(process, turnProcesses)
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
