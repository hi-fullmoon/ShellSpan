import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { AiConversation } from '../workspace/ai-conversation';
import { projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import type { AiCompactionNode, AiConversationNode, AiToolNode, AiTurnProcessNode } from '@/lib/ai/conversation-node';
import type { AgentSessionEvent } from '@/types/agent-session';
import capture from '@/tests/fixtures/compaction-progress.json';
import { projectAgentActivity } from '@/lib/ai/agent-session-projection';

const traces = capture as unknown as Record<'completed' | 'failed' | 'cancelled', readonly AgentSessionEvent[]>;
const nodes = (events: readonly AgentSessionEvent[]) => projectAgentChatNodes(events).filter(node => node.kind !== 'systemPrompt' && node.kind !== 'userMessage');
afterEach(cleanup);

it.each(['zh-CN', 'en-US'] as const)('shows preparation progress before turn admission in %s', async locale => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const events = traces.completed;
  const start = events.findIndex(event => event.type === 'compaction/start');
  const progress = events.slice(start, start + 1);
  expect(progress.some(event => event.type === 'turn/start' || event.type === 'agent/status')).toBe(false);
  const { container, rerender } = render(<AiConversation nodes={nodes(progress)} status={projectAgentActivity(progress).status} throughSeq={null} />);
  expect(container.querySelector('[data-ai-compaction-status]')).toHaveAttribute('aria-busy', 'true');
  expect(container).toHaveTextContent(locale === 'zh-CN' ? '正在压缩上下文' : 'Compacting context');
  const settled = events.slice(start);
  rerender(<AiConversation nodes={nodes(settled)} status={projectAgentActivity(settled).status} throughSeq={null} />);
  expect(container.querySelector('[data-ai-compaction-status]')).toHaveAttribute('data-ai-compaction-status', 'completed');
  expect(container.querySelector('[data-ai-compaction-status] [data-slot="spinner"]')).toBeNull();
});

it.each(['zh-CN', 'en-US'] as const)('shows live progress then recorded outcomes in %s', async locale => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  for (const state of ['completed', 'failed', 'cancelled'] as const) {
    const events = traces[state];
    const start = events.findIndex(event => event.type === 'compaction/start');
    const active = events.slice(0, start + 1);
    const { container, rerender, unmount } = render(<AiConversation nodes={nodes(active)} status={projectAgentActivity(active).status} throughSeq={null} />);
    const row = container.querySelector('[data-ai-compaction-status]');
    expect(row).toHaveAttribute('aria-busy', 'true');
    expect(row).toHaveAttribute('role', 'status');
    expect(row).toHaveTextContent(locale === 'zh-CN' ? '正在压缩上下文' : 'Compacting context');
    expect(row?.querySelector('[data-slot="spinner"]')).toBeInTheDocument();
    expect(container.querySelector('[data-ai-running-indicator]')).toBeNull();
    rerender(<AiConversation nodes={nodes(events)} status="idle" throughSeq={null} />);
    expect(row).toHaveAttribute('data-ai-compaction-status', state);
    expect(row).toHaveAttribute('aria-busy', 'false');
    expect(row?.querySelector('[data-slot="spinner"]')).toBeNull();
    expect(row?.querySelector('[data-ai-compaction-duration]')).toHaveTextContent(locale === 'zh-CN' ? '用时' : 'Took');
    expect(container).not.toHaveTextContent(locale === 'zh-CN' ? '正在压缩上下文' : 'Compacting context');
    unmount();
  }
});

it('updates actual elapsed time and ends stale progress when execution stops', async () => {
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
  const events = traces.completed;
  const start = events.findIndex(event => event.type === 'compaction/start');
  const active = nodes(events.slice(0, start + 1));
  const { container, rerender } = render(<AiConversation nodes={active} status="running" throughSeq={null} />);
  const duration = container.querySelector('[data-ai-compaction-duration]');
  const initial = duration?.textContent;
  await waitFor(() => expect(duration?.textContent).not.toBe(initial), { timeout: 2500 });
  for (const status of ['idle', 'failed', 'cancelled'] as const) {
    rerender(<AiConversation nodes={active} status={status} throughSeq={null} />);
    expect(container.querySelector('[data-ai-compaction-status="running"]')).toBeNull();
    expect(container.querySelector('[data-ai-compaction-status] [data-slot="spinner"]')).toBeNull();
    expect(container.querySelector('[data-ai-compaction-duration]')).toBeNull();
  }
});

function makeInTurnTool(sessionId: string, turnId: string, seq: number, callId: string): AiToolNode {
  return {
    kind: 'tool',
    key: `tool:${callId}`,
    callId,
    name: 'read_file',
    nativeName: 'read_file',
    title: null,
    summary: `/tmp/file-${seq}.md`,
    sourceKind: 'agent',
    sessionId,
    turnId,
    stepId: `step-${seq}`,
    firstSeq: seq,
    lastSeq: seq,
    timestamp: '2026-12-17T06:00:00.000Z',
    state: 'succeeded',
    effect: 'readOnly',
    detailRef: { kind: 'agentTool', sessionId, callId },
    evidenceRefs: [],
    input: { path: `/tmp/file-${seq}.md` },
    output: { ok: true },
    error: null,
    durationMs: 120,
    target: null,
    idempotency: 'yes',
    approval: null,
  };
}

