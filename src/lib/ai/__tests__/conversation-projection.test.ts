import { describe, expect, it } from 'vitest';
import { conversationArtifacts } from '@/lib/ai/conversation-artifact';

import {
  aggregateDurableSessionStats,
  createAgentChatProjector,
  projectAgentChatNodes,
} from '@/lib/ai/conversation-projection';
import type {
  AiConversationNode,
  AiTurnProcessChildNode,
  AiTurnProcessNode,
} from '@/lib/ai/conversation-node';
import {
  agentSessionAllEventFamiliesFixture,
  agentSessionEventFixture,
  agentSessionWaitingApprovalEventFixture,
  sessionEvent,
} from '@/tests/fixtures/agent-session';
import { agentSessionBaselineScenarios } from '@/tests/fixtures/agent-session-baseline';
import type { AgentSessionEvent } from '@/types/agent-session';

const ALL_AGENT_EVENT_TYPES = [
  'session/created',
  'agent/created',
  'agent/status',
  'session/ended',
  'agent/inbox/spliced',
  'agent/inbox/item_updated',
  'agent/inbox/item_removed',
  'agent/inbox/item_steered',
  'agent/inbox/reordered',
  'session/renamed',
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'user/message',
  'assistant/chunk',
  'assistant/message',
  'request/header',
  'request/start',
  'request/context',
  'request/retry',
  'request/usage',
  'tool/call',
  'tool/approval',
  'tool/execution',
  'tool/result',
  'context/artifact',
  'compaction/start',
  'compaction/summary',
  'compaction/end',
  'subagent/descriptor',
  'subagent/message',
  'subagent/settled',
  'subagent/detached',
  'task/linked',
  'task/plan',
  'task/state',
  'task/evidence',
] satisfies readonly AgentSessionEvent['type'][];

function turnProcess(
  nodes: readonly AiConversationNode[],
  turnId = 'turn-01',
): AiTurnProcessNode {
  const node = nodes.find((candidate) => (
    candidate.kind === 'turnProcess' && candidate.turnId === turnId
  ));
  expect(node?.kind).toBe('turnProcess');
  return node as AiTurnProcessNode;
}

function processChild<Kind extends AiTurnProcessChildNode['kind']>(
  nodes: readonly AiConversationNode[],
  kind: Kind,
  turnId = 'turn-01',
): Extract<AiTurnProcessChildNode, { readonly kind: Kind }> | undefined {
  return turnProcess(nodes, turnId).children.find(
    (candidate): candidate is Extract<AiTurnProcessChildNode, { readonly kind: Kind }> => (
      candidate.kind === kind
    ),
  );
}

function projectionKeys(nodes: readonly AiConversationNode[]): readonly string[] {
  return nodes.flatMap((node) => (
    node.kind === 'turnProcess'
      ? [node.key, ...node.children.map((child) => `${node.key}/${child.key}`)]
      : [node.key]
  ));
}

function requestHeader(
  seq: number,
  changes: Partial<Extract<AgentSessionEvent, { type: 'request/header' }>['data']> = {},
): Extract<AgentSessionEvent, { type: 'request/header' }> {
  const header = agentSessionBaselineScenarios.hello.events.find(
    (event) => event.type === 'request/header',
  );
  if (!header) throw new Error('Missing baseline request header');
  return {
    ...header,
    seq,
    stepId: `step-${seq}`,
    timeUnixMs: header.timeUnixMs + seq * 100,
    data: {
      ...header.data,
      requestId: `request-${seq}`,
      reason: seq === 0 ? 'initial' : 'toolContinuation',
      series: { seriesId: `series-${seq}`, requestIndex: 0, startsSeries: true },
      ...changes,
    },
  };
}

