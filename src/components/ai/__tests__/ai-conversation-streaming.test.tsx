import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { AiConversation } from '../workspace/ai-conversation';
import { AiConversationNodeSeat } from '../workspace/ai-conversation-node-seat';
import { projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import { agentSessionBaselineScenarios } from '@/tests/fixtures/agent-session-baseline';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import skillsCapture from '@/tests/fixtures/agent-skills-runtime.json';
import { conversationFoldRecording } from '@/tests/fixtures/conversation-fold-runtime';
import type { AgentSessionEvent } from '@/types/agent-session';
import { inboxTimelineEvidence } from '@/tests/fixtures/agent-inbox-timeline';
import { withOptimisticConversationNodes } from '@/lib/ai/optimistic-submission';

afterEach(cleanup);

it('preserves the outgoing bubble on receipt and leaves committed history unanimated', async () => {
  await initI18n('en-US');
  const committed = projectAgentChatNodes(skillsCapture as unknown as AgentSessionEvent[])
    .find(node => node.kind === 'userMessage');
  if (!committed || committed.kind !== 'userMessage') throw new Error('Recorded user input is required');
  const pending = withOptimisticConversationNodes([], [{
    clientOperationId: committed.clientSubmissionId ?? committed.messageId,
    sessionId: committed.sessionId, scopeKey: 'send-animation', expectedNextSeq: null,
    delivery: 'pending', mode: 'nextTurn', startsTurn: true,
    content: committed.content, createdAtUnixMs: 0,
  }], 'send-animation', committed.sessionId);
  const view = render(<AiConversation nodes={pending} status="running" throughSeq={null} />);
  const bubble = view.container.querySelector('.ai-message-bubble-user');
  expect(bubble).toHaveClass('ai-user-bubble-enter');
  view.rerender(<AiConversation nodes={[committed]} status="running" throughSeq={null} />);
  expect(view.container.querySelector('.ai-message-bubble-user')).toBe(bubble);
  expect(bubble).toHaveClass('ai-user-bubble-enter');
  view.unmount();
  const history = render(<AiConversation nodes={[committed]} status="completed" throughSeq={null} />);
  expect(history.container.querySelector('.ai-message-bubble-user')).not.toHaveClass('ai-user-bubble-enter');
});

it('keeps the turn anchor when recorded steering arrives and advances it for the next question', async () => {
  await initI18n('en-US');
  const { events } = inboxTimelineEvidence;
  const correction = events.findIndex(event => event.type === 'user/message' && event.data.message.messageId === 'correction');
  const { container, rerender } = render(<AiConversation
    nodes={projectAgentChatNodes(events.slice(0, correction))} status="running" throughSeq={null} />);
  const anchors = () => [...container.querySelectorAll<HTMLElement>('[data-scroll-anchor="true"]')]
    .map(element => element.dataset.messageId);
  expect(anchors()).toEqual(['user:initial']);
  rerender(<AiConversation nodes={projectAgentChatNodes(events.slice(0, correction + 1))} status="running" throughSeq={null} />);
  expect(anchors()).toEqual(['user:initial']);
  rerender(<AiConversation nodes={projectAgentChatNodes(events)} status="running" throughSeq={null} />);
  expect(anchors()).toEqual(['user:new-turn-step']);
});

it('keeps processing through recorded output until the runtime settles, preserving the completed footer', async () => {
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
  const events = skillsCapture as unknown as AgentSessionEvent[];
  const end = events.findIndex(event => event.type === 'turn/end');
  const message = events.map(event => event.type).lastIndexOf('assistant/message');
  expect(message).toBeLessThan(end);
  const at = (length: number) => projectAgentChatNodes(events.slice(0, length));
  const { container, rerender } = render(
    <AiConversation nodes={at(message + 1)} status="running" throughSeq={events[message].seq} />,
  );
  expect(container.querySelectorAll('[data-ai-running-indicator]')).toHaveLength(1);
  expect(container.querySelector('[data-ai-running-indicator]')).toHaveTextContent('Processing');
  expect(container.querySelector('[data-ai-running-indicator] [data-slot="spinner"]')).toBeInTheDocument();
  expect(container.querySelector('.ai-assistant-actions')).toBeNull();
  expect(container.querySelector('[data-ai-node-kind="turnTail"]')).toBeNull();
  expect(container.querySelector('[data-message-scroller-spacer]')).not.toHaveClass('hidden');

  const nodes = at(end + 1);
  rerender(<AiConversation nodes={nodes} status="running" throughSeq={events[end].seq} />);
  const footer = container.querySelector('[data-ai-node-kind="turnTail"]');
  expect(footer).toBeInTheDocument();
  // A committed turn boundary can arrive before the session's running status settles.
  expect(container.querySelectorAll('[data-ai-running-indicator]')).toHaveLength(1);
  expect(container.querySelector('[data-slot="message-scroller-button"] .ai-scroll-loading')).toBeNull();
  expect(container.querySelector('[data-message-scroller-spacer]')).not.toHaveClass('hidden');
  rerender(<AiConversation nodes={nodes} status="idle" throughSeq={events[end].seq} />);
  expect(container.querySelector('[data-ai-node-kind="turnTail"]')).toBe(footer);
  expect(container.querySelector('[data-ai-running-indicator]')).toBeNull();

  rerender(<AiConversation nodes={nodes} status="running" pending throughSeq={events[end].seq} />);
  expect(container.querySelectorAll('[data-ai-running-indicator]')).toHaveLength(1);
  expect(container.querySelector('[data-ai-running-indicator]')).toHaveTextContent('Processing');
  expect(container.querySelector('[data-slot="message-scroller-button"] .ai-scroll-loading')).toBeInTheDocument();
  expect(container.querySelector('[data-message-scroller-spacer]')).not.toHaveClass('hidden');
  rerender(<AiConversation nodes={nodes} status="completed" throughSeq={events[end].seq} />);
  expect(container.querySelector('[data-ai-processing]')).toBeNull();
  expect(container.querySelector('[data-ai-node-kind="turnTail"]')).toBe(footer);
});

it('keeps standalone message actions when no complete turn boundary is available', async () => {
  await initI18n('en-US');
  const events = skillsCapture as unknown as AgentSessionEvent[];
  const message = events.map(event => event.type).lastIndexOf('assistant/message');
  const nodes = projectAgentChatNodes(events.slice(0, message + 1));
  const { container, rerender } = render(<AiConversation nodes={nodes} status="running" throughSeq={null} />);
  expect(container.querySelector('.ai-assistant-actions')).toBeNull();
  // The same message can be rendered outside its parent turn, e.g. a partial
  // history page. Its fallback copy action must remain available there.
  rerender(<AiConversation nodes={nodes.filter(node => node.kind !== 'turnProcess')} status="idle" throughSeq={null} />);
  expect(container.querySelector('.ai-assistant-actions')).toBeInTheDocument();
  rerender(<AiConversation nodes={nodes} status="failed" throughSeq={null} />);
  expect(container.querySelector('.ai-assistant-actions')).toBeInTheDocument();
});

it('animates the latest-message button only while generating or submitting', async () => {
  await initI18n('en-US');
  const { container, rerender } = render(<AiConversation nodes={[]} status="running" throughSeq={null} />);
  const spinner = () => container.querySelector('[data-slot="message-scroller-button"] .ai-scroll-loading');
  expect(spinner()).toBeInTheDocument();
  for (const status of ['waiting', 'completed', 'failed', 'cancelled'] as const) {
    rerender(<AiConversation nodes={[]} status={status} throughSeq={null} />);
    expect(spinner()).not.toBeInTheDocument();
  }
  rerender(<AiConversation nodes={[]} status="completed" pending throughSeq={null} />);
  expect(spinner()).toBeInTheDocument();
});

it('preserves the process panel, focus and disclosure state across model requests', async () => {
  await initI18n('en-US');
  const { events } = agentSessionBaselineScenarios['retry-success'];
  const requests = events.flatMap((event, index) => event.type === 'request/header' ? [index] : []);
  expect(requests).toHaveLength(2);
  const processAt = (length: number) => {
    const node = projectAgentChatNodes(events.slice(0, length)).find((node) => node.kind === 'turnProcess');
    if (!node) throw new Error('Expected a projected process panel');
    return node;
  };
  const before = processAt(requests[1]);
  const next = processAt(requests[1] + 1);
  expect(next.answerGeneration).not.toBe(before.answerGeneration);
  const { container, rerender } = render(<AiConversationNodeSeat node={before} />);
  const panel = container.querySelector('.ai-turn-process')!;
  const trigger = container.querySelector<HTMLButtonElement>('.ai-turn-process-trigger')!;
  trigger.focus();
  rerender(<AiConversationNodeSeat node={next} />);
  expect(container.querySelector('.ai-turn-process')).toBe(panel);
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(trigger);
  rerender(<AiConversationNodeSeat node={processAt(events.length)} />);
  expect(container.querySelector('.ai-turn-process')).toBe(panel);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

it('lays out every row immediately after history has been paged', async () => {
  await initI18n('en-US');
  const { events } = agentSessionBaselineScenarios.pagination;
  const nodes = projectAgentChatNodes(events);
  const { container } = render(<AiConversation nodes={nodes} status="completed" throughSeq={null} />);
  nodes.forEach((node) => {
    const row = Array.from(container.querySelectorAll<HTMLElement>('[data-ai-node-key]'))
      .find((element) => element.dataset.aiNodeKey === node.key)!
      .closest('[data-slot="message-scroller-item"]');
    expect(row).toHaveClass('[content-visibility:visible]', '[contain-intrinsic-size:none]');
  });
});

it('shows processing before the first Agent output and preserves waiting and Ask feedback', async () => {
  useAppStore.setState({ locale: 'zh-CN' });
  await initI18n('zh-CN');
  const user = projectAgentChatNodes(skillsCapture as unknown as AgentSessionEvent[]).find(node => node.kind === 'userMessage');
  if (!user) throw new Error('Recorded session must contain a committed user input');
  const { container, rerender } = render(
    <AiConversation nodes={[]} status="running" throughSeq={null} />,
  );
  expect(container.querySelectorAll('[data-ai-running-indicator]')).toHaveLength(1);
  expect(container.querySelector('[data-ai-running-indicator]')).toHaveTextContent('处理中');
  expect(container.querySelector('[data-ai-running-indicator] [data-slot="spinner"]')).toBeInTheDocument();
  expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();

  rerender(<AiConversation nodes={[user]} status="running" pending throughSeq={null} />);
  expect(container.querySelector('[data-ai-running-indicator]')).toBeNull();
  expect(container.querySelectorAll('[data-ai-thinking-indicator]')).toHaveLength(1);
  expect(container.querySelector('[data-ai-thinking-indicator] .shimmer')?.textContent).toBe('处理中');
  expect(container.querySelector('[data-ai-thinking-indicator] [data-slot="spinner"]')).toBeInTheDocument();

  rerender(<AiConversation nodes={[]} status="idle" pending throughSeq={null} />);
  expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();

  rerender(<AiConversation nodes={[]} status="failed" throughSeq={null} />);
  expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();

  rerender(<AiConversation nodes={[]} status="waiting" throughSeq={null} />);
  expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();
  const waiting = container.querySelector('[data-ai-running-indicator]');
  expect(waiting).toHaveAttribute('role', 'status');
  expect(waiting).toHaveAttribute('aria-live', 'polite');
  expect(waiting).toHaveTextContent('等待中（未提供原因）');
  expect(waiting?.querySelector('[data-slot="spinner"]')).toBeNull();
  expect(waiting?.closest('[data-slot="message-scroller-item"]'))
    .toHaveClass('[content-visibility:visible]', '[contain-intrinsic-size:none]');
  rerender(<AiConversation nodes={[]} status="running" runningIndicator="ask" throughSeq={null} />);
  expect(container.querySelector('[data-ai-thinking-indicator] .shimmer')).toHaveTextContent('思考中…');
  expect(container.querySelector('[data-ai-thinking-indicator] [data-slot="spinner"]')).toBeNull();
  rerender(<AiConversation nodes={[]} status="running" runningIndicator="none" throughSeq={null} />);
  expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();
});

it.each([['en-US', 'Processing'], ['zh-CN', '处理中']] as const)('keeps the processing status consistent through recorded output in %s', async (locale, label) => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const events = skillsCapture as unknown as AgentSessionEvent[];
  const firstOutput = events.findIndex((_, index) => projectAgentChatNodes(events.slice(0, index + 1))
    .some(node => node.kind === 'turnProcess' && node.children.some(child => child.kind === 'contextInjection'
      && child.provenance.kind === 'skill-invocation')));
  expect(firstOutput).toBeGreaterThan(0);
  const { container, rerender } = render(<AiConversation
    nodes={projectAgentChatNodes(events.slice(0, firstOutput))}
    status="running" throughSeq={events[firstOutput - 1].seq} />);
  expect(container.querySelector('[data-ai-thinking-indicator]')).toBeInTheDocument();
  expect(container.querySelector('[data-ai-thinking-indicator] .shimmer')?.textContent).toBe(label);
  rerender(<AiConversation nodes={projectAgentChatNodes(events.slice(0, firstOutput + 1))}
    status="running" throughSeq={events[firstOutput].seq} />);
  expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();
  const trigger = container.querySelector('.ai-turn-process-trigger');
  expect(trigger).toHaveAttribute('aria-label', label);
  expect(trigger?.querySelector('.shimmer')?.textContent).toBe(label);
  expect(trigger?.querySelector('[data-slot="spinner"]')).toBeInTheDocument();
  fireEvent.click(trigger!);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(trigger!);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  rerender(<AiConversation nodes={projectAgentChatNodes(events)}
    status="running" throughSeq={events[events.length - 1].seq} />);
  expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();
});

it('opens completed history without top-anchoring and anchors newly submitted turns without trimming multi-row leading processes', async () => {
  await initI18n('en-US');
  const baseNodes = projectAgentChatNodes(skillsCapture as unknown as AgentSessionEvent[]);
  const processTemplate = baseNodes.find((node) => node.kind === 'turnProcess' && node.children.length >= 2);
  const userTemplate = baseNodes.find((node) => node.kind === 'userMessage');
  if (!processTemplate || processTemplate.kind !== 'turnProcess' || !userTemplate || userTemplate.kind !== 'userMessage') {
    throw new Error('Recorded fixture must contain a user message and multi-child turn process');
  }

  // Build an 80-node completed conversation starting with a multi-child turnProcess.
  const historyNodes = [
    { ...processTemplate, key: 'turn-process:leading', turnId: 'turn-leading' },
    ...Array.from({ length: 79 }, (_, index) => ({
      ...userTemplate,
      key: `user:hist-${index}`,
      messageId: `hist-${index}`,
      clientSubmissionId: undefined,
      turnId: `turn-hist-${index}`,
      content: `Historical message ${index}`,
      delivery: 'committed' as const,
    })),
  ];

  const { container, rerender } = render(
    <AiConversation nodes={historyNodes} status="completed" throughSeq={80} />,
  );
  // Opening a completed historical session starts unanchored at the bottom.
  expect(container.querySelectorAll('[data-scroll-anchor="true"]')).toHaveLength(0);
  expect(container.querySelector('[data-message-scroller-spacer]')).toHaveClass('hidden');
  const initialRowCount = container.querySelectorAll('[data-slot="message-scroller-item"]').length;

  const submitted = withOptimisticConversationNodes(historyNodes, [{
    clientOperationId: 'fresh-question',
    sessionId: userTemplate.sessionId,
    scopeKey: 'scroll-window',
    expectedNextSeq: 81,
    delivery: 'pending',
    mode: 'nextTurn',
    startsTurn: true,
    content: 'Show me the latest system logs',
    createdAtUnixMs: Date.now(),
  }], 'scroll-window', userTemplate.sessionId);

  rerender(<AiConversation nodes={submitted} status="running" throughSeq={80} />);
  const nextRowCount = container.querySelectorAll('[data-slot="message-scroller-item"]').length;
  // Must not drop the leading multi-row process on the submit commit, so the scroller sees an append.
  expect(nextRowCount).toBeGreaterThan(initialRowCount);
  const anchored = [...container.querySelectorAll<HTMLElement>('[data-scroll-anchor="true"]')];
  expect(anchored.map((item) => item.dataset.messageId)).toEqual(['user:fresh-question']);
  expect(container.querySelector('[data-message-scroller-spacer]')).not.toHaveClass('hidden');

  // Completing a short turn keeps the anchor and spacer so the new message does not snap back down.
  const committed = [
    ...historyNodes,
    {
      ...userTemplate,
      key: 'user:fresh-question',
      messageId: 'fresh-question',
      clientSubmissionId: 'fresh-question',
      turnId: 'turn-fresh',
      content: 'Show me the latest system logs',
      delivery: 'committed' as const,
    },
  ];
  rerender(<AiConversation nodes={committed} status="completed" throughSeq={81} />);
  expect([...container.querySelectorAll<HTMLElement>('[data-scroll-anchor="true"]')].map((item) => item.dataset.messageId))
    .toEqual(['user:fresh-question']);
  expect(container.querySelector('[data-message-scroller-spacer]')).not.toHaveClass('hidden');
});

it('omits an empty process header during direct-answer streaming while keeping recovery processing visible', async () => {
  useAppStore.setState({ locale: 'zh-CN' });
  await initI18n('zh-CN');
  const directEvents = conversationFoldRecording.direct.events;
  const firstChunk = directEvents.findIndex((event) => event.type === 'assistant/chunk');
  const userTemplate = projectAgentChatNodes(skillsCapture as unknown as AgentSessionEvent[])
    .find((node) => node.kind === 'userMessage');
  if (!userTemplate || userTemplate.kind !== 'userMessage') throw new Error('Recorded user input is required');
  const directTurnId = directEvents[0]?.turnId ?? 'direct-turn';
  const directSessionId = directEvents[0]?.sessionId ?? 'direct-session';
  const user = {
    ...userTemplate,
    key: 'user:direct-ping',
    sessionId: directSessionId,
    turnId: directTurnId,
    messageId: 'direct-ping',
    clientSubmissionId: undefined,
    content: 'ping',
    delivery: 'committed' as const,
  };

  // Before the first chunk, an empty turnProcess row hosts the 24px processing indicator.
  const waitingNodes = [user, ...projectAgentChatNodes(directEvents.slice(0, firstChunk))];
  const { container, rerender } = render(
    <AiConversation nodes={waitingNodes} status="running" throughSeq={directEvents[firstChunk - 1]?.seq ?? null} />,
  );
  const thinking = container.querySelector('[data-ai-thinking-indicator]');
  expect(thinking).toBeInTheDocument();
  expect(thinking).toHaveClass('min-h-6');
  expect(container.querySelector('.ai-turn-process-trigger')).toBeNull();

  // During direct streaming, no empty process header or process-prose gap is inserted above the answer.
  const streamingNodes = [user, ...projectAgentChatNodes(directEvents.slice(0, firstChunk + 1))];
  rerender(
    <AiConversation nodes={streamingNodes} status="running" throughSeq={directEvents[firstChunk]?.seq ?? null} />,
  );
  expect(container.querySelector('.ai-turn-process-trigger')).toBeNull();
  expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();
  expect(container.querySelector('[data-ai-running-indicator]')).toBeNull();
  const streamingSeat = container.querySelector('[data-ai-node-kind="assistantMessage"]')
    ?.closest('[data-slot="message-scroller-item"]');
  expect(streamingSeat).toHaveClass('ai-conversation-assistant-item');
  expect(streamingSeat).not.toHaveClass('ai-conversation-process-prose');

  // A partial failure before any visible process child retains a trailing processing indicator while running.
  const partialFailedNodes = streamingNodes.map((node) => (
    node.kind === 'assistantMessage'
      ? { ...node, state: 'failed' as const, partialReason: 'requestFailed' as const }
      : node
  ));
  rerender(
    <AiConversation nodes={partialFailedNodes} status="running" throughSeq={directEvents[firstChunk]?.seq ?? null} />,
  );
  expect(container.querySelector('.ai-turn-process-trigger')).toBeNull();
  expect(container.querySelector('[data-ai-running-indicator]')).toHaveTextContent('处理中');

  // Settling the direct turn keeps the same assistant seat without any process header.
  const completedNodes = [user, ...projectAgentChatNodes(directEvents)];
  rerender(
    <AiConversation nodes={completedNodes} status="idle" throughSeq={directEvents[directEvents.length - 1]?.seq ?? null} />,
  );
  expect(container.querySelector('.ai-turn-process-trigger')).toBeNull();
  expect(container.querySelector('[data-ai-node-kind="assistantMessage"]')?.closest('[data-slot="message-scroller-item"]'))
    .toBe(streamingSeat);
  expect(container.querySelector('[data-ai-node-kind="turnTail"]')).toBeInTheDocument();
});