function makeInTurnCompaction(
  sessionId: string,
  turnId: string,
  seq: number,
  compactionId: string,
  state: AiCompactionNode['state'],
  durationMs: number | null,
): AiCompactionNode {
  return {
    kind: 'compaction',
    key: `compaction:${compactionId}`,
    compactionId,
    sourceKind: 'agent',
    sessionId,
    turnId,
    stepId: `step-${seq}`,
    firstSeq: seq,
    lastSeq: seq,
    timestamp: '2026-12-17T06:00:05.000Z',
    startedAtUnixMs: state === 'running' ? Date.now() - 2_000 : 1_797_487_200_000,
    durationMs,
    state,
  };
}

it.each(['zh-CN', 'en-US'] as const)('folds in-turn compactions into Process complete and preserves chronological order in %s', async locale => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const sessionId = `session-in-turn-${locale}`;
  const turnId = 'turn-in-process';
  const tool1 = makeInTurnTool(sessionId, turnId, 1, 'call-1');
  const compact1 = makeInTurnCompaction(sessionId, turnId, 2, 'cmp-1', 'completed', 5_000);
  const tool2 = makeInTurnTool(sessionId, turnId, 3, 'call-2');
  const compact2 = makeInTurnCompaction(sessionId, turnId, 4, 'cmp-2', 'completed', 12_000);
  const process: AiTurnProcessNode = {
    kind: 'turnProcess',
    key: 'turn-process:turn-in-process',
    sourceKind: 'agent',
    sessionId,
    turnId: 'turn-in-process',
    stepId: null,
    firstSeq: 0,
    lastSeq: 5,
    timestamp: '2026-12-17T06:00:00.000Z',
    status: 'completed',
    answerGeneration: 'req-1',
    hasStartBoundary: true,
    hasEndBoundary: true,
    hasFinalAnswer: true,
    children: [tool1, compact1, tool2, compact2],
    childKeys: [tool1.key, compact1.key, tool2.key, compact2.key],
  };
  const conversationNodes: AiConversationNode[] = [
    process,
    {
      kind: 'assistantMessage',
      key: 'assistant:final',
      sourceKind: 'agent',
      sessionId,
      turnId: 'turn-in-process',
      stepId: 'step-5',
      firstSeq: 5,
      lastSeq: 5,
      timestamp: '2026-12-17T06:00:20.000Z',
      messageId: 'msg-final',
      requestId: 'req-1',
      blocks: [{ type: 'text', text: 'Done.' }],
      state: 'completed',
    },
  ];

  const { container } = render(<AiConversation nodes={conversationNodes} status="idle" throughSeq={5} />);
  const trigger = container.querySelector('.ai-turn-process-trigger') as HTMLButtonElement | null;
  expect(trigger).not.toBeNull();
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(trigger).toHaveTextContent(locale === 'zh-CN' ? '2 次上下文压缩' : '2 compactions');

  const ownedCompactionRows = container.querySelectorAll(
    '[data-ai-process-owner="turn-process:turn-in-process"] [data-ai-process-child="compaction"]',
  );
  expect(ownedCompactionRows).toHaveLength(2);
  for (const row of ownedCompactionRows) {
    expect(row.closest('.ai-conversation-row-panel')).toHaveAttribute('hidden');
  }
  expect(container.querySelectorAll('.ai-conversation-row:not([data-ai-process-owner]) [data-ai-compaction-status]')).toHaveLength(0);

  fireEvent.click(trigger!);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  for (const row of ownedCompactionRows) {
    expect(row.closest('.ai-conversation-row-panel')).not.toHaveAttribute('hidden');
  }
  const orderedKeys = Array.from(
    container.querySelectorAll('[data-ai-process-owner="turn-process:turn-in-process"] [data-ai-process-child-key]'),
  ).map(element => element.getAttribute('data-ai-process-child-key'));
  expect(orderedKeys).toEqual([tool1.key, compact1.key, tool2.key, compact2.key]);
});