describe('AI chat projection', () => {
  it('keeps abandoned preparation evidence out of chat without hiding admitted failures', () => {
    const attempt = sessionEvent(0, {
      type: 'context/artifact', turnId: 'preparation', stepId: 'step-preparation',
      data: { artifactId: 'attempt', kind: 'compaction-attempt', title: 'Summary attempt' },
    });
    const abandoned = sessionEvent(1, {
      type: 'step/preparation_abandoned', turnId: 'preparation', stepId: 'step-preparation',
      data: { reason: 'inputChanged', inputMessageIds: ['original-input'] },
    });
    const project = createAgentChatProjector();
    expect(project([attempt]).some(node => node.kind === 'artifact')).toBe(false);
    expect(project([attempt, abandoned])).toEqual([]);
    const admitted = projectAgentChatNodes([
      attempt,
      sessionEvent(1, { type: 'turn/start', turnId: 'preparation' }),
      sessionEvent(2, { type: 'turn/end', turnId: 'preparation', data: { reason: 'runtimeFailure: summary unavailable' } }),
    ]);
    expect(conversationArtifacts(admitted).some(node => node.artifactId === 'attempt')).toBe(true);
    expect(turnProcess(admitted, 'preparation').status).toBe('failed');
    const continued = project([
      attempt, abandoned,
      sessionEvent(2, { type: 'turn/start', turnId: 'current' }),
      sessionEvent(3, { type: 'turn/end', turnId: 'current', data: { reason: 'completed' } }),
    ]);
    expect(continued.every(node => node.turnId !== 'preparation')).toBe(true);
    expect(turnProcess(continued, 'current').status).toBe('completed');
  });

  it('keeps the fixture exhaustive over the current Event v5 union', () => {
    expect(new Set(agentSessionAllEventFamiliesFixture.map((event) => event.type)))
      .toEqual(new Set(ALL_AGENT_EVENT_TYPES));
  });

  it('projects hello as prompt, user, process, answer, and durable tail', () => {
    const nodes = projectAgentChatNodes(agentSessionBaselineScenarios.hello.events);
    expect(nodes.map((node) => node.kind)).toEqual([
      'systemPrompt',
      'userMessage',
      'turnProcess',
      'assistantMessage',
      'turnTail',
    ]);

    const prompt = nodes[0];
    expect(prompt).toMatchObject({
      kind: 'systemPrompt',
      requestIds: ['request-01'],
      providerId: 'deepseek',
      model: 'deepseek-flash',
    });
    const process = turnProcess(nodes);
    expect(process).toMatchObject({
      status: 'completed',
      hasStartBoundary: true,
      hasEndBoundary: true,
    });
    expect(process.children.map((child) => child.kind)).toEqual(['reasoning']);
    expect(process.children[0]).toMatchObject({
      key: 'reasoning:turn-01:step-01',
      content: 'Read the frozen context. Answer directly.',
      state: 'completed',
    });

    const answer = nodes.find((node) => node.kind === 'assistantMessage');
    expect(answer).toMatchObject({
      key: 'assistant:turn-01:step-01',
      state: 'completed',
      blocks: [
        { type: 'reasoning', text: 'Read the frozen context. Answer directly.' },
        { type: 'text', text: 'Hello! How can I help?' },
      ],
    });
    expect(nodes[nodes.length - 1]).toMatchObject({
      kind: 'turnTail',
      key: 'turn-tail:turn-01',
      stopReason: 'stop',
      stats: {
        turnCount: 1,
        stepCount: 1,
        requestCount: 1,
        modelDurationMs: 500,
        timeToFirstTokenMs: 200,
        timeToFirstTokenCount: 1,
        averageTimeToFirstTokenMs: 200,
        decodeDurationMs: 300,
        decodeTokens: 24,
        uncachedInputTokens: 56,
        cacheReadTokens: 64,
        cacheWriteTokens: 8,
        outputTokens: 24,
        reasoningTokens: 10,
        totalTokens: 144,
        tokensPerSecond: 80,
        usageComplete: true,
      },
    });
  });

  it('keeps direct answers free of synthetic reasoning', () => {
    const nodes = projectAgentChatNodes(agentSessionBaselineScenarios['direct-answer'].events);
    expect(turnProcess(nodes).children).toEqual([]);
    expect(nodes.find((node) => node.kind === 'assistantMessage')).toMatchObject({
      blocks: [{ type: 'text', text: 'Hello! How can I help?' }],
    });
  });

  it('keeps recorded tool identity and the settled result summary', () => {
    const nodes = projectAgentChatNodes(agentSessionBaselineScenarios['single-tool'].events);
    const tool = processChild(nodes, 'tool');

    expect(tool).toMatchObject({
      name: 'run_terminal_command',
      nativeName: 'run_terminal_command',
      title: 'Check service health',
      summary: 'active',
      state: 'succeeded',
      output: { exitCode: 0, output: 'active' },
    });
  });

  it('preserves prompt changes and subsequent reversions', () => {
    const changes = { systemPrompt: 'Updated execution policy.' };
    const events = [requestHeader(0), requestHeader(1, changes), requestHeader(2)];
    const prompts = projectAgentChatNodes(events).filter((node) => node.kind === 'systemPrompt');

    expect(prompts).toHaveLength(3);
    expect(new Set(prompts.map((node) => node.key)).size).toBe(3);
    expect(prompts.map((node) => ({ content: node.content, toolSchemas: node.toolSchemas })))
      .toEqual(events.map((event) => ({
        content: event.data.systemPrompt,
        toolSchemas: event.data.toolSchemas,
      })));
    expect(prompts.map((node) => node.requestIds)).toEqual([
      ['request-0'], ['request-1'], ['request-2'],
    ]);
  });

  it('reuses identical prompts across Turns', () => {
    const events = [requestHeader(0), { ...requestHeader(1), turnId: 'turn-02' }];
    const prompts = projectAgentChatNodes(events).filter((node) => node.kind === 'systemPrompt');

    expect(prompts.map((node) => node.turnId)).toEqual(['turn-01']);
    expect(prompts.map((node) => node.requestIds)).toEqual([['request-0', 'request-1']]);
  });

  it('keeps tool and model changes out of the system prompt rows', () => {
    const nodes = projectAgentChatNodes([
      requestHeader(0),
      requestHeader(1, { toolSchemas: [], snapshotReason: 'change' }),
      requestHeader(2, { model: 'another-model', snapshotReason: 'change' }),
    ]);
    expect(nodes.filter((node) => node.kind === 'systemPrompt')).toHaveLength(1);
  });

  it.each(['resume', 'series'] as const)('shows an unchanged prompt at a %s boundary', (snapshotReason) => {
    const events = [requestHeader(0), requestHeader(1, { snapshotReason })];
    const prompts = projectAgentChatNodes(events).filter((node) => node.kind === 'systemPrompt');
    expect(prompts).toHaveLength(2);
    expect(prompts[0].content).toBe(prompts[1].content);
    expect(prompts[0].key).not.toBe(prompts[1].key);
  });

  it('omits empty prompts and shows a prompt restored after removal', () => {
    const events = [requestHeader(0), requestHeader(1, { systemPrompt: '' }), requestHeader(2)];
    const prompts = projectAgentChatNodes(events).filter((node) => node.kind === 'systemPrompt');
    expect(prompts).toHaveLength(2);
    expect(prompts.every((node) => node.content !== '')).toBe(true);
  });

  it('keeps omitted usage unknown instead of projecting zeroes', () => {
    const nodes = projectAgentChatNodes(agentSessionBaselineScenarios['missing-usage'].events);
    expect(nodes[nodes.length - 1]).toMatchObject({
      kind: 'turnTail',
      usage: null,
      stats: {
        uncachedInputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        usageComplete: false,
      },
    });
  });

  it('keeps streaming reasoning and answer identities through final commit', () => {
    const events = agentSessionBaselineScenarios.hello.events;
    const reasoningIndexes = events.flatMap((event, index) => (
      event.type === 'assistant/chunk' && event.data.reasoningDelta ? [index] : []
    ));
    const textIndex = events.findIndex((event) => (
      event.type === 'assistant/chunk' && event.data.textDelta !== undefined
    ));
    const messageIndex = events.findIndex((event) => event.type === 'assistant/message');
    const first = projectAgentChatNodes(events.slice(0, reasoningIndexes[0] + 1));
    const second = projectAgentChatNodes(events.slice(0, reasoningIndexes[1] + 1));
    const streaming = projectAgentChatNodes(events.slice(0, textIndex + 1));
    const committed = projectAgentChatNodes(events.slice(0, messageIndex + 1));
    const textEvent = events[textIndex]!;
    const continuedTextEvent: AgentSessionEvent = {
      version: textEvent.version,
      sessionId: textEvent.sessionId,
      seq: textEvent.seq + 1,
      timeUnixMs: textEvent.timeUnixMs + 100,
      turnId: textEvent.turnId,
      stepId: textEvent.stepId,
      type: 'assistant/chunk',
      data: { requestId: 'request-01', textDelta: ' Still answering.' },
    };
    const continuedStreaming = projectAgentChatNodes([
      ...events.slice(0, textIndex + 1),
      continuedTextEvent,
    ]);

    const firstReasoning = processChild(first, 'reasoning');
    const secondReasoning = processChild(second, 'reasoning');
    const streamingAnswer = streaming.find((node) => node.kind === 'assistantMessage');
    const committedAnswer = committed.find((node) => node.kind === 'assistantMessage');
    expect(secondReasoning).toMatchObject({
      key: firstReasoning?.key,
      content: 'Read the frozen context. Answer directly.',
      state: 'streaming',
    });
    expect(processChild(streaming, 'reasoning')).toMatchObject({
      key: firstReasoning?.key,
      content: 'Read the frozen context. Answer directly.',
      state: 'settled',
      lastSeq: events[textIndex]?.seq,
    });
    expect(processChild(continuedStreaming, 'reasoning')).toMatchObject({
      state: 'settled',
      lastSeq: events[textIndex]?.seq,
    });
    expect(processChild(committed, 'reasoning')).toMatchObject({
      key: firstReasoning?.key,
      content: 'Read the frozen context. Answer directly.',
      state: 'completed',
      lastSeq: events[messageIndex]?.seq,
    });
    expect(committedAnswer).toMatchObject({
      key: streamingAnswer?.key,
      state: 'completed',
      blocks: expect.arrayContaining([{ type: 'text', text: 'Hello! How can I help?' }]),
    });
  });

  it('keeps reasoning streaming across whitespace-only answer chunks', () => {
    const events = agentSessionBaselineScenarios.hello.events;
    const reasoningIndexes = events.flatMap((event, index) => (
      event.type === 'assistant/chunk' && event.data.reasoningDelta !== undefined ? [index] : []
    ));
    const reasoningIndex = reasoningIndexes[reasoningIndexes.length - 1]!;
    const reasoningEvent = events[reasoningIndex]!;
    const whitespaceEvent: AgentSessionEvent = {
      version: reasoningEvent.version,
      sessionId: reasoningEvent.sessionId,
      seq: reasoningEvent.seq + 1,
      timeUnixMs: reasoningEvent.timeUnixMs + 100,
      turnId: reasoningEvent.turnId,
      stepId: reasoningEvent.stepId,
      type: 'assistant/chunk',
      data: { requestId: 'request-01', textDelta: '\n\n\n' },
    };
    const nodes = projectAgentChatNodes([
      ...events.slice(0, reasoningIndex + 1),
      whitespaceEvent,
    ]);

    expect(processChild(nodes, 'reasoning')).toMatchObject({
      state: 'streaming',
      lastSeq: reasoningEvent.seq,
    });
  });

  it('settles reasoning on toolCallDelta and excludes tool argument streaming from reasoning duration', () => {
    const events = agentSessionBaselineScenarios.hello.events;
    const reasoningIndexes = events.flatMap((event, index) => (
      event.type === 'assistant/chunk' && event.data.reasoningDelta !== undefined ? [index] : []
    ));
    const firstReasoningEvent = events[reasoningIndexes[0]!]!;
    const lastReasoningIndex = reasoningIndexes[reasoningIndexes.length - 1]!;
    const lastReasoningEvent = events[lastReasoningIndex]!;
    const prefix = events.slice(0, lastReasoningIndex + 1);
    const whitespaceChunk: AgentSessionEvent = {
      version: lastReasoningEvent.version,
      sessionId: lastReasoningEvent.sessionId,
      seq: lastReasoningEvent.seq + 1,
      timeUnixMs: firstReasoningEvent.timeUnixMs + 300,
      turnId: lastReasoningEvent.turnId,
      stepId: lastReasoningEvent.stepId,
      type: 'assistant/chunk',
      data: { requestId: 'request-01', textDelta: '\n\n' },
    };
    const firstToolChunk: AgentSessionEvent = {
      ...whitespaceChunk,
      seq: whitespaceChunk.seq + 1,
      timeUnixMs: firstReasoningEvent.timeUnixMs + 450,
      data: { requestId: 'request-01', toolCallDelta: { index: 0 } },
    };
    const secondToolChunk: AgentSessionEvent = {
      ...whitespaceChunk,
      seq: firstToolChunk.seq + 1,
      timeUnixMs: firstReasoningEvent.timeUnixMs + 1_200,
      data: { requestId: 'request-01', toolCallDelta: { index: 1 } },
    };
    const committedMessage: AgentSessionEvent = {
      ...whitespaceChunk,
      seq: secondToolChunk.seq + 1,
      timeUnixMs: firstReasoningEvent.timeUnixMs + 3_500,
      type: 'assistant/message',
      data: {
        messageId: 'message-tool-1',
        content: [
          { type: 'reasoning', text: 'Read the frozen context. Answer directly.' },
          {
            type: 'toolCall',
            call: { callId: 'call-1', name: 'write_file', arguments: { path: 'lyrics.txt' }, effect: 'stateChange' },
          },
        ],
        usage: {},
        stopReason: 'toolCalls',
        interrupted: false,
      },
    };

    const afterWhitespace = projectAgentChatNodes([...prefix, whitespaceChunk]);
    expect(processChild(afterWhitespace, 'reasoning')).toMatchObject({
      state: 'streaming',
      durationMs: null,
    });

    const afterFirstTool = projectAgentChatNodes([...prefix, whitespaceChunk, firstToolChunk]);
    expect(processChild(afterFirstTool, 'reasoning')).toMatchObject({
      state: 'settled',
      lastSeq: firstToolChunk.seq,
      durationMs: 450,
    });

    const afterSecondTool = projectAgentChatNodes([
      ...prefix,
      whitespaceChunk,
      firstToolChunk,
      secondToolChunk,
    ]);
    expect(processChild(afterSecondTool, 'reasoning')).toMatchObject({
      state: 'settled',
      lastSeq: firstToolChunk.seq,
      durationMs: 450,
    });

    const afterCommit = projectAgentChatNodes([
      ...prefix,
      whitespaceChunk,
      firstToolChunk,
      secondToolChunk,
      committedMessage,
    ]);
    expect(processChild(afterCommit, 'reasoning')).toMatchObject({
      state: 'completed',
      lastSeq: committedMessage.seq,
      durationMs: 450,
    });
  });

  it('accumulates only active reasoning segments when reasoning reopens after text', () => {
    const events = agentSessionBaselineScenarios.hello.events;
    const firstReasoningIndex = events.findIndex(
      (event) => event.type === 'assistant/chunk' && event.data.reasoningDelta !== undefined,
    );
    const firstReasoning = events[firstReasoningIndex]!;
    const prefix = events.slice(0, firstReasoningIndex + 1);
    const textChunk: AgentSessionEvent = {
      version: firstReasoning.version,
      sessionId: firstReasoning.sessionId,
      seq: firstReasoning.seq + 1,
      timeUnixMs: firstReasoning.timeUnixMs + 400,
      turnId: firstReasoning.turnId,
      stepId: firstReasoning.stepId,
      type: 'assistant/chunk',
      data: { requestId: 'request-01', textDelta: 'Working on it.' },
    };
    const reopenedReasoning: AgentSessionEvent = {
      ...textChunk,
      seq: textChunk.seq + 1,
      timeUnixMs: firstReasoning.timeUnixMs + 2_400,
      data: { requestId: 'request-01', reasoningDelta: ' Double check path.' },
    };
    const committed: AgentSessionEvent = {
      ...textChunk,
      seq: reopenedReasoning.seq + 1,
      timeUnixMs: firstReasoning.timeUnixMs + 2_750,
      type: 'assistant/message',
      data: {
        messageId: 'message-interleaved-1',
        content: [
          { type: 'reasoning', text: 'Read the frozen context. Double check path.' },
          { type: 'text', text: 'Working on it.' },
        ],
        usage: {},
        stopReason: 'stop',
        interrupted: false,
      },
    };

    const streamingAgain = projectAgentChatNodes([...prefix, textChunk, reopenedReasoning]);
    expect(processChild(streamingAgain, 'reasoning')).toMatchObject({
      state: 'streaming',
      startedAtUnixMs: reopenedReasoning.timeUnixMs - 400,
      durationMs: null,
    });

    const finished = projectAgentChatNodes([...prefix, textChunk, reopenedReasoning, committed]);
    expect(processChild(finished, 'reasoning')).toMatchObject({
      state: 'completed',
      durationMs: 750,
    });
  });

  it('resets reasoning tracking after request/failure before a retry in the same step', () => {
    const events = agentSessionBaselineScenarios.hello.events;
    const firstReasoningIndex = events.findIndex(
      (event) => event.type === 'assistant/chunk' && event.data.reasoningDelta !== undefined,
    );
    const firstReasoning = events[firstReasoningIndex]!;
    const prefix = events.slice(0, firstReasoningIndex + 1);
    const failure: AgentSessionEvent = {
      version: firstReasoning.version,
      sessionId: firstReasoning.sessionId,
      seq: firstReasoning.seq + 1,
      timeUnixMs: firstReasoning.timeUnixMs + 500,
      turnId: firstReasoning.turnId,
      stepId: firstReasoning.stepId,
      type: 'request/failure',
      data: {
        requestId: 'request-01',
        attempt: 1,
        maxAttempts: 2,
        cumulativeDelayMs: 0,
        interrupted: false,
        failure: { kind: 'transport', message: 'connection reset' },
      },
    };
    const retryStart: AgentSessionEvent = {
      ...failure,
      seq: failure.seq + 1,
      timeUnixMs: firstReasoning.timeUnixMs + 2_000,
      type: 'request/start',
      data: {
        requestId: 'request-02',
        headerRequestId: 'request-01',
        providerId: 'openai',
        model: 'gpt-5',
        reason: 'retry',
        series: { seriesId: 'series-1', requestIndex: 2, startsSeries: false },
        attempt: 2,
      },
    };
    const retryReasoning: AgentSessionEvent = {
      ...failure,
      seq: retryStart.seq + 1,
      timeUnixMs: firstReasoning.timeUnixMs + 2_200,
      type: 'assistant/chunk',
      data: { requestId: 'request-02', reasoningDelta: 'Retry reasoning.' },
    };
    const retryTool: AgentSessionEvent = {
      ...failure,
      seq: retryReasoning.seq + 1,
      timeUnixMs: firstReasoning.timeUnixMs + 2_550,
      type: 'assistant/chunk',
      data: { requestId: 'request-02', toolCallDelta: { index: 0 } },
    };

    const afterFailure = projectAgentChatNodes([...prefix, failure]);
    expect(processChild(afterFailure, 'reasoning')).toBeUndefined();

    const afterRetry = projectAgentChatNodes([
      ...prefix,
      failure,
      retryStart,
      retryReasoning,
      retryTool,
    ]);
    expect(processChild(afterRetry, 'reasoning')).toMatchObject({
      state: 'settled',
      content: 'Retry reasoning.',
      startedAtUnixMs: retryReasoning.timeUnixMs,
      durationMs: 350,
    });
  });

  it('nests ordered tool, approval, retry, and failure diagnostics in Turn Process', () => {
    const toolNodes = projectAgentChatNodes(agentSessionEventFixture);
    const toolProcess = turnProcess(toolNodes, 'turn-1');
    expect(toolProcess.children.map((child) => child.kind)).toEqual([
      'retry',
      'assistantMessage',
      'tool',
      'approvalMarker',
    ]);
    expect(processChild(toolNodes, 'tool', 'turn-1')).toMatchObject({
      key: 'tool:turn-1:step-1:call-health',
      state: 'succeeded',
      durationMs: 220,
    });

    const pending = projectAgentChatNodes(agentSessionWaitingApprovalEventFixture);
    expect(processChild(pending, 'approvalMarker', 'turn-1')).toMatchObject({
      status: 'requested',
    });
    expect(processChild(pending, 'tool', 'turn-1')).toMatchObject({ state: 'approval' });

    const requestedEvent = agentSessionWaitingApprovalEventFixture.find(
      (event) => event.type === 'tool/approval',
    );
    expect(requestedEvent?.type).toBe('tool/approval');
    if (requestedEvent?.type === 'tool/approval') {
      const lastEvent = agentSessionWaitingApprovalEventFixture[agentSessionWaitingApprovalEventFixture.length - 1];
      const resolved = projectAgentChatNodes([
        ...agentSessionWaitingApprovalEventFixture,
        {
          ...requestedEvent,
          seq: lastEvent.seq + 1,
          timeUnixMs: lastEvent.timeUnixMs + 100,
          data: {
            requestId: requestedEvent.data.requestId,
            callId: requestedEvent.data.callId,
            approvalId: requestedEvent.data.approvalId,
            status: 'approved',
          },
        },
      ]);
      expect(processChild(resolved, 'approvalMarker', 'turn-1')).toMatchObject({
        status: 'approved',
        prompt: requestedEvent.data.prompt,
        risk: requestedEvent.data.risk,
        automatic: false,
      });
    }

    const autoApproved = projectAgentChatNodes(
      agentSessionWaitingApprovalEventFixture.map((event) => (
        event.type !== 'tool/approval'
          ? event
          : {
              ...event,
              data: {
                requestId: 'request-auto',
                callId: 'call-auto',
                status: 'approved' as const,
                risk: 'readOnly' as const,
                reason: 'nativePolicyAutoApproved',
              },
            }
      )),
    );
    expect(processChild(autoApproved, 'approvalMarker', 'turn-1')).toMatchObject({
      status: 'approved',
      reason: 'nativePolicyAutoApproved',
      automatic: true,
    });

    const retry = projectAgentChatNodes(agentSessionBaselineScenarios['retry-success'].events);
    expect(processChild(retry, 'retry')).toMatchObject({
      requestId: 'request-02',
      previousRequestId: 'request-01',
      attempt: 2,
    });

    const failed = projectAgentChatNodes(agentSessionBaselineScenarios['provider-error'].events);
    expect(turnProcess(failed)).toMatchObject({ status: 'failed' });
    expect(processChild(failed, 'error')).toMatchObject({
      state: 'failed',
      message: 'Fixture provider unavailable.',
    });

    const cancelled = projectAgentChatNodes(agentSessionBaselineScenarios.cancelled.events);
    expect(turnProcess(cancelled)).toMatchObject({ status: 'cancelled' });
    expect(cancelled.find((node) => node.kind === 'assistantMessage')).toMatchObject({
      state: 'interrupted',
    });
    expect(cancelled[cancelled.length - 1]).toMatchObject({
      kind: 'turnTail', status: 'cancelled',
    });
  });

  it('does not expose Agent, Turn, Step, or Request lifecycle as chat copy', () => {
    const nodes = projectAgentChatNodes(agentSessionAllEventFamiliesFixture);
    const topKinds = new Set<string>(nodes.map((node) => node.kind));
    expect(topKinds.has('lifecycleMarker')).toBe(false);
    expect(topKinds.has('turnStats')).toBe(false);
    expect(nodes.some((node) => node.key.startsWith('marker:'))).toBe(false);
    expect(turnProcess(nodes, 'turn-1').children.some((child) => child.key.startsWith('marker:')))
      .toBe(false);
  });

  it('keeps missing boundaries partial and never emits a misleading completed tail', () => {
    const completeSecondTurn = agentSessionBaselineScenarios['partial-history'].events;
    const missingStart = completeSecondTurn.slice(1);
    const nodes = projectAgentChatNodes(missingStart);
    expect(turnProcess(nodes, 'turn-02')).toMatchObject({
      status: 'partial',
      hasStartBoundary: false,
      hasEndBoundary: true,
    });
    expect(nodes.some((node) => node.kind === 'turnTail')).toBe(false);
  });

  it('keeps per-Turn stats stable across pagination and marks incomplete session totals', () => {
    const scenario = agentSessionBaselineScenarios.pagination;
    const pages = scenario.pages;
    expect(pages).toBeDefined();
    if (!pages) return;
    const current = projectAgentChatNodes(pages.current);
    const full = projectAgentChatNodes(scenario.events);
    const currentTail = current.find((node) => node.kind === 'turnTail');
    const fullTail = full.find((node) => node.kind === 'turnTail' && node.turnId === 'turn-02');

    expect(currentTail).toMatchObject({
      kind: 'turnTail',
      stats: fullTail?.kind === 'turnTail' ? fullTail.stats : undefined,
      sessionStats: { historyComplete: false, turnCount: 1 },
    });
    expect(fullTail).toMatchObject({
      kind: 'turnTail',
      sessionStats: { historyComplete: true, turnCount: 2 },
    });
  });

  it('uses the same raw timing and usage facts for Turn and session stats', () => {
    const nodes = projectAgentChatNodes(agentSessionBaselineScenarios.hello.events);
    const tail = nodes.find((node) => node.kind === 'turnTail');
    expect(tail?.kind).toBe('turnTail');
    if (tail?.kind !== 'turnTail') return;

    expect(tail.sessionStats).toEqual(aggregateDurableSessionStats([tail.stats]));
    expect(tail.sessionStats).toMatchObject({
      turnCount: 1,
      stepCount: tail.stats.stepCount,
      modelDurationMs: tail.stats.modelDurationMs,
      toolDurationMs: tail.stats.toolDurationMs,
      averageTimeToFirstTokenMs: tail.stats.averageTimeToFirstTokenMs,
      tokensPerSecond: tail.stats.tokensPerSecond,
      uncachedInputTokens: tail.stats.uncachedInputTokens,
      cacheReadTokens: tail.stats.cacheReadTokens,
      cacheWriteTokens: tail.stats.cacheWriteTokens,
      outputTokens: tail.stats.outputTokens,
      reasoningTokens: tail.stats.reasoningTokens,
    });
  });

  it('does not change projected stats when compaction diagnostics append', () => {
    const events = agentSessionBaselineScenarios.hello.events;
    const last = events[events.length - 1];
    const compacted = [
      ...events,
      {
        version: 5, sessionId: last.sessionId, seq: last.seq + 1,
        timeUnixMs: last.timeUnixMs + 100, type: 'compaction/start',
        data: { reason: 'fixture pressure', compactionId: 'cmp-fixture-1' },
      },
      {
        version: 5, sessionId: last.sessionId, seq: last.seq + 2,
        timeUnixMs: last.timeUnixMs + 200, type: 'compaction/summary',
        data: { summary: 'fixture summary', replacedThroughSeq: 6, surfaceGeneration: 1 },
      },
      {
        version: 5, sessionId: last.sessionId, seq: last.seq + 3,
        timeUnixMs: last.timeUnixMs + 300, type: 'compaction/end',
        data: { surfaceGeneration: 1, replacedThroughSeq: 6, status: 'completed', compactionId: 'cmp-fixture-1' },
      },
    ] as readonly AgentSessionEvent[];
    const before = projectAgentChatNodes(events).find((node) => node.kind === 'turnTail');
    const after = projectAgentChatNodes(compacted).find((node) => node.kind === 'turnTail');

    expect(after).toEqual(before);
  });

  it('orders multiple nodes derived from one event deterministically', () => {
    const hello = agentSessionBaselineScenarios.hello.events;
    const selected = [
      hello.find((event) => event.type === 'turn/start'),
      hello.find((event) => event.type === 'request/header'),
      hello.find((event) => event.type === 'assistant/message'),
    ].filter((event) => event !== undefined)
      .map((event, seq) => ({
        ...event,
        seq,
        timeUnixMs: 1_000 + seq * 100,
      })) as readonly AgentSessionEvent[];
    const nodes = projectAgentChatNodes(selected);
    const processIndex = nodes.findIndex((node) => node.kind === 'turnProcess');
    const answerIndex = nodes.findIndex((node) => node.kind === 'assistantMessage');
    const process = turnProcess(nodes);
    expect(process.children).toEqual([
      expect.objectContaining({ kind: 'reasoning', firstSeq: 2, lastSeq: 2 }),
    ]);
    expect(nodes[answerIndex]).toMatchObject({ firstSeq: 2, lastSeq: 2 });
    expect(processIndex).toBeLessThan(answerIndex);
  });

  it('is replay-idempotent and rejects invalid committed windows', () => {
    for (const scenario of Object.values(agentSessionBaselineScenarios)) {
      const first = projectAgentChatNodes(structuredClone(scenario.events));
      const second = projectAgentChatNodes(structuredClone(scenario.events));
      expect(projectionKeys(first)).toEqual(projectionKeys(second));
      expect(first).toEqual(second);
    }
    expect(projectAgentChatNodes(agentSessionEventFixture))
      .toEqual(projectAgentChatNodes(agentSessionEventFixture));
    expect(() => projectAgentChatNodes([
      agentSessionEventFixture[0],
      { ...agentSessionEventFixture[1], seq: 2 },
    ])).toThrow('ordered and contiguous');
    const old = agentSessionEventFixture.map((event) => ({
      ...event,
      version: 3,
    })) as unknown as readonly AgentSessionEvent[];
    expect(() => projectAgentChatNodes(old)).toThrow('Unsupported Agent Session event version');
  });

  it('keeps future audit-only events out of Conversation', () => {
    const unknownEvent = {
      ...agentSessionEventFixture[0],
      type: 'future/safe-extension',
      data: { status: 'completed' },
    } as unknown as AgentSessionEvent;
    expect(projectAgentChatNodes([unknownEvent])).toEqual([]);
  });

  it.each([
    'outputLimit',
    'outputLimit: AI provider repeatedly reached its output token limit',
    'noProgress: repeated tool calls',
    'modelStreamTotalTimeout: provider stalled',
    'networkRecoveryTimeout: provider stayed offline',
    'taskTokenBudgetExceeded: budget exhausted',
    'taskActiveTimeExceeded: budget exhausted',
    'preStepRejected: policy denied the step',
    'terminalTargetUnavailable: terminal changed',
    'runtimeRestarted: an in-flight Model Step was not replayed',
  ])('projects %s as a failed turn', (reason) => {
    const nodes = projectAgentChatNodes([
      sessionEvent(0, { type: 'turn/start', turnId: 'turn-failed' }),
      sessionEvent(1, { type: 'turn/end', turnId: 'turn-failed', data: { reason } }),
    ]);
    const process = turnProcess(nodes, 'turn-failed');
    expect(process.status).toBe('failed');
    expect(process.children).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'error', state: 'failed', message: reason }),
    ]));
  });

  it('keeps output-limit recovery out of errors and retains notices after completion', () => {
    const events = [
      sessionEvent(0, { type: 'turn/start', turnId: 'turn-recovery' }),
      sessionEvent(1, { type: 'step/start', turnId: 'turn-recovery', stepId: 'step-1' }),
      sessionEvent(2, { type: 'step/end', turnId: 'turn-recovery', stepId: 'step-1', data: { reason: 'outputLimitContinuation' } }),
      sessionEvent(3, { type: 'step/start', turnId: 'turn-recovery', stepId: 'step-2' }),
      sessionEvent(4, { type: 'step/end', turnId: 'turn-recovery', stepId: 'step-2', data: { reason: 'outputLimitContinuation' } }),
    ];
    const recovering = turnProcess(projectAgentChatNodes(events), 'turn-recovery');
    expect(recovering.status).toBe('running');
    expect(recovering.children.filter((node) => node.kind === 'error')).toHaveLength(0);
    expect(recovering.children.filter((node) => node.kind === 'retry')).toMatchObject([
      { reason: 'outputLimitContinuation', attempt: 1 },
      { reason: 'outputLimitContinuation', attempt: 2 },
    ]);
    const completed = turnProcess(projectAgentChatNodes([
      ...events,
      sessionEvent(5, { type: 'turn/end', turnId: 'turn-recovery', data: { reason: 'completed' } }),
    ]), 'turn-recovery');
    expect(completed.status).toBe('completed');
    expect(completed.children.filter((node) => node.kind === 'error')).toHaveLength(0);
    expect(completed.children.filter((node) => node.kind === 'retry')).toHaveLength(2);
  });

  it('projects activeTimeBudgetReached as an incomplete pause without an error node', () => {
    const nodes = projectAgentChatNodes([
      sessionEvent(0, { type: 'turn/start', turnId: 'turn-paused' }),
      sessionEvent(1, {
        type: 'turn/end',
        turnId: 'turn-paused',
        data: { reason: 'activeTimeBudgetReached: maximum 3600000 active ms' },
      }),
    ]);
    const process = turnProcess(nodes, 'turn-paused');
    const tail = nodes.find((node) => node.kind === 'turnTail');
    expect(process.status).toBe('incomplete');
    expect(process.children.filter((node) => node.kind === 'error')).toHaveLength(0);
    expect(tail).toMatchObject({
      kind: 'turnTail',
      status: 'incomplete',
      endReason: 'activeTimeBudgetReached: maximum 3600000 active ms',
    });
  });

  it('excludes waiting intervals from turnTail durationMs', () => {
    const base = 1_700_000_000_000;
    const nodes = projectAgentChatNodes([
      { ...sessionEvent(0, { type: 'turn/start', turnId: 'turn-wait' }), timeUnixMs: base },
      { ...sessionEvent(1, { type: 'agent/status', data: { status: 'waiting', reason: 'approval' } }), timeUnixMs: base + 500 },
      { ...sessionEvent(2, { type: 'agent/status', data: { status: 'running' } }), timeUnixMs: base + 1_800_500 },
      { ...sessionEvent(3, { type: 'turn/end', turnId: 'turn-wait', data: { reason: 'completed' } }), timeUnixMs: base + 1_801_200 },
    ]);
    const tail = nodes.find((node) => node.kind === 'turnTail');
    expect(tail?.kind).toBe('turnTail');
    if (tail?.kind !== 'turnTail') return;
    expect(tail.durationMs).toBe(1_200);
  });
});
