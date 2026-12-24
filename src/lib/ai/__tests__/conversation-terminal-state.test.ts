import { describe, expect, it } from 'vitest';
import { createAgentChatProjector, projectAgentChatNodes } from '../conversation-projection';
import type { AiConversationNode } from '../conversation-node';
import { sessionEvent } from '@/tests/fixtures/agent-session';
import { agentSessionBaselineScenarios } from '@/tests/fixtures/agent-session-baseline';
import type { AgentSessionEvent } from '@/types/agent-session';

const scope = { turnId: 'turn-01', stepId: 'step-01' };
const reasoningEvents = agentSessionBaselineScenarios['streaming-reasoning'].events
  .map((event) => ({ ...event, sessionId: 'session-fixture' }));
const streamingEvents = [
  ...reasoningEvents,
  sessionEvent(reasoningEvents.length, {
    ...scope,
    type: 'assistant/chunk',
    data: { requestId: 'request-01', textDelta: 'Partial response' },
  }),
];

function flatten(nodes: readonly AiConversationNode[]): readonly AiConversationNode[] {
  return nodes.flatMap<AiConversationNode>((node) => (
    node.kind === 'turnProcess' ? [node, ...node.children] : [node]
  ));
}

describe('conversation terminal output state', () => {
  it.each(['step/end', 'turn/end', 'agent/status', 'session/ended'] as const)(
    'settles unfinished output at %s without an assistant message or request failure',
    (type) => {
      for (const status of ['failed', 'cancelled'] as const) {
        const reason = status === 'failed'
          ? 'runtimeFailure: assistant text block is invalid or exceeds 131072 bytes'
          : 'cancelled';
        const terminal: AgentSessionEvent = type === 'step/end' || type === 'turn/end'
          ? sessionEvent(streamingEvents.length, { ...scope, type, data: { reason } })
          : sessionEvent(streamingEvents.length, { type, data: { status, reason } });
        const before = flatten(projectAgentChatNodes(streamingEvents));
        const after = flatten(projectAgentChatNodes([...streamingEvents, terminal]));

        for (const kind of ['reasoning', 'assistantMessage'] as const) {
          const draft = before.find((node) => node.kind === kind)!;
          expect(draft).toMatchObject({
            state: kind === 'reasoning' ? 'settled' : 'streaming',
          });
          expect(after.find((node) => node.kind === kind)).toMatchObject({
            ...draft,
            state: kind === 'reasoning' ? 'interrupted' : status,
            lastSeq: terminal.seq,
          });
        }
        expect(after.some((node) => 'state' in node && node.state === 'streaming')).toBe(false);
        if (type !== 'step/end') {
          expect(after.find((node) => node.kind === 'turnProcess')).toMatchObject({ status });
        }
        if (type === 'agent/status' || type === 'session/ended') {
          expect(after.find((node) => node.kind === 'turnProcess')).toMatchObject({ hasEndBoundary: false });
          expect(after.some((node) => node.kind === 'turnTail')).toBe(false);
        }
      }
    },
  );

  it.each(['completed', 'waitingForApproval'])(
    'does not imply uncommitted output completed at a %s boundary',
    (reason) => {
      const nodes = flatten(projectAgentChatNodes([
        ...streamingEvents,
        sessionEvent(streamingEvents.length, { ...scope, type: 'turn/end', data: { reason } }),
      ]));
      expect(nodes.filter((node) => node.kind === 'reasoning' || node.kind === 'assistantMessage'))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'reasoning', state: 'interrupted' }),
          expect.objectContaining({ kind: 'assistantMessage', state: 'interrupted' }),
        ]));
    },
  );

  it('keeps unrecovered failed text at top level and moves superseded attempts into process on retry', () => {
    const failed = [
      ...streamingEvents,
      sessionEvent(streamingEvents.length, {
        ...scope,
        type: 'request/failure',
        data: {
          requestId: 'request-01',
          attempt: 1,
          maxAttempts: 1,
          cumulativeDelayMs: 0,
          interrupted: false,
          failure: { kind: 'transport', message: 'connection lost' },
        },
      }),
    ];
    const failedTopLevel = projectAgentChatNodes(failed);
    const nodes = flatten(failedTopLevel);

    expect(nodes.some((node) => node.kind === 'reasoning')).toBe(false);
    const partial = failedTopLevel.find(node => node.kind === 'assistantMessage');
    expect(partial).toMatchObject({ state: 'failed', partialReason: 'requestFailed',
      blocks: [{ type: 'text', text: 'Partial response' }] });
    const retrying = projectAgentChatNodes([...failed,
      sessionEvent(failed.length, { ...scope, type: 'request/retry', data: {
        requestId: 'request-02', previousRequestId: 'request-01', attempt: 2, reason: 'transport',
      } }),
    ]);
    expect(retrying.filter(node => node.kind === 'assistantMessage')).toEqual([]);
    const retryingProcess = retrying.find(node => node.kind === 'turnProcess');
    expect(retryingProcess?.kind === 'turnProcess' ? retryingProcess.children.map(child => child.kind) : [])
      .toEqual(['assistantMessage', 'retry']);
    const retried = projectAgentChatNodes([...failed,
      sessionEvent(failed.length, { ...scope, type: 'assistant/chunk',
        data: { requestId: 'request-02', textDelta: 'Retry response' } }),
      sessionEvent(failed.length + 1, { ...scope, type: 'assistant/message',
        data: { messageId: 'retry-message', content: [{ type: 'text', text: 'Retry response' }],
          usage: {}, stopReason: 'stop', interrupted: false } }),
      sessionEvent(failed.length + 2, { ...scope, type: 'turn/end', data: { reason: 'completed' } }),
    ]);
    expect(retried.filter(node => node.kind === 'assistantMessage')).toEqual([
      expect.objectContaining({ requestId: 'request-02', state: 'completed', hasTurnTail: true,
        blocks: [{ type: 'text', text: 'Retry response' }] }),
    ]);
    expect(retried.find(node => node.kind === 'turnProcess')).toMatchObject({
      hasFinalAnswer: true,
      children: expect.arrayContaining([partial]),
    });
    expect(retried.find(node => node.kind === 'turnTail')).toMatchObject({ summaryText: 'Retry response' });
  });

  it('moves output-limit prefix into process once continuation begins without copying it as final', () => {
    const next = { ...scope, stepId: 'step-02' };
    const seq = streamingEvents.length;
    const beforeContinuation = [...streamingEvents,
      sessionEvent(seq, { ...scope, type: 'request/failure', data: {
        requestId: 'request-01', attempt: 1, maxAttempts: 1, cumulativeDelayMs: 0,
        interrupted: true, failure: { kind: 'terminal', code: 'OUTPUT_LIMIT', message: 'Length limit' },
      } }),
      sessionEvent(seq + 1, { ...scope, type: 'assistant/message', data: {
        messageId: 'limited-message', content: [{ type: 'text', text: 'Partial response' }],
        usage: {}, stopReason: 'length', interrupted: true,
      } }),
    ];
    const before = projectAgentChatNodes(streamingEvents).find(node => node.kind === 'assistantMessage');
    expect(projectAgentChatNodes(beforeContinuation).filter(node => node.kind === 'assistantMessage')).toEqual([
      expect.objectContaining({ key: before?.key, state: 'interrupted', partialReason: 'outputLimit' }),
    ]);

    const afterContinuation = [
      ...beforeContinuation,
      sessionEvent(seq + 2, { ...scope, type: 'step/end', data: { reason: 'outputLimitContinuation' } }),
    ];
    const continuationNodes = projectAgentChatNodes(afterContinuation);
    expect(continuationNodes.filter(node => node.kind === 'assistantMessage')).toEqual([]);
    const continuationProcess = continuationNodes.find(node => node.kind === 'turnProcess');
    expect(continuationProcess?.kind === 'turnProcess' ? continuationProcess.children.map(child => child.kind) : [])
      .toEqual(['assistantMessage', 'retry']);

    const events = [
      ...afterContinuation,
      sessionEvent(seq + 3, { ...next, type: 'step/start' }),
      sessionEvent(seq + 4, { ...next, type: 'assistant/chunk',
        data: { requestId: 'request-02', textDelta: 'Continued response' } }),
    ];
    const projected = projectAgentChatNodes(events);
    expect(projected.filter(node => node.kind === 'assistantMessage')).toEqual([
      expect.objectContaining({ state: 'streaming', requestId: 'request-02' }),
    ]);
    expect(projected.find(node => node.kind === 'turnProcess')).toMatchObject({
      children: expect.arrayContaining([
        expect.objectContaining({ key: before?.key, state: 'interrupted', partialReason: 'outputLimit' }),
        expect.objectContaining({ kind: 'retry', reason: 'outputLimitContinuation', attempt: 1 }),
      ]),
    });
    const stopped = projectAgentChatNodes([...events,
      sessionEvent(seq + 5, { ...next, type: 'turn/end', data: { reason: 'cancelled' } }),
    ]);
    expect(stopped.filter(node => node.kind === 'assistantMessage')).toEqual([
      expect.objectContaining({ state: 'cancelled', requestId: 'request-02', partialReason: 'interrupted' }),
    ]);
    expect(stopped.find(node => node.kind === 'turnTail')).toMatchObject({ summaryText: undefined });
  });

  it('keeps recovered multi-step output-limit partials in chronological process order when a final answer completes', () => {
    const events: AgentSessionEvent[] = [
      sessionEvent(0, { turnId: 'turn-recover', type: 'turn/start' }),
      sessionEvent(1, { turnId: 'turn-recover', stepId: 'step-1', type: 'step/start' }),
      sessionEvent(2, { turnId: 'turn-recover', stepId: 'step-1', type: 'assistant/chunk',
        data: { requestId: 'req-1', textDelta: 'First draft before limit' } }),
      sessionEvent(3, { turnId: 'turn-recover', stepId: 'step-1', type: 'assistant/message',
        data: { messageId: 'msg-1', content: [{ type: 'text', text: 'First draft before limit' }],
          usage: {}, stopReason: 'length', interrupted: true } }),
      sessionEvent(4, { turnId: 'turn-recover', stepId: 'step-1', type: 'step/end',
        data: { reason: 'outputLimitContinuation' } }),
      sessionEvent(5, { turnId: 'turn-recover', stepId: 'step-2', type: 'step/start' }),
      sessionEvent(6, { turnId: 'turn-recover', stepId: 'step-2', type: 'assistant/chunk',
        data: { requestId: 'req-2', textDelta: 'Second draft before limit' } }),
      sessionEvent(7, { turnId: 'turn-recover', stepId: 'step-2', type: 'assistant/message',
        data: { messageId: 'msg-2', content: [{ type: 'text', text: 'Second draft before limit' }],
          usage: {}, stopReason: 'length', interrupted: true } }),
      sessionEvent(8, { turnId: 'turn-recover', stepId: 'step-2', type: 'step/end',
        data: { reason: 'outputLimitContinuation' } }),
      sessionEvent(9, { turnId: 'turn-recover', stepId: 'step-3', type: 'step/start' }),
      sessionEvent(10, { turnId: 'turn-recover', stepId: 'step-3', type: 'assistant/chunk',
        data: { requestId: 'req-3', textDelta: 'Final verified answer' } }),
      sessionEvent(11, { turnId: 'turn-recover', stepId: 'step-3', type: 'assistant/message',
        data: { messageId: 'msg-3', content: [{ type: 'text', text: 'Final verified answer' }],
          usage: {}, stopReason: 'stop', interrupted: false } }),
      sessionEvent(12, { turnId: 'turn-recover', type: 'turn/end', data: { reason: 'completed' } }),
    ];

    const project = createAgentChatProjector();
    for (let length = 1; length <= events.length; length += 1) {
      const prefix = events.slice(0, length);
      expect(project(prefix)).toEqual(projectAgentChatNodes(prefix));
    }

    const nodes = projectAgentChatNodes(events);
    expect(nodes.filter(node => node.kind === 'assistantMessage')).toEqual([
      expect.objectContaining({
        stepId: 'step-3',
        state: 'completed',
        hasTurnTail: true,
        blocks: [{ type: 'text', text: 'Final verified answer' }],
      }),
    ]);
    const process = nodes.find(node => node.kind === 'turnProcess');
    expect(process).toMatchObject({ status: 'completed', hasFinalAnswer: true });
    expect(process?.kind === 'turnProcess' ? process.children.map(child => (
      child.kind === 'assistantMessage' ? `${child.kind}:${child.stepId}:${child.partialReason}`
        : child.kind === 'retry' ? `${child.kind}:${child.attempt}` : child.kind
    )) : []).toEqual([
      'assistantMessage:step-1:outputLimit',
      'retry:1',
      'assistantMessage:step-2:outputLimit',
      'retry:2',
    ]);
    expect(nodes.find(node => node.kind === 'turnTail')).toMatchObject({ summaryText: 'Final verified answer' });
  });

  it('keeps the final unrecovered output-limit partial at top level after continuations are exhausted', () => {
    const events: AgentSessionEvent[] = [
      sessionEvent(0, { turnId: 'turn-exhausted', type: 'turn/start' }),
      sessionEvent(1, { turnId: 'turn-exhausted', stepId: 'step-1', type: 'step/start' }),
      sessionEvent(2, { turnId: 'turn-exhausted', stepId: 'step-1', type: 'assistant/message',
        data: { messageId: 'msg-1', content: [{ type: 'text', text: 'Attempt 1 partial' }],
          usage: {}, stopReason: 'length', interrupted: true } }),
      sessionEvent(3, { turnId: 'turn-exhausted', stepId: 'step-1', type: 'step/end',
        data: { reason: 'outputLimitContinuation' } }),
      sessionEvent(4, { turnId: 'turn-exhausted', stepId: 'step-2', type: 'step/start' }),
      sessionEvent(5, { turnId: 'turn-exhausted', stepId: 'step-2', type: 'assistant/message',
        data: { messageId: 'msg-2', content: [{ type: 'text', text: 'Attempt 2 partial' }],
          usage: {}, stopReason: 'length', interrupted: true } }),
      sessionEvent(6, { turnId: 'turn-exhausted', stepId: 'step-2', type: 'step/end',
        data: { reason: 'outputLimitContinuation' } }),
      sessionEvent(7, { turnId: 'turn-exhausted', stepId: 'step-3', type: 'step/start' }),
      sessionEvent(8, { turnId: 'turn-exhausted', stepId: 'step-3', type: 'assistant/message',
        data: { messageId: 'msg-3', content: [{ type: 'text', text: 'Attempt 3 partial' }],
          usage: {}, stopReason: 'length', interrupted: true } }),
      sessionEvent(9, { turnId: 'turn-exhausted', stepId: 'step-3', type: 'step/end',
        data: { reason: 'outputLimit' } }),
      sessionEvent(10, { turnId: 'turn-exhausted', type: 'turn/end',
        data: { reason: 'outputLimit: AI provider repeatedly reached its output token limit' } }),
    ];

    const nodes = projectAgentChatNodes(events);
    expect(nodes.filter(node => node.kind === 'assistantMessage')).toEqual([
      expect.objectContaining({
        stepId: 'step-3',
        state: 'interrupted',
        partialReason: 'outputLimit',
        blocks: [{ type: 'text', text: 'Attempt 3 partial' }],
      }),
    ]);
    const process = nodes.find(node => node.kind === 'turnProcess');
    expect(process).toMatchObject({ status: 'failed', hasFinalAnswer: false });
    expect(process?.kind === 'turnProcess'
      ? process.children.filter(child => child.kind === 'assistantMessage').map(child => child.stepId)
      : []).toEqual(['step-1', 'step-2']);
    expect(nodes.find(node => node.kind === 'turnTail')).toMatchObject({ summaryText: undefined });
  });

  it('settles only the ending step and preserves the next step as streaming', () => {
    const events = [
      ...streamingEvents,
      sessionEvent(streamingEvents.length, {
        turnId: scope.turnId, stepId: 'step-02', type: 'assistant/chunk',
        data: { requestId: 'request-02', reasoningDelta: 'Next step reasoning' },
      }),
      sessionEvent(streamingEvents.length + 1, {
        ...scope, type: 'step/end', data: { reason: 'runtimeFailure' },
      }),
    ];
    const nodes = flatten(projectAgentChatNodes(events));
    expect(nodes.find((node) => node.kind === 'reasoning' && node.stepId === 'step-01'))
      .toMatchObject({ state: 'interrupted' });
    expect(nodes.find((node) => node.kind === 'reasoning' && node.stepId === 'step-02'))
      .toMatchObject({ state: 'streaming' });
  });

  it('preserves committed content when a later runtime failure ends the session', () => {
    const events = agentSessionBaselineScenarios.hello.events
      .map((event) => ({ ...event, sessionId: 'session-fixture' }));
    const before = flatten(projectAgentChatNodes(events))
      .filter((node) => node.kind === 'reasoning' || node.kind === 'assistantMessage');
    const after = flatten(projectAgentChatNodes([
      ...events,
      sessionEvent(events.length, {
        type: 'session/ended', data: { status: 'failed', reason: 'runtimeFailure' },
      }),
    ]));
    expect(after.filter((node) => node.kind === 'reasoning' || node.kind === 'assistantMessage'))
      .toEqual(before);
  });

  it('settles unscoped drafts when the session ends', () => {
    const nodes = projectAgentChatNodes([
      sessionEvent(0, {
        type: 'assistant/chunk',
        data: { requestId: 'unscoped', reasoningDelta: 'Thinking', textDelta: 'Partial' },
      }),
      sessionEvent(1, { type: 'session/ended', data: { status: 'cancelled' } }),
    ]);
    expect(nodes).toEqual([
      expect.objectContaining({ kind: 'assistantMessage', state: 'cancelled' }),
      expect.objectContaining({ kind: 'reasoning', state: 'interrupted' }),
    ]);
  });

  it.each([
    ['step/end', sessionEvent(4, { ...scope, type: 'step/end', data: { reason: 'cancelled' } })],
    ['turn/end', sessionEvent(4, { ...scope, type: 'turn/end', data: { reason: 'cancelled' } })],
    ['agent/status(stoppedByUser)', sessionEvent(4, { type: 'agent/status', data: { status: 'idle', reason: 'stoppedByUser' } })],
    ['session/ended', sessionEvent(4, { type: 'session/ended', data: { status: 'cancelled', reason: 'stoppedByUser' } })],
    ['session/resumed', sessionEvent(4, { type: 'session/resumed' })],
    ['task/state(reconciliation)', sessionEvent(4, {
      type: 'task/state',
      data: {
        status: 'waiting',
        phase: 'reconciliation',
        recovery: { status: 'required', summary: 'Dispatched without durable result' },
      },
    })],
  ] as const)(
    'settles a dispatched tool without tool/result as uncertain at %s',
    (_label, terminal) => {
      const base: AgentSessionEvent[] = [
        sessionEvent(0, { turnId: scope.turnId, type: 'turn/start' }),
        sessionEvent(1, { ...scope, type: 'step/start' }),
        sessionEvent(2, {
          ...scope,
          type: 'tool/call',
          data: {
            call: {
              callId: 'call-eval',
              name: 'run_command',
              nativeName: 'exec_command',
              arguments: {
                command: 'npm run eval',
                explanation: 'Run eval suite after diagnosing format:check failure.',
              },
              effect: 'externalSideEffect',
            },
          },
        }),
        sessionEvent(3, {
          ...scope,
          type: 'tool/execution',
          data: { callId: 'call-eval', status: 'dispatched', idempotency: 'conditional' },
        }),
      ];
      const beforeTool = flatten(projectAgentChatNodes(base)).find((node) => node.kind === 'tool');
      expect(beforeTool).toMatchObject({ state: 'running', idempotency: 'conditional' });

      const events = [...base, terminal];
      const project = createAgentChatProjector();
      for (let length = 1; length <= events.length; length += 1) {
        const prefix = events.slice(0, length);
        expect(project(prefix)).toEqual(projectAgentChatNodes(prefix));
      }
      const afterTool = flatten(projectAgentChatNodes(events)).find((node) => node.kind === 'tool');
      expect(afterTool).toMatchObject({
        state: 'uncertain',
        output: null,
        error: null,
        lastSeq: terminal.seq,
      });
    },
  );

  it('preserves pending approval across step/end(waitingForTool) and settles undispatched tools on turn stop', () => {
    const base: AgentSessionEvent[] = [
      sessionEvent(0, { turnId: scope.turnId, type: 'turn/start' }),
      sessionEvent(1, { ...scope, type: 'step/start' }),
      sessionEvent(2, {
        ...scope,
        type: 'tool/call',
        data: {
          call: {
            callId: 'call-approval',
            name: 'run_command',
            arguments: { command: 'rm -rf dist' },
            effect: 'externalSideEffect',
          },
        },
      }),
      sessionEvent(3, {
        ...scope,
        type: 'tool/approval',
        data: {
          requestId: 'req-1',
          callId: 'call-approval',
          approvalId: 'apr-1',
          status: 'requested',
          risk: 'externalSideEffect',
        },
      }),
      sessionEvent(4, { ...scope, type: 'step/end', data: { reason: 'waitingForTool' } }),
    ];

    const waitingTool = flatten(projectAgentChatNodes(base)).find((node) => node.kind === 'tool');
    expect(waitingTool).toMatchObject({ state: 'approval', idempotency: null });

    const stoppedTool = flatten(projectAgentChatNodes([
      ...base,
      sessionEvent(5, { turnId: scope.turnId, type: 'turn/end', data: { reason: 'cancelled' } }),
    ])).find((node) => node.kind === 'tool');
    expect(stoppedTool).toMatchObject({ state: 'failed', idempotency: null, lastSeq: 5 });
  });
});
