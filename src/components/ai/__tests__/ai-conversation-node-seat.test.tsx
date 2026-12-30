import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AiConversationNodeList,
  AiMessageRewindContext,
  aiAskConversationNodeRenderers,
  aiConversationNodeRenderers,
  type AiConversationNodeRendererMap,
} from '@/components/ai/workspace/ai-conversation-node-seat';
import { AiFailureRecoveryContext } from '@/components/ai/workspace/ai-failure-recovery';
import { AiToolRow, classifyAiTool } from '@/components/ai/workspace/ai-tool-presentation';
import { projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import {
  agentSessionEventFixture,
  agentSessionFailedEventFixture,
  agentSessionRunningEventFixture,
  sessionEvent,
} from '@/tests/fixtures/agent-session';
import '@/components/ai/styles/styles.css';

function toolNode(
  changes: Partial<AiConversationNodeOf<'tool'>> = {},
): AiConversationNodeOf<'tool'> {
  return {
    kind: 'tool',
    key: 'tool:fixture',
    sourceKind: 'agent',
    sessionId: 'session-fixture',
    turnId: 'turn-1',
    stepId: 'step-1',
    firstSeq: 1,
    lastSeq: 1,
    timestamp: '2026-09-03T00:00:00.000Z',
    callId: 'call-fixture',
    name: 'terminal.exec',
    nativeName: 'exec_command',
    title: null,
    summary: 'Run diagnostics',
    state: 'running',
    effect: 'readOnly',
    durationMs: null,
    detailRef: { kind: 'agentTool', sessionId: 'session-fixture', callId: 'call-fixture' },
    evidenceRefs: [],
    input: { command: 'printf ready', explanation: 'Run diagnostics', cwd: '/srv/app' },
    output: null,
    error: null,
    target: null,
    idempotency: null,
    approval: null,
    ...changes,
  };
}

function contextNode(
  kind: AiConversationNodeOf<'contextInjection'>['provenance']['kind'],
): AiConversationNodeOf<'contextInjection'> {
  return {
    kind: 'contextInjection',
    key: `context:${kind}`,
    sourceKind: 'agent',
    sessionId: 'session-context',
    turnId: 'turn-context',
    stepId: 'step-context',
    firstSeq: 1,
    lastSeq: 1,
    timestamp: '2026-09-19T00:00:00.000Z',
    messageId: `message:${kind}`,
    content: `Content for ${kind}`,
    provenance: { kind, label: `Label for ${kind}`, producerId: `producer:${kind}` },
  };
}

function assistantText(node: AiConversationNodeOf<'assistantMessage'>): string {
  return node.blocks.flatMap((block) => block.type === 'text' ? [block.text] : []).join('');
}

describe('AiConversationNodeList', () => {
  beforeEach(async () => {
    cleanup();
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
  });

  it('animates Ask reasoning height while preserving the collapsible contract', async () => {
    const user = userEvent.setup();
    const reasoning: AiConversationNodeOf<'reasoning'> = {
      kind: 'reasoning',
      key: 'reasoning:ask-motion',
      sourceKind: 'agent',
      sessionId: 'ask-motion-session',
      turnId: 'ask-motion-turn',
      stepId: null,
      firstSeq: 1,
      lastSeq: 2,
      timestamp: '2026-09-09T00:00:00.000Z',
      requestId: 'ask-motion-request',
      summary: 'Check the facts',
      content: 'Check the facts before answering.',
      state: 'completed',
    };
    const { container } = render(
      <div className="ai-panel-shell">
        <AiConversationNodeList nodes={[reasoning]} renderers={aiAskConversationNodeRenderers} />
      </div>,
    );

    await user.click(screen.getByRole('button', { name: 'Thought' }));
    const panel = container.querySelector<HTMLElement>(
      '.ai-ask-reasoning-row [data-slot="collapsible-content"]',
    );
    expect(panel).toBeInTheDocument();
    expect(getComputedStyle(panel!).height).toBe('var(--collapsible-panel-height)');
    expect(getComputedStyle(panel!).overflow).toBe('hidden');
    expect(getComputedStyle(panel!).transitionProperty).toBe('height, opacity');
  });

  it('renders Agent projections through the keyed node seat', async () => {
    const agentNodes = projectAgentChatNodes(agentSessionEventFixture);
    render(<AiConversationNodeList nodes={agentNodes} />);

    expect(screen.getByText('Check nginx now.')).toBeVisible();
    expect(document.querySelector('[data-ai-node-key="turn-process:turn-1"]'))
      .toHaveAttribute('data-ai-node-kind', 'turnProcess');
    const process = screen.getByRole('button', { name: 'Process complete' });
    // This recording ends after tools, without a committed final reply.
    expect(process).toHaveAttribute('aria-expanded', 'true');
    expect(process).toBeEnabled();
    expect(await screen.findByRole('button', { name: /^Command:/ })).toBeVisible();
  });

  it('keeps lifecycle copy out of Conversation and terminal errors inside Turn Process', () => {
    const nodes = projectAgentChatNodes(agentSessionFailedEventFixture);
    const { container } = render(<AiConversationNodeList nodes={nodes} />);
    const process = nodes.find((node) => node.kind === 'turnProcess');

    expect(container.querySelector('[data-ai-node-kind="lifecycleMarker"]'))
      .not.toBeInTheDocument();
    expect(process?.kind === 'turnProcess' ? process.children : []).toEqual([
      expect.objectContaining({
        kind: 'error',
        message: 'Provider connection failed.',
      }),
    ]);
    expect(container.querySelectorAll('[data-ai-node-key]')).toHaveLength(nodes.length);
  });

  it.each([
    'outputLimit',
    'outputLimit: attempt=1 maxAttempts=3 kind=Terminal code=OUTPUT_LIMIT',
  ])('renders an actionable message for %s', (message) => {
    const error: AiConversationNodeOf<'error'> = {
      kind: 'error',
      key: 'error:output-limit',
      sourceKind: 'agent',
      sessionId: 'session-output-limit',
      turnId: 'turn-output-limit',
      stepId: 'step-output-limit',
      firstSeq: 1,
      lastSeq: 1,
      timestamp: '2026-09-18T00:00:00.000Z',
      scope: 'session',
      message,
      code: null,
      state: 'failed',
    };

    const { container } = render(<AiConversationNodeList nodes={[error]} />);

    expect(within(screen.getByRole('alert')).getByText(
      'The model still reached its output limit after reducing the step size. Saved changes were kept; unfinished tool calls were not executed. Check the model output limit in provider settings before continuing.',
    )).toBeVisible();
    expect(screen.queryByText(/maxAttempts/)).not.toBeInTheDocument();
    const alert = container.querySelector<HTMLElement>('.ai-turn-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert?.querySelector('.ai-turn-error-title')).toHaveTextContent('Request failed');
    const details = screen.getByRole('button', { name: 'View error details' });
    expect(details).toHaveAttribute('aria-expanded', 'false');
    expect(details).toHaveClass('ai-disclosure-row');
    fireEvent.click(details);
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(message)).toBeVisible();
    const panel = container.querySelector<HTMLElement>('.ai-error-details > [data-slot="collapsible-content"]');
    expect(panel).toBeInTheDocument();
    expect(getComputedStyle(panel!).height).toBe('var(--collapsible-panel-height)');
    expect(getComputedStyle(panel!).overflow).toBe('hidden');
    expect(getComputedStyle(panel!).transitionProperty).toBe('height, opacity');
    fireEvent.click(details);
    expect(details).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps errors collapsed to a single disclosure row with inline recovery actions and expands full details on click', async () => {
    const error: AiConversationNodeOf<'error'> = {
      kind: 'error',
      key: 'error:layout-order',
      sourceKind: 'agent',
      sessionId: 'session-layout',
      turnId: 'turn-layout',
      stepId: 'step-layout',
      firstSeq: 1,
      lastSeq: 1,
      timestamp: '2026-09-18T00:00:00.000Z',
      scope: 'session',
      message: 'terminal target unavailable',
      code: 'TERMINAL_DISCONNECTED',
      state: 'failed',
    };

    const { container, rerender } = render(
      <AiFailureRecoveryContext.Provider value={{
        recovery: { turnId: 'turn-layout', kind: 'input' },
        busy: false,
      }}>
        <AiConversationNodeList nodes={[error]} />
      </AiFailureRecoveryContext.Provider>,
    );

    const detailsButton = screen.getByRole('button', { name: 'View error details' });
    expect(detailsButton).toHaveAttribute('aria-expanded', 'false');
    const summaryEl = detailsButton.querySelector('.ai-disclosure-summary');
    expect(summaryEl).toHaveTextContent(
      'The AI request could not be completed. Retry or check the service configuration.',
    );
    expect(summaryEl).toHaveClass('truncate');
    expect(container.querySelector('[data-ai-recovery-hint]')).toBeNull();
    fireEvent.click(detailsButton);
    expect(detailsButton).toHaveAttribute('aria-expanded', 'true');
    const expandedSummary = detailsButton.querySelector('.ai-disclosure-summary');
    expect(expandedSummary).toHaveTextContent(
      'The AI request could not be completed. Retry or check the service configuration.',
    );
    expect(expandedSummary).not.toHaveClass('truncate');
    expect(expandedSummary).toHaveAttribute('data-summary-expanded', 'true');
    const detailsBody = container.querySelector<HTMLElement>('[data-ai-error-details-body]');
    const technical = detailsBody?.querySelector<HTMLElement>('[data-ai-error-technical]');
    const code = technical?.querySelector<HTMLElement>('.ai-turn-error-code');
    const hint = container.querySelector<HTMLElement>('[data-ai-recovery-hint]');
    const raw = container.querySelector<HTMLElement>('.ai-turn-error-raw');
    expect(detailsBody).toBeVisible();
    expect(detailsBody).toHaveClass('gap-2');
    expect(detailsBody?.parentElement).toHaveClass('pt-1', 'pb-1', 'pl-1');
    expect(detailsBody?.parentElement).not.toHaveClass('pl-5');
    expect(detailsBody?.querySelector('.ai-turn-error-message')).toBeNull();
    expect(hint).toBeVisible();
    expect(hint).toHaveClass('ai-turn-error-overview');
    expect(hint).not.toHaveClass('px-3.5', 'py-2.5');
    expect(technical).toBeVisible();
    expect(technical).toHaveClass('ai-turn-error-technical', 'overflow-hidden');
    expect(getComputedStyle(detailsBody!).borderTopStyle).not.toBe('solid');
    expect(getComputedStyle(technical!).borderRadius).toBe('var(--ai-content-radius)');
    expect(technical?.querySelector('.ai-turn-error-technical-header')).toHaveClass('ai-content-header', 'min-h-6', 'px-3.5');
    expect(within(technical!).getByText('Technical details')).toBeVisible();
    expect(code).toHaveAttribute('data-slot', 'badge');
    expect(code).toHaveTextContent('TERMINAL_DISCONNECTED');
    expect(raw).toBeVisible();
    expect(raw).toHaveClass('ai-content-code', 'px-3.5');
    expect(raw).toHaveTextContent('terminal target unavailable');
    expect(raw).not.toHaveTextContent('TERMINAL_DISCONNECTED');
    expect(hint!.compareDocumentPosition(raw!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const copyButton = within(technical!).getByRole('button', { name: 'Copy technical details' });
    fireEvent.click(copyButton);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('terminal target unavailable\nTERMINAL_DISCONNECTED');
      expect(copyButton).toHaveAttribute('aria-label', 'Copied');
    });

    rerender(
      <AiFailureRecoveryContext.Provider value={{
        recovery: { turnId: 'turn-layout', kind: 'verify', uncertainEffects: true },
        busy: false,
        inspectReadOnlyRemote: true,
        onInspectReadOnly: () => {},
      }}>
        <AiConversationNodeList nodes={[error]} />
      </AiFailureRecoveryContext.Provider>,
    );

    const inspectButton = screen.getByRole('button', { name: 'Inspect remote state (read-only)' });
    const actions = container.querySelector<HTMLElement>('[data-ai-error-actions]');
    expect(inspectButton).toBeVisible();
    expect(actions).toContainElement(inspectButton);
  });

  it('localizes technical details in zh-CN, copies raw message without code, and omits empty technical section', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    const raw = 'runtimeFailure: scratch ownership cannot move to a different host or file scope';
    const baseError: AiConversationNodeOf<'error'> = {
      kind: 'error',
      key: 'error:zh-details',
      sourceKind: 'agent',
      sessionId: 'session-zh',
      turnId: 'turn-zh',
      stepId: 'step-zh',
      firstSeq: 1,
      lastSeq: 1,
      timestamp: '2026-09-18T00:00:00.000Z',
      scope: 'session',
      message: raw,
      code: null,
      state: 'failed',
    };

    const { container, rerender } = render(<AiConversationNodeList nodes={[baseError]} />);
    const detailsButton = screen.getByRole('button', { name: '查看错误详情' });
    fireEvent.click(detailsButton);

    const technical = container.querySelector<HTMLElement>('[data-ai-error-technical]');
    expect(technical).toBeVisible();
    expect(within(technical!).getByText('技术详情')).toBeVisible();
    expect(technical?.querySelector('.ai-turn-error-code')).toBeNull();

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const copyButton = within(technical!).getByRole('button', { name: '复制技术详情' });
    fireEvent.click(copyButton);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(raw);
      expect(copyButton).toHaveAttribute('aria-label', '已复制');
    });

    rerender(
      <AiConversationNodeList
        nodes={[{
          ...baseError,
          key: 'error:zh-code-only',
          lastSeq: 2,
          message: '   ',
          code: 'HTTP_502',
        }]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '查看错误详情' }));
    const codeOnlyTechnical = container.querySelector<HTMLElement>('[data-ai-error-technical]');
    expect(codeOnlyTechnical).toBeVisible();
    expect(codeOnlyTechnical?.querySelector('.ai-turn-error-raw')).toBeNull();
    expect(codeOnlyTechnical?.querySelector('.ai-turn-error-code')).toHaveTextContent('HTTP_502');
    writeText.mockClear();
    fireEvent.click(within(codeOnlyTechnical!).getByRole('button', { name: '复制技术详情' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('HTTP_502');
    });

    rerender(
      <AiConversationNodeList
        nodes={[{
          ...baseError,
          key: 'error:zh-code-only',
          lastSeq: 3,
          message: '   ',
          code: null,
        }]}
      />,
    );
    expect(container.querySelector('[data-ai-error-technical]')).toBeNull();

    rerender(
      <AiConversationNodeList
        nodes={[{
          ...baseError,
          key: 'error:zh-code-only',
          lastSeq: 4,
          message: 'AI 请求未能完成，请重试或检查服务配置。',
          code: null,
        }]}
      />,
    );
    expect(container.querySelector('[data-ai-error-technical]')).toBeNull();
  });

  it('renders a localized step-limit message without falling back to generic configuration guidance', () => {
    const raw = 'stepLimitExceeded: maximum 6 Steps per Turn';
    const error: AiConversationNodeOf<'error'> = {
      kind: 'error',
      key: 'error:step-limit',
      sourceKind: 'agent',
      sessionId: 'session-step-limit',
      turnId: 'turn-step-limit',
      stepId: 'step-step-limit',
      firstSeq: 1,
      lastSeq: 1,
      timestamp: '2026-09-18T00:00:00.000Z',
      scope: 'session',
      message: raw,
      code: null,
      state: 'failed',
    };

    render(<AiConversationNodeList nodes={[error]} />);

    expect(within(screen.getByRole('alert')).getByText(
      'This turn reached its step limit of 6 steps. Completed operations and results are preserved.',
    )).toBeVisible();
    expect(screen.queryByText(/check the service configuration/i)).not.toBeInTheDocument();
    const details = screen.getByRole('button', { name: 'View error details' });
    fireEvent.click(details);
    expect(screen.getByText(raw)).toBeVisible();
  });

  it('renders request/retry attempts using 1-based retry numbers (attempt 2 -> Retry 1, attempt 3 -> Retry 2)', async () => {
    const events = [
      sessionEvent(0, { type: 'turn/start', turnId: 'turn-retry' }),
      sessionEvent(1, { type: 'step/start', turnId: 'turn-retry', stepId: 'step-retry' }),
      sessionEvent(2, {
        type: 'request/retry',
        turnId: 'turn-retry',
        stepId: 'step-retry',
        data: {
          requestId: 'req-2',
          previousRequestId: 'req-1',
          attempt: 2,
          reason: 'retryable model failure: kind=RateLimited code=RATE_LIMITED',
        },
      }),
      sessionEvent(3, {
        type: 'request/retry',
        turnId: 'turn-retry',
        stepId: 'step-retry',
        data: {
          requestId: 'req-3',
          previousRequestId: 'req-2',
          attempt: 3,
          reason: 'retryable model failure: kind=RateLimited code=RATE_LIMITED',
        },
      }),
    ];
    const nodes = projectAgentChatNodes(events);

    const { unmount } = render(<AiConversationNodeList nodes={nodes} />);
    expect(screen.getByText('Retry 1')).toBeVisible();
    expect(screen.getByText('Retry 2')).toBeVisible();
    expect(screen.queryByText('Retry 3')).not.toBeInTheDocument();

    unmount();
    await initI18n('zh-CN');
    render(<AiConversationNodeList nodes={nodes} />);
    expect(screen.getByText('第 1 次重试')).toBeVisible();
    expect(screen.getByText('第 2 次重试')).toBeVisible();
    expect(screen.queryByText('第 3 次重试')).not.toBeInTheDocument();
  });

  it('renders output-limit continuation as a readable status without an error count', () => {
    const nodes = projectAgentChatNodes([
      sessionEvent(0, { type: 'turn/start', turnId: 'turn-recovery' }),
      sessionEvent(1, { type: 'step/start', turnId: 'turn-recovery', stepId: 'step-recovery' }),
      sessionEvent(2, { type: 'step/end', turnId: 'turn-recovery', stepId: 'step-recovery', data: { reason: 'outputLimitContinuation' } }),
    ]);
    render(<AiConversationNodeList nodes={nodes} />);
    expect(screen.getByText('Continuing in smaller steps (1/2)')).toBeVisible();
    expect(screen.getByText('Output limit reached. Checking saved work before continuing.')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/outputLimitContinuation|Request failed|1 error/)).not.toBeInTheDocument();
  });

  it('hides internal runtime, Agent instruction, and Skills catalog context', () => {
    const hiddenContexts = [
      contextNode('runtime'),
      contextNode('agent-instructions'),
      contextNode('skill-catalog'),
    ];
    const pluginContext = contextNode('plugin');
    const process: AiConversationNodeOf<'turnProcess'> = {
      kind: 'turnProcess',
      key: 'turn-process:context-visibility',
      sourceKind: 'agent',
      sessionId: 'session-context',
      turnId: 'turn-context',
      stepId: null,
      firstSeq: 1,
      lastSeq: 4,
      timestamp: '2026-09-19T00:00:00.000Z',
      status: 'running',
      answerGeneration: 'context-visibility-generation',
      hasStartBoundary: true,
      hasEndBoundary: false,
      childKeys: [...hiddenContexts, pluginContext].map((context) => context.key),
      children: [...hiddenContexts, pluginContext],
    };

    const { rerender } = render(<AiConversationNodeList nodes={[process]} />);

    expect(screen.queryByRole('button', { name: 'Runtime context' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Agent instructions' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Skill catalog' })).not.toBeInTheDocument();
    for (const context of hiddenContexts) {
      expect(screen.queryByText(context.content)).not.toBeInTheDocument();
    }
    expect(screen.getByRole('button', { name: 'Plugin context' })).toBeVisible();

    rerender(<AiConversationNodeList nodes={[{
      ...process,
      lastSeq: 5,
      childKeys: hiddenContexts.map((context) => context.key),
      children: hiddenContexts,
    }]} />);
    expect(screen.queryByRole('button', { name: 'Processing' })).not.toBeInTheDocument();
  });

  it('rerenders only the changed streaming node across 20 projection revisions', () => {
    const projected = projectAgentChatNodes(agentSessionRunningEventFixture);
    const user = projected.find((node) => node.kind === 'userMessage');
    const assistant = projected.find((node) => node.kind === 'assistantMessage');
    if (!user || user.kind !== 'userMessage' || !assistant || assistant.kind !== 'assistantMessage') {
      throw new Error('Agent fixture did not project the expected messages');
    }
    const renderUser = vi.fn(({ node }: { node: typeof user }) => <span>{node.content}</span>);
    const renderAssistant = vi.fn(({ node }: { node: typeof assistant }) => (
      <span>{assistantText(node)}</span>
    ));
    const renderers = {
      ...aiConversationNodeRenderers,
      userMessage: renderUser,
      assistantMessage: renderAssistant,
    } satisfies AiConversationNodeRendererMap;
    const { rerender } = render(
      <AiConversationNodeList nodes={[user, assistant]} renderers={renderers} />,
    );

    for (let revision = 1; revision <= 20; revision += 1) {
      const text = `${assistantText(assistant)}${'.'.repeat(revision)}`;
      rerender(
        <AiConversationNodeList
          nodes={[
            { ...user },
            {
              ...assistant,
              lastSeq: assistant.lastSeq + revision,
              blocks: [{ type: 'text', text }],
            },
          ]}
          renderers={renderers}
        />,
      );
    }

    expect(renderUser).toHaveBeenCalledTimes(1);
    expect(renderAssistant).toHaveBeenCalledTimes(21);
  });

  it('keeps 50 tool payloads out of the conversation DOM until details open', () => {
    const process = projectAgentChatNodes(agentSessionEventFixture)
      .find((node) => node.kind === 'turnProcess');
    const base = process?.kind === 'turnProcess'
      ? process.children.find((node) => node.kind === 'tool')
      : undefined;
    if (!base || base.kind !== 'tool') throw new Error('Agent fixture did not project a tool');
    const sentinel = 'TOOL_INPUT_MUST_STAY_LAZY';
    const tools = Array.from({ length: 50 }, (_, index) => ({
      ...base,
      key: `tool:perf-${index}`,
      callId: `perf-${index}`,
      input: { payload: sentinel, index },
    }));
    const { container } = render(<AiConversationNodeList nodes={tools} />);

    expect(container.querySelectorAll('[data-ai-node-kind="tool"]')).toHaveLength(50);
    expect(container).not.toHaveTextContent(sentinel);
  });

  it('renders the user bubble and shell-free Markdown assistant with message copy', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const userNode: AiConversationNodeOf<'userMessage'> = {
      kind: 'userMessage',
      key: 'user:layout',
      sourceKind: 'agent',
      sessionId: 'agent-layout',
      turnId: 'request-layout',
      stepId: null,
      firstSeq: 0,
      lastSeq: 0,
      timestamp: '2026-09-03T00:00:00.000Z',
      messageId: 'user-layout',
      content: 'Keep this compact.',
      delivery: 'committed',
    };
    const assistantNode: AiConversationNodeOf<'assistantMessage'> = {
      kind: 'assistantMessage',
      key: 'assistant:layout',
      sourceKind: 'agent',
      sessionId: 'agent-layout',
      turnId: 'request-layout',
      stepId: null,
      firstSeq: 1,
      lastSeq: 1,
      timestamp: '2026-09-03T00:00:01.000Z',
      messageId: 'assistant-layout',
      requestId: 'request-layout',
      blocks: [{ type: 'text', text: '## Safe result\n\nThe service is **ready**.' }],
      state: 'completed',
    };
    const { rerender } = render(<AiConversationNodeList nodes={[
      { ...userNode, delivery: 'pending' }, { ...assistantNode, state: 'streaming' },
    ]} />);
    expect(screen.getByRole('status', { name: 'Sending' })).toHaveClass('ai-user-sending');
    expect(screen.getByRole('status', { name: 'Sending' })).toHaveClass('motion-reduce:animate-none');
    expect(within(screen.getByRole('article', { name: 'AI assistant message' }))
      .queryByRole('button', { name: 'Copy' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'Your message' }))
      .getByRole('button', { name: 'Copy' })).toBeInTheDocument();

    rerender(<AiConversationNodeList nodes={[userNode, assistantNode]} />);
    expect(screen.queryByRole('status', { name: 'Sending' })).not.toBeInTheDocument();

    rerender(<AiConversationNodeList nodes={[{ ...userNode, delivery: 'failed' }, assistantNode]} />);
    expect(screen.queryByRole('status', { name: 'Sending' })).not.toBeInTheDocument();
    expect(screen.getByText('Not sent')).toBeVisible();
    rerender(<AiConversationNodeList nodes={[userNode, assistantNode]} />);

    const userArticle = screen.getByRole('article', { name: 'Your message' });
    const assistantArticle = screen.getByRole('article', { name: 'AI assistant message' });
    const userCopyButton = within(userArticle).getByRole('button', { name: 'Copy' });
    expect(userCopyButton).toHaveClass('grid', 'place-items-center', 'p-0');
    expect(userArticle.querySelector('.ai-message-bubble-user')).toBeInTheDocument();
    expect(assistantArticle.querySelector('.ai-message-bubble-assistant')).toBeInTheDocument();
    expect(assistantArticle.querySelector('.ai-message-bubble-content')).toHaveClass('p-0');
    expect(within(assistantArticle).getByRole('heading', { name: 'Safe result' })).toBeVisible();

    await user.click(within(assistantArticle).getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(assistantText(assistantNode));
    expect(await within(assistantArticle).findByRole('button', { name: 'Copied' })).toBeVisible();
  });

  it('renders projected reasoning as a semantic nested disclosure', async () => {
    const user = userEvent.setup();
    const reasoning: AiConversationNodeOf<'reasoning'> = {
      kind: 'reasoning',
      key: 'reasoning:fixture',
      sourceKind: 'agent',
      sessionId: 'session-fixture',
      turnId: 'turn-1',
      stepId: 'step-1',
      firstSeq: 1,
      lastSeq: 2,
      timestamp: '2026-09-03T00:00:00.000Z',
      requestId: 'request-1',
      summary: 'Inspect the service state',
      content: 'Inspect the service state\nChoose the safe read-only command.',
      state: 'completed',
    };
    const { container } = render(<AiConversationNodeList nodes={[reasoning]} />);

    const disclosure = screen.getByRole('button', { name: 'Reasoning Inspect the service state' });
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    expect(disclosure.querySelector('.ai-disclosure-summary')).toHaveClass('truncate');
    expect(disclosure.querySelector('.ai-disclosure-summary')).not.toHaveClass('line-clamp-2');
    expect(getComputedStyle(disclosure.querySelector('.ai-disclosure-leading > svg:first-child')!).translate).toBe('0 -0.5px');
    expect(getComputedStyle(disclosure.querySelector('.ai-disclosure-leading > svg:first-child')!).marginInlineEnd).toBe('0px');
    expect(getComputedStyle(disclosure.querySelector('.ai-disclosure-leading > .ai-disclosure-chevron')!).marginInlineEnd).toBe('0px');
    expect(container.querySelector('.ai-reasoning-body')).toBeNull();
    await user.click(disclosure);
    expect(container.querySelector('.ai-reasoning-body'))
      .toHaveTextContent('Inspect the service state Choose the safe read-only command.');
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(getComputedStyle(disclosure.querySelector('.ai-disclosure-leading > svg:first-child')!).opacity).not.toBe('0');
    expect(getComputedStyle(disclosure.querySelector('.ai-disclosure-leading > .ai-disclosure-chevron')!).opacity).toBe('0');
    expect(disclosure.querySelector('.ai-disclosure-summary')).toHaveClass('truncate');
    expect(disclosure.querySelector('.ai-disclosure-summary')).not.toHaveClass('whitespace-pre-wrap', 'overflow-auto');
    await user.click(disclosure);
    expect(disclosure.querySelector('.ai-disclosure-summary')).toHaveClass('truncate');
    expect(container.querySelectorAll('[data-ai-running-indicator]')).toHaveLength(0);
  });

  it.each([
    ['terminal.exec', null, 'terminal'],
    ['read_terminal', null, 'terminal'],
    ['write_terminal_input', null, 'terminal'],
    ['write_stdin', null, 'terminal'],
    ['read_file', null, 'read'],
    ['search_text', null, 'search'],
    ['web.fetch', null, 'web'],
    ['apply_patch', null, 'edit'],
    ['write_file', null, 'write'],
    ['python', null, 'code'],
    ['provider.tool', 'write_file', 'write'],
    ['provider.tool', 'mcp::server::already_processed', 'generic'],
    ['vendor.future_capability', null, 'generic'],
  ] as const)('classifies %s with the %s native identity as %s', (name, nativeName, variant) => {
    expect(classifyAiTool(name, nativeName)).toBe(variant);
  });

  it('uses real native file contracts for paths, diff totals, and replacement uncertainty', async () => {
    const user = userEvent.setup();
    const write = toolNode({
      key: 'tool:write',
      callId: 'call-write',
      name: 'provider.tool',
      nativeName: 'write_file',
      title: 'write_file',
      summary: 'write_file completed',
      state: 'succeeded',
      durationMs: 24,
      input: {
        path: 'todo-app/package.json',
        content: '{\n  "name": "todo-app"\n}\n',
        precondition: { mustNotExist: true },
      },
      output: { written: true, operation: 'create', path: 'todo-app/package.json' },
    });
    const longLine = '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">';
    const patch = [
      '--- original',
      '+++ modified',
      '@@ -1,2 +1,3 @@',
      '-old',
      '+new',
      ' kept',
      `+${longLine}`,
      '',
    ].join('\n');
    const edit = toolNode({
      key: 'tool:edit',
      callId: 'call-edit',
      name: 'provider.tool',
      nativeName: 'apply_patch',
      title: 'apply_patch',
      summary: 'Applied, re-read, and verified the exact native patch.',
      state: 'succeeded',
      input: {
        patch,
        preconditions: [{ path: 'todo-app/src/app.ts', sha256: 'a'.repeat(64) }],
      },
      output: {
        applied: true,
        diff: patch,
        files: [{ path: 'todo-app/src/app.ts', beforeSha256: 'a'.repeat(64), afterSha256: 'b'.repeat(64) }],
      },
    });
    const replace = toolNode({
      key: 'tool:replace',
      callId: 'call-replace',
      name: 'write_file',
      nativeName: 'write_file',
      title: 'write_file',
      summary: 'Wrote, re-read, and verified the exact UTF-8 file.',
      state: 'succeeded',
      input: {
        path: 'todo-app/tsconfig.json',
        content: '{\n  "strict": true\n}\n',
        precondition: { sha256: 'c'.repeat(64) },
      },
      output: { written: true, operation: 'replace', path: 'todo-app/tsconfig.json' },
    });
    const generic = toolNode({
      key: 'tool:orchestration',
      callId: 'call-orchestration',
      name: 'provider.future_tool',
      nativeName: null,
      title: 'Agent orchestration',
      summary: 'Delegate repository inspection',
      state: 'succeeded',
      input: { description: 'Delegate repository inspection' },
    });
    const { container } = render(<AiConversationNodeList nodes={[write, edit, replace, generic]} />);

    const writeSeat = container.querySelector('[data-ai-node-key="tool:write"]') as HTMLElement;
    const writeRow = within(writeSeat).getByRole('button', {
      name: 'Write: todo-app/package.json +3 -0',
    });
    expect(writeSeat.querySelector('[data-tool-variant="write"]')).toBeInTheDocument();
    expect(writeRow).toHaveTextContent('Write');
    expect(writeRow).toHaveTextContent('todo-app/package.json');
    expect(writeRow.querySelector('.ai-tool-diff-stat')).toHaveTextContent('+3 -0');
    const writeMeta = writeRow.querySelector('.ai-tool-meta');
    expect(writeMeta).toHaveClass('inline-flex', 'items-baseline', 'gap-2');
    expect(writeMeta).toHaveTextContent('+3 -024 ms');
    expect(writeRow).not.toHaveTextContent('write_file completed');

    const editSeat = container.querySelector('[data-ai-node-key="tool:edit"]') as HTMLElement;
    const editRow = within(editSeat).getByRole('button', {
      name: 'Edit: todo-app/src/app.ts +2 -1',
    });
    await user.click(editRow);
    const diff = editSeat.querySelector('[data-ai-tool-view="diff"]') as HTMLElement;
    expect(diff).toHaveTextContent('todo-app/src/app.ts');
    expect(diff.querySelectorAll('[data-diff="removed"]')).toHaveLength(1);
    expect(diff.querySelectorAll('[data-diff="added"]')).toHaveLength(2);
    expect(Array.from(diff.querySelectorAll('[data-diff]'), (line) => [
      line.getAttribute('data-diff'), line.textContent,
    ])).toEqual([
      ['removed', '1old'],
      ['added', '1new'],
      ['context', '2kept'],
      ['added', `3${longLine}`],
    ]);
    expect(diff.querySelector('section')).toHaveClass('min-w-0', 'max-w-full');
    expect(diff.querySelector('.ai-block-banner')).toHaveClass('ai-content-header', 'ai-tool-surface-header', 'min-h-6', 'px-3.5');
    expect(diff).toHaveClass('overflow-hidden');
    expect(diff.querySelector('.ai-diff-content')).toHaveClass('max-h-65');
    expect(diff.querySelector('[data-slot="scroll-area-viewport"]')).toHaveStyle({ overflow: 'scroll' });
    expect(diff.querySelector('.ai-diff-body')).toHaveClass(
      'min-w-0', 'max-w-full', 'whitespace-pre',
    );
    expect(diff.querySelector('.ai-diff-body')).not.toHaveClass('whitespace-pre-wrap');
    expect(diff.querySelectorAll('[data-diff="added"]')[1]?.textContent).toBe(`3${longLine}`);

    const replaceSeat = container.querySelector('[data-ai-node-key="tool:replace"]') as HTMLElement;
    const replaceRow = within(replaceSeat).getByRole('button', {
      name: 'Write: todo-app/tsconfig.json',
    });
    expect(replaceRow.querySelector('.ai-tool-diff-stat')).toBeNull();
    expect(within(container.querySelector('[data-ai-node-key="tool:orchestration"]') as HTMLElement)
      .getByRole('button', { name: 'Agent orchestration: Delegate repository inspection' }))
      .toBeVisible();
  });

  it('highlights code safely and preserves offset patch line numbers', async () => {
    const user = userEvent.setup();
    const patch = '--- a/example.ts\n+++ b/example.ts\n@@ -124,2 +124,2 @@\n-const value = 1;\n+const value = "<img src=x onerror=alert(1)>";\n keep\n';
    const edit = toolNode({ name: 'apply_patch', nativeName: 'apply_patch', state: 'succeeded', input: { patch }, output: { diff: patch } });
    const { container } = render(<AiConversationNodeList nodes={[edit]} />);
    await user.click(container.querySelector('.ai-tool-row') ?? screen.getAllByRole('button')[0]);
    const diff = container.querySelector('[data-ai-tool-view="diff"]') as HTMLElement;
    expect(Array.from(diff.querySelectorAll('.ai-diff-line-number'), (line) => line.textContent)).toEqual(['124', '124', '125']);
    expect(diff.querySelector('.hljs-keyword')).toHaveTextContent('const');
    expect(diff.querySelector('.hljs-string')).toHaveTextContent('<img src=x onerror=alert(1)>');
    expect(diff.querySelector('img')).toBeNull();
    expect(diff.querySelector('[data-diff-count="added"]')).toHaveTextContent('+1');
    expect(diff.querySelector('[data-diff-count="removed"]')).toHaveTextContent('-1');
  });

  it('shows only changed lines in structured edit totals while keeping context and deletions in order', async () => {
    const user = userEvent.setup();
    const edit = toolNode({
      key: 'tool:structured-edit',
      name: 'edit_file',
      nativeName: 'edit_file',
      state: 'succeeded',
      input: { path: 'src/example.ts' },
      output: {
        diffs: [{
          path: 'src/example.ts',
          oldText: 'same\nold\nkeep\nremove\n',
          newText: 'same\nnew\nkeep\n',
        }],
      },
    });
    const { container } = render(<AiConversationNodeList nodes={[edit]} />);
    await user.click(screen.getByRole('button', { name: 'Edit: src/example.ts +1 -2' }));

    expect(Array.from(container.querySelectorAll('[data-ai-tool-view="diff"] [data-diff]'), (line) => [
      line.getAttribute('data-diff'), line.textContent,
    ])).toEqual([
      ['context', '1same'],
      ['removed', '2old'],
      ['added', '2new'],
      ['context', '3keep'],
      ['removed', '4remove'],
    ]);
  });

  it('keeps a late change visible in compact mode without comparing unchanged large file sections', async () => {
    const user = userEvent.setup();
    const shared = `${Array.from({ length: 1_800 }, (_, index) => `same-${index.toString().padStart(4, '0')}`).join('\n')}\n`;
    const edit = toolNode({
      key: 'tool:late-edit', name: 'edit_file', nativeName: 'edit_file', state: 'succeeded',
      input: { path: 'src/large.ts' },
      output: { diffs: [{ path: 'src/large.ts', oldText: `${shared}old\nend\n`, newText: `${shared}new\nend\n` }] },
    });
    const { container } = render(<AiConversationNodeList nodes={[edit]} />);
    await user.click(screen.getByRole('button', { name: 'Edit: src/large.ts +1 -1' }));

    const diff = container.querySelector('[data-ai-tool-view="diff"]') as HTMLElement;
    const visible = Array.from(diff.querySelectorAll('[data-diff]'), (line) => line.textContent);
    expect(visible).toHaveLength(1803);
    expect(visible.slice(-6)).toEqual(['1798same-1797', '1799same-1798', '1800same-1799', '1801old', '1801new', '1802end']);
    expect(diff.querySelector('.ai-diff-content')).toHaveClass('max-h-65');
    expect(diff.querySelector('[data-diff-simplified]')).toBeNull();
  });

  it('bounds large unrelated replacements and labels their simplified diff without exact totals', async () => {
    const user = userEvent.setup();
    const oldText = `${Array.from({ length: 2_000 }, (_, index) => `before-${index}`).join('\n')}\n`;
    const newText = `${Array.from({ length: 2_000 }, (_, index) => `after-${index}`).join('\n')}\n`;
    const edit = toolNode({
      key: 'tool:large-replacement', name: 'edit_file', nativeName: 'edit_file', state: 'succeeded',
      input: { path: 'src/replaced.ts' },
      output: { diffs: [{ path: 'src/replaced.ts', oldText, newText }] },
    });
    const { container } = render(<AiConversationNodeList nodes={[edit]} />);
    const row = screen.getByRole('button', { name: 'Edit: src/replaced.ts' });
    expect(row.querySelector('.ai-tool-diff-stat')).toBeNull();
    await user.click(row);

    const diff = container.querySelector('[data-ai-tool-view="diff"]') as HTMLElement;
    expect(diff.querySelector('[data-diff-simplified]')).toHaveTextContent(
      'Large change shown as a whole block; line totals are omitted.',
    );
    expect(diff.querySelectorAll('[data-diff="removed"]')).toHaveLength(2000);
    expect(diff.querySelectorAll('[data-diff="added"]')).toHaveLength(2000);
    expect(diff.querySelector('.ai-diff-content')).toHaveClass('max-h-65');
  });

  it('previews running native edit_file camelCase strings as a diff without fake line numbers, then upgrades to real unified diff lines', async () => {
    const user = userEvent.setup();
    const runningEdit = toolNode({
      key: 'tool:running-edit',
      callId: 'call-running-edit',
      name: 'edit_file',
      nativeName: 'edit_file',
      state: 'running',
      input: {
        path: 'shellspan_diff_demo_edit/app.ts',
        connectionPolicyBinding: 'b'.repeat(64),
        oldString: 'if (value < min) {\n  return min;\n}',
        newString: 'if (value < min) {\n  return Math.round(min);\n}',
        precondition: { sha256: 'a'.repeat(64) },
      },
      output: null,
    });
    const { container, rerender } = render(<AiConversationNodeList nodes={[runningEdit]} />);
    const row = screen.getByRole('button', { name: 'Edit: shellspan_diff_demo_edit/app.ts' });
    expect(row.querySelector('.ai-tool-diff-stat')).toBeNull();
    await user.click(row);

    const preview = container.querySelector('[data-ai-tool-view="diff"]') as HTMLElement;
    expect(preview).toBeInTheDocument();
    expect(container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();
    expect(preview).not.toHaveTextContent('connectionPolicyBinding');
    expect(preview.querySelector('[data-diff-count="added"]')).toBeNull();
    expect(Array.from(preview.querySelectorAll('.ai-diff-line-number'), (el) => el.textContent)).toEqual([
      '\u00a0', '-', '+', '\u00a0',
    ]);
    expect(Array.from(preview.querySelectorAll('[data-diff]'), (line) => [
      line.getAttribute('data-diff'), line.querySelector('.ai-diff-code')?.textContent,
    ])).toEqual([
      ['context', 'if (value < min) {'],
      ['removed', '  return min;'],
      ['added', '  return Math.round(min);'],
      ['context', '}'],
    ]);

    const unified = [
      '--- a/shellspan_diff_demo_edit/app.ts',
      '+++ b/shellspan_diff_demo_edit/app.ts',
      '@@ -11,3 +11,3 @@',
      ' if (value < min) {',
      '-  return min;',
      '+  return Math.round(min);',
      ' }',
      '',
    ].join('\n');
    rerender(<AiConversationNodeList nodes={[{
      ...runningEdit,
      state: 'succeeded',
      durationMs: 6100,
      output: { applied: true, diff: unified },
    }]} />);

    const completed = container.querySelector('[data-ai-tool-view="diff"]') as HTMLElement;
    expect(completed.querySelector('[data-diff-count="added"]')).toHaveTextContent('+1');
    expect(completed.querySelector('[data-diff-count="removed"]')).toHaveTextContent('-1');
    expect(Array.from(completed.querySelectorAll('.ai-diff-line-number'), (el) => el.textContent)).toEqual([
      '11', '12', '12', '13',
    ]);
  });

  it('shows a pending diff surface instead of raw JSON while edit_file arguments are still preparing', async () => {
    const user = userEvent.setup();
    const preparingEdit = toolNode({
      key: 'tool:preparing-edit',
      callId: 'call-preparing-edit',
      name: 'edit_file',
      nativeName: 'edit_file',
      state: 'preparing',
      input: { path: 'src/app.ts' },
      output: null,
    });
    const { container } = render(<AiConversationNodeList nodes={[preparingEdit]} />);
    await user.click(screen.getByRole('button', { name: 'Edit: src/app.ts' }));

    const diff = container.querySelector('[data-ai-tool-view="diff"]') as HTMLElement;
    expect(diff).toBeInTheDocument();
    expect(container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();
    expect(diff.querySelector('[data-diff-pending]')).toHaveTextContent('Preparing');
  });

  it('expands running commands inline and renders completed and failed tool rows', async () => {
    const user = userEvent.setup();
    const openTool = vi.fn();
    const running = toolNode();
    const completed = toolNode({
      key: 'tool:read',
      callId: 'call-read',
      name: 'read_file',
      summary: '/srv/app/config.toml',
      state: 'succeeded',
      durationMs: 125,
      input: { path: '/srv/app/config.toml' },
      output: 'enabled = true',
    });
    const failed = toolNode({
      key: 'tool:future',
      callId: 'call-future',
      name: 'vendor.future_capability',
      nativeName: null,
      summary: 'Provider rejected the call',
      state: 'failed',
      input: { opaque: true },
      output: { message: 'Provider rejected the call' },
      error: 'Provider rejected the call',
    });
    const { container } = render(
      <AiConversationNodeList nodes={[running, completed, failed]} />,
    );
    const runningSeat = container.querySelector('[data-ai-node-key="tool:fixture"]') as HTMLElement;
    const completedSeat = container.querySelector('[data-ai-node-key="tool:read"]') as HTMLElement;
    const failedSeat = container.querySelector('[data-ai-node-key="tool:future"]') as HTMLElement;

    expect(runningSeat.querySelector('[data-tool-state="running"]')).toHaveAttribute('data-tool-variant', 'terminal');
    expect(getComputedStyle(runningSeat.querySelector('.ai-tool-row .ai-disclosure-leading > svg:first-child')!).translate).toBe('0 -0.5px');
    expect(completedSeat.querySelector('[data-tool-state="succeeded"]')).toHaveAttribute('data-tool-variant', 'read');
    expect(completedSeat).toHaveTextContent('125 ms');
    expect(failedSeat.querySelector('[data-tool-state="failed"]')).toHaveAttribute('data-tool-fallback');
    expect(within(failedSeat).getByRole('status')).toHaveTextContent('Failed');

    await user.click(within(runningSeat).getByRole('button', { name: 'Command: Run diagnostics' }));
    expect(runningSeat.querySelector('[data-ai-tool-view="terminal"]')).toBeInTheDocument();
    const toolPanel = runningSeat.querySelector<HTMLElement>(
      '.ai-tool-row-root > [data-slot="collapsible-content"]',
    );
    expect(getComputedStyle(toolPanel!).transitionProperty).toBe('height, opacity');
    expect(getComputedStyle(toolPanel!).overflow).toBe('hidden');
    expect(within(runningSeat).getByRole('button', { name: 'Show full command' })).toHaveTextContent('printf ready');
    expect(within(runningSeat).queryByRole('button', { name: 'Open details for terminal.exec' })).not.toBeInTheDocument();

    await user.click(within(failedSeat).getByRole('button', { name: 'Tool call: Call failed; expand for details' }));
    expect(failedSeat.querySelector('[data-ai-tool-view="generic"]')).toHaveTextContent('Provider rejected the call');
  });

  it('renders a produced artifact and preserves its details navigation', async () => {
    const user = userEvent.setup();
    const openArtifact = vi.fn();
    const artifact: AiConversationNodeOf<'artifact'> = {
      kind: 'artifact',
      key: 'artifact:report',
      sourceKind: 'agent',
      sessionId: 'session-fixture',
      turnId: 'turn-1',
      stepId: 'step-1',
      firstSeq: 1,
      lastSeq: 1,
      timestamp: '2026-09-03T00:00:00.000Z',
      artifactId: 'report',
      artifactKind: 'text',
      title: 'Deployment report',
      sizeBytes: 42,
      mediaType: 'text/plain',
      sha256: 'abc123',
      sensitivity: 'internal',
    };
    const { container } = render(<AiConversationNodeList nodes={[artifact]} onOpenArtifact={openArtifact} />);

    expect(screen.getByText('Produced')).toBeVisible();
    expect(screen.getByText('42 B')).toBeVisible();
    expect(container.querySelector('.ai-produced-files')).toHaveClass('min-h-6', 'items-center');
    expect(container.querySelector('.ai-produced-files-label')).toHaveClass('gap-1');
    expect(container.querySelector('.ai-produced-files-label > span')).toHaveClass('size-4', 'items-center', 'justify-center');
    expect(getComputedStyle(container.querySelector('.ai-produced-files-label svg')!).translate).toBe('0 -0.5px');
    await user.click(screen.getByRole('button', { name: 'Open artifact Deployment report' }));
    expect(openArtifact).toHaveBeenCalledWith(artifact);
  });

  it('aligns approval icons and labels with tool rows', () => {
    const tool = toolNode({ key: 'tool:alignment', state: 'succeeded' });
    const approval: AiConversationNodeOf<'approvalMarker'> = {
      kind: 'approvalMarker', key: 'approval:alignment', sourceKind: 'agent',
      sessionId: 'session-fixture', turnId: 'turn-1', stepId: 'step-1',
      firstSeq: 2, lastSeq: 2, timestamp: '2026-09-03T00:00:00.000Z',
      approvalId: 'approval-1', requestId: 'request-1', callId: tool.callId,
      status: 'approved', risk: 'readOnly', prompt: null, reason: null,
      expiresAtUnixMs: null,
    };
    const { container } = render(<AiConversationNodeList nodes={[tool, approval]} />);
    const toolRow = container.querySelector<HTMLElement>('.ai-tool-row')!;
    const approvalRow = container.querySelector<HTMLElement>('.ai-transcript-notice[data-variant="approval"]')!;

    expect(approvalRow).toHaveTextContent('Approved');
    expect(approvalRow).toHaveClass('flex', 'h-6', 'items-center');
    expect(approvalRow.querySelector('.ai-disclosure-leading')).toHaveClass('mr-1', 'size-4');
    expect(approvalRow.querySelector('.ai-disclosure-title')).toHaveClass('shrink-0');
    expect(getComputedStyle(approvalRow).lineHeight).toBe(getComputedStyle(toolRow.querySelector('.ai-disclosure-title')!).lineHeight);
    expect(getComputedStyle(approvalRow.querySelector('svg')!).translate).toBe('0 -0.5px');
  });

  it('renders only real tail metrics and keeps long generic payloads bounded at narrow widths', async () => {
    const user = userEvent.setup();
    const longValue = `/very-long-segment-${'x'.repeat(80)}`.repeat(20);
    const generic = toolNode({
      key: 'tool:narrow',
      callId: 'call-narrow',
      name: 'vendor.future_capability',
      nativeName: null,
      summary: 'Unknown long payload',
      state: 'succeeded',
      input: { path: longValue },
      output: { value: longValue },
    });
    const projectedTail = projectAgentChatNodes(agentSessionEventFixture)
      .find((node): node is AiConversationNodeOf<'turnTail'> => node.kind === 'turnTail');
    expect(projectedTail).toBeDefined();
    if (!projectedTail) return;
    const stats: AiConversationNodeOf<'turnTail'> = {
      ...projectedTail,
      stats: {
        ...projectedTail.stats,
        stepCount: 2,
        modelDurationMs: null,
        toolDurationMs: 220,
        averageTimeToFirstTokenMs: null,
        uncachedInputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        tokensPerSecond: null,
        usageComplete: false,
      },
    };
    const { container } = render(
      <div className="ai-panel-shell" style={{ width: 240 }}>
        <AiConversationNodeList nodes={[generic, stats]} />
      </div>,
    );

    await user.click(screen.getByRole('button', { name: 'Tool call: Unknown long payload' }));
    const flow = container.querySelector('[data-ai-node-key="tool:narrow"]') as HTMLElement;
    const card = flow.querySelector('[data-ai-tool-view="generic"]') as HTMLElement;
    const payload = flow.querySelector('.ai-io-text') as HTMLElement;
    expect(flow).toHaveClass('min-w-0');
    expect(card).toHaveClass('ai-read-block', 'max-w-[calc(100%-4px)]', 'overflow-hidden');
    expect(card.querySelector('.ai-io-label')).toBeNull();
    expect(card.querySelector('.ai-io-input')).toHaveClass('max-h-65');
    expect(card.querySelector('.ai-io-output')).toHaveClass('max-h-65');
    expect(card.querySelector('[data-slot="scroll-area-viewport"]')).toHaveStyle({ overflow: 'scroll' });
    expect(payload).toHaveClass('[overflow-wrap:anywhere]');

    const footer = screen.getByLabelText('Turn statistics');
    expect(within(footer).queryByRole('button', { name: /^Usage/ })).not.toBeInTheDocument();
    await user.click(within(footer).getByRole('button', { name: /^Time / }));
    const details = await screen.findByRole('dialog', { name: 'Turn timing and speed' });
    expect(details.querySelector('[data-stat="steps"]')).toHaveTextContent('2');
    expect(details.querySelector('[data-stat="tools"]')).toHaveTextContent('0.2s');
    for (const missing of ['model', 'ttft', 'rate', 'tokens']) {
      expect(details.querySelector(`[data-stat="${missing}"]`)).not.toBeInTheDocument();
    }
    const statsRow = footer.querySelector('.ai-turn-stats') as HTMLElement;
    expect(statsRow).toHaveClass('flex', 'flex-wrap', 'overflow-visible');
    await waitFor(() => expect(payload).toHaveTextContent('/very-long-segment'));
  });

  it('switches cleanly between ordinary tools and subagent tools without Rules of Hooks errors', () => {
    const regularTool = toolNode({
      key: 'tool:switch',
      name: 'run_terminal_command',
      nativeName: 'run_terminal_command',
      state: 'succeeded',
      input: { command: 'uptime' },
      output: 'up 10 days',
    });
    const subagentTool = toolNode({
      key: 'tool:switch',
      name: 'spawn_one_shot_agent',
      nativeName: 'spawn_one_shot_agent',
      state: 'running',
      input: { role: 'explorer', goal: 'Inspect logs' },
      output: null,
    });

    const inspectTool = toolNode({
      key: 'tool:inspect',
      name: 'inspect_child_agent',
      nativeName: 'inspect_child_agent',
      state: 'succeeded',
      input: { childSessionId: 'child-1' },
      output: {
        snapshot: {
          status: 'failed',
          header: {
            sessionId: 'child-1',
            goal: 'Check upstream health',
            subagent: { role: 'operator' },
          },
        },
      },
    });

    const { rerender, container } = render(<AiToolRow node={regularTool} />);
    expect(container.querySelector('.ai-tool-row-root')).toBeVisible();
    expect(container.querySelector('[data-slot="ai-subagent-card"]')).toBeNull();

    rerender(<AiToolRow node={subagentTool} />);
    expect(container.querySelector('[data-slot="ai-subagent-card"]')).toBeVisible();
    expect(container.querySelector('.ai-tool-row-root')).toBeNull();

    rerender(<AiToolRow node={inspectTool} />);
    expect(container.querySelector('.ai-tool-row-root')).toBeVisible();
    expect(container.querySelector('[data-slot="ai-subagent-card"]')).toBeNull();

    rerender(<AiToolRow node={regularTool} />);
    expect(container.querySelector('.ai-tool-row-root')).toBeVisible();
  });

  it.each(['zh-CN', 'en-US'] as const)('renders session reference with the unified tool text surface in %s', async (locale) => {
    await initI18n(locale);
    useAppStore.setState({ locale });
    const user = userEvent.setup();
    const label = locale === 'zh-CN' ? '会话引用' : 'Session reference';
    const referenceNode: AiConversationNodeOf<'contextInjection'> = {
      kind: 'contextInjection',
      key: 'context:session-ref',
      sourceKind: 'agent',
      sessionId: 'child-session-1',
      turnId: 'turn-1',
      stepId: null,
      firstSeq: 1,
      lastSeq: 1,
      timestamp: '2026-11-21T00:00:00.000Z',
      messageId: 'msg-session-ref',
      content: 'You are an Operator child Agent.\nGoal: check disk usage.',
      provenance: { kind: 'session-reference', producerId: 'subagent-session', label: 'Subagent session' },
    };
    const { container } = render(
      <div className="ai-panel-shell">
        <AiConversationNodeList nodes={[referenceNode]} />
      </div>,
    );

    const trigger = screen.getByRole('button', { name: label });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    const card = container.querySelector('.ai-io-card') as HTMLElement;
    expect(card).toBeInTheDocument();
    expect(card).toHaveClass('ml-1', 'max-w-[calc(100%-4px)]');
    expect(card.querySelector('.ai-tool-surface-header')).toBeNull();
    const viewport = card.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement;
    expect(viewport).toBeInTheDocument();
    expect(viewport).toHaveAttribute('aria-label', label);
    expect(viewport.closest('.ai-tool-scroll-area')).toHaveClass('max-h-65');
    const pre = viewport.querySelector('pre') as HTMLElement;
    expect(pre).toHaveClass('ai-content-code', 'whitespace-pre-wrap');
    expect(getComputedStyle(pre).paddingRight).toBe(getComputedStyle(pre).paddingLeft);
    expect(pre.textContent).toBe(referenceNode.content);
    expect(container.querySelector('.ai-semantic-note-body')).toBeNull();
    const copy = within(card).getByRole('button', { name: locale === 'zh-CN' ? '复制' : 'Copy' });
    expect(copy.closest('[data-ai-copy-region]')).toContainElement(viewport);
  });

  it('aligns expanded system prompt notes to the shared 4px disclosure card inset', async () => {
    await initI18n('en-US');
    const user = userEvent.setup();
    const promptNode: AiConversationNodeOf<'systemPrompt'> = {
      kind: 'systemPrompt',
      key: 'system-prompt:indent',
      sourceKind: 'agent',
      sessionId: 'session-1',
      turnId: null,
      stepId: null,
      firstSeq: 1,
      lastSeq: 1,
      timestamp: '2026-12-07T00:00:00.000Z',
      requestId: 'req-1',
      requestIds: ['req-1'],
      providerId: 'openai',
      model: 'gpt-5',
      reasoningEffort: null,
      seriesId: 'series-1',
      content: 'System instructions for diagnostics.',
      toolSchemas: [],
    };
    const { container } = render(<AiConversationNodeList nodes={[promptNode]} />);
    await user.click(screen.getByRole('button', { name: 'System prompt' }));
    const noteBody = container.querySelector('.ai-semantic-note-body');
    expect(noteBody).toHaveClass('ml-1', 'w-[calc(100%-4px)]');
    expect(noteBody).not.toHaveClass('ml-[22px]', 'w-[calc(100%-22px)]');
  });

  it('matches non-zero exit code typography in tool row meta to duration typography', async () => {
    await initI18n('zh-CN');
    const failedCommand = toolNode({
      key: 'tool:exit-code-meta',
      callId: 'call-exit-code-meta',
      name: 'run_terminal_command',
      nativeName: 'run_terminal_command',
      summary: '统计 SSH 暴力破解失败次数',
      state: 'succeeded',
      durationMs: 1300,
      input: { command: 'grep "Failed password" /var/log/secure' },
      output: { exitCode: 1, stdout: '', stderr: '' },
      error: null,
    });

    const { container } = render(<AiConversationNodeList nodes={[failedCommand]} />);
    const exitCodeEl = container.querySelector<HTMLElement>('[data-slot="ai-tool-row-exit-code"]');
    const durationEl = container.querySelector<HTMLElement>('.ai-tool-duration');

    expect(exitCodeEl).toHaveTextContent('退出码 1');
    expect(durationEl).toHaveTextContent('1.3秒');
    expect(getComputedStyle(exitCodeEl!).fontSize).toBe('11px');
    expect(getComputedStyle(exitCodeEl!).lineHeight).toBe('20px');
    expect(getComputedStyle(exitCodeEl!).fontSize).toBe(getComputedStyle(durationEl!).fontSize);
    expect(getComputedStyle(exitCodeEl!).lineHeight).toBe(getComputedStyle(durationEl!).lineHeight);
  });

  it('keeps expanded tool row main strut typography matched to title and summary to prevent baseline shift', async () => {
    await initI18n('zh-CN');
    const user = userEvent.setup();
    const command = toolNode({
      key: 'tool:expanded-summary-baseline',
      callId: 'call-expanded-summary-baseline',
      name: 'run_terminal_command',
      nativeName: 'run_terminal_command',
      summary: '确认主机身份、系统类型、日志目录位置与失败服务列表，定位日志来源',
      state: 'succeeded',
      durationMs: 1000,
      input: { command: 'cat /etc/os-release' },
      output: { exitCode: 0, stdout: 'NAME="TencentOS Server"\n', stderr: '' },
      error: null,
    });

    const { container } = render(<AiConversationNodeList nodes={[command]} />);
    const trigger = container.querySelector<HTMLButtonElement>('.ai-tool-row')!;
    const main = trigger.querySelector<HTMLElement>('.ai-tool-row-main')!;
    const title = trigger.querySelector<HTMLElement>('.ai-disclosure-title')!;
    const summary = trigger.querySelector<HTMLElement>('.ai-disclosure-summary')!;

    await user.click(trigger);

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(main).toHaveClass('block');
    expect(summary).toHaveClass('inline');
    expect(getComputedStyle(main).fontSize).toBe(getComputedStyle(title).fontSize);
    expect(getComputedStyle(main).fontSize).toBe(getComputedStyle(summary).fontSize);
    expect(getComputedStyle(main).lineHeight).toBe(getComputedStyle(summary).lineHeight);
  });

  it('localizes machine-generated approval markers and hides opaque internal terminal UUIDs', async () => {
    await initI18n('zh-CN');
    const expiredInternal: AiConversationNodeOf<'approvalMarker'> = {
      kind: 'approvalMarker',
      key: 'approval:internal-uuid',
      sourceKind: 'agent',
      sessionId: 'session-1',
      turnId: 'turn-1',
      stepId: 'step-1',
      approvalId: 'approval-1',
      requestId: 'request-1',
      callId: 'call-1',
      status: 'expired',
      risk: 'sensitiveRead',
      prompt: 'Allow search_text on terminal-93323d4c-62dc-4960-a227-bb46c5112233 for Session task task-1 / turn turn-1 / step step-1?\n\nNative effect: SensitiveRead',
      reason: 'Approval expired',
      expiresAtUnixMs: null,
      firstSeq: 1,
      lastSeq: 1,
      timestamp: '2026-12-17T00:00:00Z',
    };
    const rejectedNamedHost: AiConversationNodeOf<'approvalMarker'> = {
      ...expiredInternal,
      key: 'approval:named-host',
      approvalId: 'approval-2',
      status: 'rejected',
      prompt: 'Allow exec_command on remote-web-01 for Session task task-1?',
      reason: null,
    };

    const { container } = render(
      <AiConversationNodeList nodes={[expiredInternal, rejectedNamedHost]} />,
    );
    const notices = container.querySelectorAll('.ai-transcript-notice');
    expect(notices).toHaveLength(2);
    expect(notices[0].textContent).toContain('批准请求已过期');
    expect(notices[0].textContent).toContain('搜索文件名或文件内容');
    expect(notices[0].textContent).not.toContain('search_text');
    expect(notices[0].textContent).not.toContain('terminal-93323d4c');
    expect(notices[1].textContent).toContain('已拒绝');
    expect(notices[1].textContent).toContain('运行命令 · remote-web-01');
  });

  it('hides automatic policy approvals inside turn processes and keeps consecutive read-only tools grouped', async () => {
    await initI18n('zh-CN');
    const readOne = toolNode({
      key: 'tool:read-1',
      callId: 'call-read-1',
      name: 'read_file',
      nativeName: 'read_file',
      state: 'succeeded',
      input: { path: '/etc/nginx/nginx.conf' },
      output: { content: 'worker_processes auto;' },
      firstSeq: 1,
      lastSeq: 2,
    });
    const autoApprovalOne: AiConversationNodeOf<'approvalMarker'> = {
      kind: 'approvalMarker',
      key: 'approval:req-1:call-read-1',
      sourceKind: 'agent',
      sessionId: 'session-1',
      turnId: 'turn-1',
      stepId: 'step-1',
      approvalId: 'req-1:call-read-1',
      requestId: 'req-1',
      callId: 'call-read-1',
      status: 'approved',
      risk: 'readOnly',
      prompt: null,
      reason: 'nativePolicyAutoApproved',
      expiresAtUnixMs: null,
      automatic: true,
      firstSeq: 3,
      lastSeq: 3,
      timestamp: '2026-12-24T00:00:00Z',
    };
    const readTwo = toolNode({
      key: 'tool:read-2',
      callId: 'call-read-2',
      name: 'search_text',
      nativeName: 'search_text',
      state: 'succeeded',
      input: { query: 'H115', path: '/etc/systemd' },
      output: { matches: [] },
      firstSeq: 4,
      lastSeq: 5,
    });
    const autoApprovalTwo: AiConversationNodeOf<'approvalMarker'> = {
      ...autoApprovalOne,
      key: 'approval:req-1:call-read-2',
      approvalId: 'req-1:call-read-2',
      callId: 'call-read-2',
      reason: 'frozenSkillsReadAuthorized',
      firstSeq: 6,
      lastSeq: 6,
    };
    const processNode: AiConversationNodeOf<'turnProcess'> = {
      kind: 'turnProcess',
      key: 'turn-process:turn-1',
      sourceKind: 'agent',
      sessionId: 'session-1',
      turnId: 'turn-1',
      stepId: null,
      status: 'running',
      answerGeneration: 'gen-1',
      hasStartBoundary: true,
      hasEndBoundary: false,
      childKeys: [readOne.key, autoApprovalOne.key, readTwo.key, autoApprovalTwo.key],
      children: [readOne, autoApprovalOne, readTwo, autoApprovalTwo],
      firstSeq: 1,
      lastSeq: 6,
      timestamp: '2026-12-24T00:00:00Z',
    };

    const { container } = render(<AiConversationNodeList nodes={[processNode]} />);
    expect(container.querySelector('[data-ai-process-child="approvalMarker"]')).toBeNull();
    expect(container.textContent).not.toContain('nativePolicyAutoApproved');
    expect(container.textContent).not.toContain('frozenSkillsReadAuthorized');
    expect(container.querySelectorAll('.ai-tool-group')).toHaveLength(1);
  });

  it('never leaks raw machine approval prompts on rejected tool rows without an input summary', async () => {
    await initI18n('zh-CN');
    const rejectedTool = toolNode({
      key: 'tool:rejected-no-input',
      callId: 'call-rejected-no-input',
      name: 'inspect_service',
      nativeName: 'inspect_service',
      state: 'rejected',
      summary: 'Rejected',
      input: {},
      output: null,
      approval: {
        approvalId: 'appr-1',
        requestId: 'req-1',
        status: 'rejected',
        risk: 'stateChange',
        prompt: 'Allow inspect_service on terminal-93323d4c-62dc-4960-a227-bb46c5112233 for Session task task-1?\n\nNative effect: StateChange',
        reason: 'Native approval was rejected: 先别操作',
        expiresAtUnixMs: null,
      },
    });

    const { container } = render(<AiConversationNodeList nodes={[rejectedTool]} />);
    expect(container.textContent).toContain('先别操作');
    expect(container.textContent).not.toContain('Allow inspect_service');
    expect(container.textContent).not.toContain('terminal-93323d4c');
  });

  it('uses unified compact 24px spacing and button sizing across user, assistant, and turn footer actions', () => {
    const projectedTail = projectAgentChatNodes(agentSessionEventFixture)
      .find((node): node is AiConversationNodeOf<'turnTail'> => node.kind === 'turnTail');
    expect(projectedTail).toBeDefined();
    if (!projectedTail) return;

    const userNode: AiConversationNodeOf<'userMessage'> = {
      kind: 'userMessage',
      key: 'user:actions-spacing',
      sourceKind: 'agent',
      sessionId: 'session-1',
      turnId: 'turn-1',
      stepId: null,
      firstSeq: 1,
      lastSeq: 1,
      timestamp: '2026-12-19T11:53:00Z',
      messageId: 'msg-user-1',
      content: '快速写一个简单的todo应用',
      delivery: 'committed',
    };
    const assistantNode: AiConversationNodeOf<'assistantMessage'> = {
      kind: 'assistantMessage',
      key: 'assistant:actions-spacing',
      sourceKind: 'agent',
      sessionId: 'session-1',
      turnId: 'turn-1',
      stepId: null,
      firstSeq: 2,
      lastSeq: 2,
      timestamp: '2026-12-19T11:54:00Z',
      messageId: 'msg-assistant-1',
      requestId: 'req-1',
      state: 'completed',
      hasTurnTail: false,
      blocks: [{ type: 'text', text: 'Done.' }],
    };
    const tailNode: AiConversationNodeOf<'turnTail'> = {
      ...projectedTail,
      summaryText: 'Summary',
    };

    const { container } = render(
      <AiMessageRewindContext.Provider value={{ enabled: true, onRequestRewind: vi.fn() }}>
        <AiConversationNodeList nodes={[userNode, assistantNode, tailNode]} />
      </AiMessageRewindContext.Provider>,
    );

    const userActions = container.querySelector('.ai-message-user .ai-message-actions') as HTMLElement;
    expect(userActions).toHaveClass('h-6', 'gap-1');
    expect(userActions.querySelector('time')).toHaveClass('mr-1');
    const userButtons = within(userActions).getAllByRole('button');
    expect(userButtons).toHaveLength(2);
    for (const button of userButtons) {
      expect(button).toHaveClass('size-6');
    }

    const assistantActions = container.querySelector('.ai-assistant-actions') as HTMLElement;
    expect(assistantActions).toHaveClass('h-6', 'gap-1', '-ml-1');
    expect(assistantActions.querySelector('time')).toHaveClass('ml-1');
    expect(within(assistantActions).getByRole('button')).toHaveClass('size-6');

    const footerActions = container.querySelector('.ai-turn-stats') as HTMLElement;
    expect(footerActions).toHaveClass('min-h-6', 'gap-x-1');
    expect(footerActions.querySelector('.ai-message-action')).toHaveClass('size-6');
    for (const trigger of footerActions.querySelectorAll('button[aria-haspopup="dialog"]')) {
      expect(trigger).toHaveClass('h-6', 'px-[5px]');
    }
  });
});
