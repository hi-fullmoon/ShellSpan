import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AiConversationNodeList } from '@/components/ai/workspace/ai-conversation-node-seat';
import { projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useLlmRoutesStore } from '@/stores/llmRoutesStore';
import { agentSessionBaselineScenarios } from '@/tests/fixtures/agent-session-baseline';
import type { RouteSnapshot } from '@/types/ai';
import type { AgentSessionEvent } from '@/types/agent-session';
import '@/components/ai/styles/styles.css';

function reasoningNode(
  changes: Partial<AiConversationNodeOf<'reasoning'>> = {},
): AiConversationNodeOf<'reasoning'> {
  return {
    kind: 'reasoning',
    key: 'reasoning:turn-process',
    sourceKind: 'agent',
    sessionId: 'turn-process-session',
    turnId: 'turn-process-turn',
    stepId: 'turn-process-step',
    firstSeq: 2,
    lastSeq: 3,
    timestamp: '2026-09-03T00:00:00.200Z',
    requestId: 'turn-process-request',
    summary: 'Inspect durable facts',
    content: 'Inspect durable facts before answering.',
    state: 'completed',
    ...changes,
  };
}

function contextNode(): AiConversationNodeOf<'contextInjection'> {
  return {
    kind: 'contextInjection',
    key: 'context:turn-process',
    sourceKind: 'agent',
    sessionId: 'turn-process-session-focus',
    turnId: 'turn-process-turn-focus',
    stepId: 'turn-process-step-focus',
    firstSeq: 2,
    lastSeq: 2,
    timestamp: '2026-09-03T00:00:00.200Z',
    messageId: 'context-turn-process',
    content: 'Plugin context from the committed event.',
    provenance: { kind: 'plugin', label: 'ShellSpan Plugin', producerId: 'plugin' },
  };
}

function processNode(
  changes: Partial<AiConversationNodeOf<'turnProcess'>> = {},
): AiConversationNodeOf<'turnProcess'> {
  const children = changes.children ?? [reasoningNode()];
  return {
    kind: 'turnProcess',
    key: 'turn-process:turn-process-turn',
    sourceKind: 'agent',
    sessionId: 'turn-process-session',
    turnId: 'turn-process-turn',
    stepId: null,
    firstSeq: 1,
    lastSeq: 4,
    timestamp: '2026-09-03T00:00:00.100Z',
    status: 'completed',
    answerGeneration: 'turn-process-generation-1',
    hasStartBoundary: true,
    hasEndBoundary: true,
    childKeys: children.map((child) => child.key),
    children,
    ...changes,
  };
}

beforeEach(async () => {
  cleanup();
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
  useLlmRoutesStore.setState({ snapshot: undefined, status: 'idle', modelsByRoute: {} });
});

afterEach(() => cleanup());