it.each(['zh-CN', 'en-US'] as const)('surfaces active in-turn compaction in the live process header and clears stale progress when stopped in %s', async locale => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const sessionId = `session-live-${locale}`;
  const turnId = 'turn-live';
  const tool1 = makeInTurnTool(sessionId, turnId, 1, 'call-live-1');
  const activeCompaction = makeInTurnCompaction(sessionId, turnId, 2, 'cmp-live', 'running', null);
  const process: AiTurnProcessNode = {
    kind: 'turnProcess',
    key: 'turn-process:turn-live',
    sourceKind: 'agent',
    sessionId,
    turnId: 'turn-live',
    stepId: null,
    firstSeq: 0,
    lastSeq: 2,
    timestamp: '2026-12-17T06:00:00.000Z',
    status: 'running',
    answerGeneration: 'req-live',
    hasStartBoundary: true,
    hasEndBoundary: false,
    hasFinalAnswer: false,
    children: [tool1, activeCompaction],
    childKeys: [tool1.key, activeCompaction.key],
  };

  const { container, rerender } = render(<AiConversation nodes={[process]} status="running" throughSeq={2} />);
  const liveSummary = container.querySelector('.ai-turn-process-trigger .ai-disclosure-summary');
  expect(liveSummary).toHaveAttribute('data-ai-live-action', '');
  expect(liveSummary).toHaveTextContent(locale === 'zh-CN' ? '正在压缩上下文' : 'Compacting context');
  expect(container.querySelector('[data-ai-running-indicator]')).toBeNull();
  const compactionRow = container.querySelector('[data-ai-process-owner="turn-process:turn-live"] [data-ai-compaction-status]');
  expect(compactionRow).toHaveAttribute('data-ai-compaction-status', 'running');
  expect(compactionRow).toHaveAttribute('aria-busy', 'true');

  rerender(<AiConversation nodes={[process]} status="idle" throughSeq={2} />);
  expect(container.querySelector('[data-ai-compaction-status="running"]')).toBeNull();
  expect(container.querySelector('[data-ai-compaction-status]')).toHaveAttribute('data-ai-compaction-status', 'cancelled');
  expect(container.querySelector('.ai-turn-process-trigger [data-ai-live-action]')).toBeNull();
});

it.each(['zh-CN', 'en-US'] as const)('renders standalone completed compaction as a separator boundary while keeping in-turn compaction compact in %s', async locale => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const standalone = makeInTurnCompaction('session-boundary', 'manual-compact-turn-1', 1, 'cmp-standalone', 'completed', 5_000);
  const { container, unmount } = render(<AiConversation nodes={[standalone]} status="idle" throughSeq={1} />);
  const standaloneMarker = container.querySelector('[data-ai-compaction-status="completed"]');
  expect(standaloneMarker).toHaveAttribute('data-variant', 'separator');
  expect(standaloneMarker).toHaveAttribute('data-ai-compaction-boundary', 'true');
  expect(standaloneMarker).toHaveTextContent('·');
  expect(standaloneMarker?.querySelector('[data-ai-compaction-duration]')).toHaveTextContent(
    locale === 'zh-CN' ? '用时 5秒' : 'Took 5s',
  );
  unmount();

  const tool1 = makeInTurnTool('session-boundary', 'turn-1', 1, 'call-1');
  const inTurn = makeInTurnCompaction('session-boundary', 'turn-1', 2, 'cmp-in-turn', 'completed', 4_000);
  const process: AiTurnProcessNode = {
    kind: 'turnProcess',
    key: 'turn-process:turn-1',
    sourceKind: 'agent',
    sessionId: 'session-boundary',
    turnId: 'turn-1',
    stepId: null,
    firstSeq: 0,
    lastSeq: 3,
    timestamp: '2026-12-17T06:00:00.000Z',
    status: 'completed',
    answerGeneration: 'req-1',
    hasStartBoundary: true,
    hasEndBoundary: true,
    hasFinalAnswer: true,
    children: [tool1, inTurn],
    childKeys: [tool1.key, inTurn.key],
  };
  const { container: inTurnContainer } = render(<AiConversation nodes={[process]} status="idle" throughSeq={3} />);
  const inTurnMarker = inTurnContainer.querySelector('[data-ai-compaction-status="completed"]');
  expect(inTurnMarker).toHaveAttribute('data-variant', 'default');
  expect(inTurnMarker).not.toHaveAttribute('data-ai-compaction-boundary');
});

it.each(['zh-CN', 'en-US'] as const)('displays estimated token range with accessible tooltip when present and omits it for legacy records in %s', async locale => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const withTokens: AiCompactionNode = {
    ...makeInTurnCompaction('session-tokens', 'manual-compact-turn-1', 1, 'cmp-tokens', 'completed', 5_000),
    beforeInputTokens: 180_400,
    afterInputTokens: 24_200,
  };
  const { container, rerender } = render(<AiConversation nodes={[withTokens]} status="idle" throughSeq={1} />);
  const tokensEl = container.querySelector('[data-ai-compaction-tokens]');
  expect(tokensEl).not.toBeNull();
  expect(tokensEl).toHaveTextContent('~180K → ~24.2K');
  expect(tokensEl).not.toHaveAttribute('title');
  expect(tokensEl).toHaveAttribute(
    'aria-label',
    locale === 'zh-CN'
      ? '估算上下文：~180K → ~24.2K tokens（下次模型响应后确认）'
      : 'Estimated context: ~180K → ~24.2K tokens (confirmed on next model response)',
  );

  // Legacy completed record without token counts omits the token range cleanly.
  const legacy = makeInTurnCompaction('session-tokens', 'manual-compact-turn-2', 2, 'cmp-legacy', 'completed', 3_000);
  rerender(<AiConversation nodes={[legacy]} status="idle" throughSeq={2} />);
  expect(container.querySelector('[data-ai-compaction-tokens]')).toBeNull();
});