describe('AI Turn Process renderer', () => {
  it('renders the completed hierarchy as prompt, user, collapsed process, answer, and tail', async () => {
    const user = userEvent.setup();
    const nodes = projectAgentChatNodes(agentSessionBaselineScenarios.hello.events);
    const { container } = render(<AiConversationNodeList nodes={nodes} />);
    const kinds = [...container.querySelectorAll<HTMLElement>('[data-ai-node-kind]')]
      .map((element) => element.dataset.aiNodeKind);

    expect(kinds).toEqual([
      'systemPrompt', 'userMessage', 'turnProcess', 'assistantMessage', 'turnTail',
    ]);
    expect(screen.getByRole('button', { name: 'System prompt' })).toHaveAttribute('aria-expanded', 'false');
    const process = screen.getByRole('button', { name: 'Process complete' });
    expect(process).toHaveAttribute('aria-expanded', 'false');
    const processSeparator = container.querySelector<HTMLElement>(
      '[data-slot="separator"].ai-turn-process-separator',
    );
    expect(processSeparator).toBeVisible();
    expect(processSeparator?.parentElement).toHaveClass('ai-turn-process');
    expect(processSeparator?.closest('[data-slot="collapsible-content"]')).toBeNull();
    expect(screen.getByText('Hello! How can I help?')).toBeVisible();

    await user.click(process);
    expect(process).toHaveAttribute('aria-expanded', 'true');
    const processPanel = container.querySelector<HTMLElement>(
      '.ai-turn-process > [data-slot="collapsible-content"]',
    );
    expect(processPanel).toBeVisible();
    expect(getComputedStyle(processPanel!).transitionProperty).toBe('height');
    expect(getComputedStyle(processPanel!).overflow).toBe('hidden');
    expect(getComputedStyle(processPanel!).transitionDuration).toBe(
      'var(--ai-transition-duration)',
    );
    const reasoning = screen.getByRole('button', {
      name: 'Reasoning Read the frozen context. Answer directly.',
    });
    expect(reasoning).toHaveAttribute('aria-expanded', 'false');
    await user.click(reasoning);
    const reasoningPanel = container.querySelector<HTMLElement>(
      '.ai-reasoning-row > [data-slot="collapsible-content"]',
    );
    expect(reasoningPanel).toBeVisible();
    expect(getComputedStyle(reasoningPanel!).transitionProperty).toBe('height, opacity');
    expect((await screen.findAllByText('Read the frozen context. Answer directly.'))
      .some((element) => element.closest('.ai-reasoning-body'))).toBe(true);
    expect(screen.getByText('Hello! How can I help?')).toBeVisible();
  });

  it('does not render an empty Process for a direct answer', () => {
    const nodes = projectAgentChatNodes(agentSessionBaselineScenarios['direct-answer'].events);
    const { container } = render(<AiConversationNodeList nodes={nodes} />);

    expect(container.querySelector('[data-ai-node-kind="turnProcess"]')).toBeEmptyDOMElement();
    expect(screen.queryByRole('button', { name: 'Process complete' })).not.toBeInTheDocument();
    expect(screen.getByText('Hello! How can I help?')).toBeVisible();
    expect(container.querySelector('[data-ai-node-kind="turnTail"]')).toBeInTheDocument();
  });

  it.each(['running', 'completed', 'failed', 'cancelled'] as const)(
    'omits process-message actions during a %s turn while preserving the final answer copy',
    async (status) => {
      const user = userEvent.setup();
      const commentary = "I'll check interfaces, routes, DNS, and outbound connectivity.";
      const events = agentSessionBaselineScenarios['single-tool'].events.map((event) => (
        event.type === 'assistant/message' && event.data.messageId === 'message-assistant-tools'
          ? { ...event, data: { ...event.data, content: [
            { type: 'text' as const, text: commentary }, ...event.data.content,
          ] } }
          : event
      ));
      const nodes = projectAgentChatNodes(events).map((node) => (
        node.kind === 'turnProcess'
          ? { ...node, sessionId: `process-actions-${status}`, status, hasEndBoundary: status !== 'running' }
          : node
      ));
      const { container } = render(<AiConversationNodeList nodes={nodes} />);
      const processTrigger = container.querySelector<HTMLButtonElement>('.ai-turn-process-trigger')!;
      if (processTrigger.getAttribute('aria-expanded') === 'false') await user.click(processTrigger);

      const processMessage = screen.getByText(commentary).closest<HTMLElement>('[role="article"]')!;
      expect(processMessage).toBeVisible();
      expect(within(processMessage).queryByRole('button', { name: 'Copy' })).not.toBeInTheDocument();
      expect(processMessage.querySelector('time')).not.toBeInTheDocument();
      expect(processMessage.querySelector('.ai-message-actions')).not.toBeInTheDocument();
      expect(within(screen.getByRole('article', { name: 'Your message' }))
        .getByRole('button', { name: 'Copy' })).toBeInTheDocument();

      await user.click(within(screen.getByLabelText('Turn statistics')).getByRole('button', { name: 'Copy' }));
      expect(await navigator.clipboard.readText()).toBe('nginx is active.');
    },
  );

  it('keeps streaming process state and focus across committed chunk revisions', async () => {
    const user = userEvent.setup();
    const events = agentSessionBaselineScenarios['streaming-reasoning'].events;
    const { rerender } = render(<AiConversationNodeList nodes={projectAgentChatNodes(events)} />);
    const trigger = screen.getByRole('button', { name: 'Processing' });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', {
      name: 'Thinking… Read the frozen context. Prepare a concise answer.',
    })).toHaveAttribute('aria-expanded', 'false');

    trigger.focus();
    await user.keyboard('{Enter}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();

    const previous = events[events.length - 1];
    const nextEvent = {
      ...previous,
      seq: previous.seq + 1,
      timeUnixMs: previous.timeUnixMs + 100,
      type: 'assistant/chunk',
      data: { requestId: 'request-01', reasoningDelta: ' Keep the response short.' },
    } as AgentSessionEvent;
    rerender(<AiConversationNodeList nodes={projectAgentChatNodes([...events, nextEvent])} />);

    const updatedTrigger = screen.getByRole('button', { name: 'Processing' });
    expect(updatedTrigger).toBe(trigger);
    expect(updatedTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(updatedTrigger).toHaveFocus();

    await user.keyboard(' ');
    expect(updatedTrigger).toHaveAttribute('aria-expanded', 'true');
    expect(updatedTrigger).toHaveFocus();
  });

  it('previews the latest reasoning line while streaming and the first line on completion', () => {
    const firstReasoning = reasoningNode({
      state: 'streaming',
      content: 'Earlier reasoning.\nThe current reasoning starts here',
    });
    const running = processNode({
      key: 'turn-process:turn-process-live-summary',
      sessionId: 'turn-process-session-live-summary',
      turnId: 'turn-process-turn-live-summary',
      answerGeneration: 'turn-process-generation-live-summary',
      status: 'running',
      hasEndBoundary: false,
      children: [firstReasoning],
      childKeys: [firstReasoning.key],
    });
    const { container, rerender } = render(<AiConversationNodeList nodes={[running]} />);
    const reasoning = screen.getByRole('button', {
      name: 'Thinking… The current reasoning starts here',
    });
    const summary = container.querySelector<HTMLElement>(
      '.ai-reasoning-row .ai-disclosure-summary',
    )!;
    const updatedContent = `${firstReasoning.content} and keeps receiving newer text`;
    rerender(<AiConversationNodeList nodes={[{
      ...running,
      lastSeq: running.lastSeq + 1,
      children: [{ ...firstReasoning, lastSeq: firstReasoning.lastSeq + 1, content: updatedContent }],
    }]} />);

    expect(screen.getByRole('button', {
      name: 'Thinking… The current reasoning starts here and keeps receiving newer text',
    })).toBe(reasoning);
    expect(summary).toHaveTextContent('The current reasoning starts here and keeps receiving newer text');
    reasoning.focus();

    rerender(<AiConversationNodeList nodes={[{
      ...running,
      status: 'completed',
      hasEndBoundary: true,
      lastSeq: running.lastSeq + 2,
      children: [{
        ...firstReasoning,
        state: 'completed',
        lastSeq: firstReasoning.lastSeq + 2,
        content: updatedContent,
      }],
    }]} />);

    expect(screen.getByRole('button', { name: 'Reasoning Earlier reasoning.' })).toBe(reasoning);
    expect(summary).toHaveTextContent('Earlier reasoning.');
    expect(summary.scrollLeft).toBe(0);
  });

  it('keeps the live process open and preserves child focus when the turn completes', async () => {
    const user = userEvent.setup();
    const context = contextNode();
    const running = processNode({
      key: 'turn-process:turn-process-focus',
      sessionId: 'turn-process-session-focus',
      turnId: 'turn-process-turn-focus',
      answerGeneration: 'turn-process-generation-focus',
      status: 'running',
      hasEndBoundary: false,
      children: [context],
      childKeys: [context.key],
    });
    const { rerender } = render(<AiConversationNodeList nodes={[running]} />);
    const contextTrigger = screen.getByRole('button', { name: 'Plugin context' });
    await user.click(contextTrigger);
    const contextPanel = document.querySelector<HTMLElement>(
      '.ai-semantic-note > [data-slot="collapsible-content"]',
    );
    expect(getComputedStyle(contextPanel!).transitionProperty).toBe('height, opacity');
    expect(getComputedStyle(contextPanel!).overflow).toBe('hidden');
    await user.click(contextTrigger);
    contextTrigger.focus();
    expect(contextTrigger).toHaveFocus();

    rerender(<AiConversationNodeList nodes={[{
      ...running,
      status: 'completed',
      hasEndBoundary: true,
      lastSeq: running.lastSeq + 1,
    }]} />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Process complete' }))
        .toHaveAttribute('aria-expanded', 'true');
      expect(contextTrigger).toHaveFocus();
    });
  });

  it('preserves a manual collapse when the live process completes', async () => {
    const user = userEvent.setup();
    const running = processNode({
      key: 'turn-process:turn-process-manual-collapse',
      sessionId: 'turn-process-session-manual-collapse',
      turnId: 'turn-process-turn-manual-collapse',
      answerGeneration: 'turn-process-generation-manual-collapse',
      status: 'running',
      hasEndBoundary: false,
    });
    const { rerender } = render(<AiConversationNodeList nodes={[running]} />);
    const process = screen.getByRole('button', { name: 'Processing' });

    await user.click(process);
    expect(process).toHaveAttribute('aria-expanded', 'false');

    rerender(<AiConversationNodeList nodes={[{
      ...running,
      status: 'completed',
      hasEndBoundary: true,
      lastSeq: running.lastSeq + 1,
    }]} />);

    expect(screen.getByRole('button', { name: 'Process complete' }))
      .toHaveAttribute('aria-expanded', 'false');
  });

  it('preserves manual disclosure state across answer generations within a turn', async () => {
    const user = userEvent.setup();
    const first = processNode({
      key: 'turn-process:turn-process-generation',
      sessionId: 'turn-process-session-generation',
      turnId: 'turn-process-turn-generation',
      answerGeneration: 'generation-one',
    });
    const { rerender } = render(<AiConversationNodeList nodes={[first]} />);
    await user.click(screen.getByRole('button', { name: 'Process complete' }));
    expect(screen.getByRole('button', { name: 'Process complete' })).toHaveAttribute('aria-expanded', 'true');

    rerender(<AiConversationNodeList nodes={[{
      ...first,
      answerGeneration: 'generation-two',
      lastSeq: first.lastSeq + 1,
    }]} />);
    expect(screen.getByRole('button', { name: 'Process complete' })).toHaveAttribute('aria-expanded', 'true');

    rerender(<AiConversationNodeList nodes={[{ ...first, lastSeq: first.lastSeq + 2 }]} />);
    expect(screen.getByRole('button', { name: 'Process complete' })).toHaveAttribute('aria-expanded', 'true');
  });

  it.each([
    ['provider-error', 'Process failed', 'Fixture provider unavailable.', false],
    ['cancelled', 'Process cancelled', 'The report begins with', true],
  ] as const)('renders a deterministic %s terminal layout', async (scenario, label, answer, hasAnswer) => {
    const user = userEvent.setup();
    const nodes = projectAgentChatNodes(agentSessionBaselineScenarios[scenario].events);
    const { container } = render(<AiConversationNodeList nodes={nodes} />);
    const process = screen.getByRole('button', { name: label });

    expect(process).toHaveAttribute('aria-expanded', 'true');
    expect(process).toBeEnabled();
    if (hasAnswer) expect(screen.getByText(answer)).toBeVisible();
    else expect(screen.queryByText(answer)).not.toBeInTheDocument();
    expect(container.querySelector('[data-ai-node-kind="turnTail"]')).toHaveAttribute(
      'data-ai-node-kind',
      'turnTail',
    );
    if (!hasAnswer) {
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Request failed');
      await user.click(within(alert).getByRole('button', { name: 'View error details' }));
      expect(await screen.findByText(answer)).toBeVisible();
    }
  });

  it('shows an unfinished plan as incomplete instead of completed', () => {
    const events: AgentSessionEvent[] = agentSessionBaselineScenarios.hello.events.map((event) => (
      event.type === 'turn/end'
        ? { ...event, data: { reason: 'incomplete' } }
        : event
    ));
    const nodes = projectAgentChatNodes(events);
    const { container } = render(<AiConversationNodeList nodes={nodes} />);
    expect(screen.getByRole('button', { name: 'Task still incomplete' })).toBeInTheDocument();
    expect(container.querySelector('[data-ai-node-kind="turnTail"] .ai-turn-tail'))
      .toHaveAttribute('data-status', 'incomplete');
    expect(screen.getAllByText('Task still incomplete')).toHaveLength(2);
  });

  it('shows a recoverable step budget boundary as incomplete instead of failed', () => {
    const events: AgentSessionEvent[] = agentSessionBaselineScenarios.hello.events.map((event) => (
      event.type === 'turn/end'
        ? { ...event, data: { reason: 'stepBudgetReached: maximum 128 Steps per Turn' } }
        : event
    ));
    const nodes = projectAgentChatNodes(events);
    const { container } = render(<AiConversationNodeList nodes={nodes} />);

    expect(screen.getByText('Step budget reached; you can continue the task')).toBeVisible();
    expect(container.querySelector('[data-ai-node-kind="turnTail"] .ai-turn-tail'))
      .toHaveAttribute('data-status', 'incomplete');
    expect(container.querySelector('[data-ai-node-kind="error"]')).toBeNull();
  });

  it('shows a recoverable active time budget boundary as incomplete instead of failed', () => {
    const events: AgentSessionEvent[] = agentSessionBaselineScenarios.hello.events.map((event) => (
      event.type === 'turn/end'
        ? { ...event, data: { reason: 'activeTimeBudgetReached: maximum 3600000 active ms' } }
        : event
    ));
    const nodes = projectAgentChatNodes(events);
    const { container } = render(<AiConversationNodeList nodes={nodes} />);

    expect(screen.getByText('Active time budget reached; you can continue the task')).toBeVisible();
    expect(container.querySelector('[data-ai-node-kind="turnTail"] .ai-turn-tail'))
      .toHaveAttribute('data-status', 'incomplete');
    expect(container.querySelector('[data-ai-node-kind="error"]')).toBeNull();
  });

  it.each([
    ['Usage 144 tok', 'Turn usage'],
    ['Time 1.1s', 'Turn timing and speed'],
  ])('opens %s details only on click, not hover', async (label, title) => {
    const user = userEvent.setup();
    const tail = projectAgentChatNodes(agentSessionBaselineScenarios.hello.events)
      .find((node): node is AiConversationNodeOf<'turnTail'> => node.kind === 'turnTail')!;
    render(<AiConversationNodeList nodes={[tail]} />);
    const trigger = screen.getByRole('button', { name: label });

    await user.hover(trigger);
    // Wait beyond the previous hover delay to catch deferred opening.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await user.click(trigger);
    expect(await screen.findByRole('dialog', { name: title })).toBeVisible();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await user.click(document.body);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('formats the reference usage and duration and toggles details on click', async () => {
    const user = userEvent.setup();
    const tail = projectAgentChatNodes(agentSessionBaselineScenarios.hello.events)
      .find((node): node is AiConversationNodeOf<'turnTail'> => node.kind === 'turnTail')!;
    render(<AiConversationNodeList nodes={[{
      ...tail,
      durationMs: 139_000,
      models: [{ providerId: 'minimax-cn', model: 'MiniMax-M3' }],
      stats: {
        ...tail.stats,
        uncachedInputTokens: 7_007,
        cacheReadTokens: 556_713,
        cacheWriteTokens: 0,
        outputTokens: 3_033,
        reasoningTokens: 0,
        totalTokens: 566_753,
        averageTimeToFirstTokenMs: 8_600,
        tokensPerSecond: 32,
      },
    }]} />);
    expect(screen.getByRole('button', { name: 'Time 2m 19s' })).toBeVisible();
    const usageTrigger = screen.getByRole('button', { name: 'Usage 567K tok' });
    await user.click(usageTrigger);
    const usage = await screen.findByRole('dialog', { name: 'Turn usage' });
    expect(within(usage).getByText('566,753 tok')).toBeVisible();
    expect(usage.querySelector('[data-stat="cacheHit"]')).toHaveTextContent('98.8%');
    expect(usage.querySelector('[data-stat="cacheRead"]')).toHaveTextContent('556,713 tok');
    expect(usage.querySelector('[data-stat="cacheWrite"]')).not.toBeInTheDocument();
    await user.click(usageTrigger);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('shows the configured route name instead of its internal ID in usage details', async () => {
    const providerId = 'route-9330f901-d693-48e5-8b2c-b9178515e9f0';
    useLlmRoutesStore.setState({
      snapshot: { routes: [{ id: providerId, displayName: 'MiniMax' }] } as unknown as RouteSnapshot,
      status: 'ready',
    });
    const user = userEvent.setup();
    const tail = projectAgentChatNodes(agentSessionBaselineScenarios.hello.events)
      .find((node): node is AiConversationNodeOf<'turnTail'> => node.kind === 'turnTail')!;
    render(<AiConversationNodeList nodes={[{
      ...tail,
      models: [{ providerId, model: 'MiniMax-M3' }],
    }]} />);

    await user.click(screen.getByRole('button', { name: 'Usage 144 tok' }));
    const usage = await screen.findByRole('dialog', { name: 'Turn usage' });
    expect(within(usage).getByText('MiniMax/MiniMax-M3')).toBeVisible();
    expect(usage).not.toHaveTextContent(providerId);
  });

  it('keeps the footer compact and reveals only recorded metrics in accessible popovers', async () => {
    const user = userEvent.setup();
    const complete = projectAgentChatNodes(agentSessionBaselineScenarios.hello.events);
    const { rerender, container } = render(<AiConversationNodeList nodes={complete} />);
    const footer = screen.getByLabelText('Turn statistics');
    expect(within(footer).getAllByRole('button')).toHaveLength(3);
    expect(container.querySelector('.ai-assistant-actions')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    const copyButton = within(footer).getByRole('button', { name: 'Copy' });
    const usageButton = within(footer).getByRole('button', { name: 'Usage 144 tok' });
    expect(copyButton).toHaveClass('ai-turn-stat-trigger');
    expect(copyButton).toHaveClass('hover:bg-accent');
    expect(getComputedStyle(copyButton).borderRadius)
      .toBe(getComputedStyle(usageButton).borderRadius);
    expect(copyButton).toHaveClass('overflow-hidden');
    expect(getComputedStyle(copyButton.querySelector('svg')!).width)
      .toBe(getComputedStyle(usageButton.querySelector('svg')!).width);

    await user.click(copyButton);
    expect(await navigator.clipboard.readText()).toBe('Hello! How can I help?');
    await user.click(usageButton);
    const usage = await screen.findByRole('dialog', { name: 'Turn usage' });
    expect(usage.querySelector('[data-stat="cacheRead"]')).toHaveTextContent('64 tok');
    expect(usage.querySelector('[data-stat="cacheWrite"]')).toHaveTextContent('8 tok');
    expect(usage.querySelector('[data-stat="cacheHit"]')).toHaveTextContent('50.0%');
    expect(usage.querySelector('[data-stat="uncachedInput"]')).toHaveTextContent('56 tok');
    expect(usage.querySelector('[data-stat="outputTokens"]')).toHaveTextContent('24 tok');
    expect(usage.querySelector('[data-stat="reasoningTokens"]')).toHaveTextContent('10 tok');
    expect(usage.querySelector('[data-stat="models"]')).toHaveTextContent('deepseek/deepseek-flash');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const timeTrigger = within(footer).getByRole('button', { name: 'Time 1.1s' });
    timeTrigger.focus();
    await user.keyboard('{Enter}');
    const timing = await screen.findByRole('dialog', { name: 'Turn timing and speed' });
    expect(timing.querySelector('[data-stat="duration"]')).toHaveTextContent('1.1s');
    expect(timing.querySelector('[data-stat="model"]')).toHaveTextContent('0.5s');
    expect(timing.querySelector('[data-stat="ttft"]')).toHaveTextContent('0.2s');
    expect(timing.querySelector('[data-stat="rate"]')).toHaveTextContent('80 tok/s');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    rerender(<AiConversationNodeList nodes={projectAgentChatNodes(
      agentSessionBaselineScenarios['missing-usage'].events,
    )} />);
    expect(screen.queryByRole('button', { name: /^Usage/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Time / }));
    const missing = await screen.findByRole('dialog', { name: 'Turn timing and speed' });
    expect(missing.querySelector('[data-stat="rate"]')).not.toBeInTheDocument();
  });
});
