import { describe, expect, it } from 'vitest';
import { createAgentChatProjector, projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import { markRecoveredToolReads } from '@/lib/ai/conversation-tool';
import type { AiConversationNode, AiToolNode } from '@/lib/ai/conversation-node';
import type { AgentSessionEvent } from '@/types/agent-session';
import capture from '@/tests/fixtures/tool-result-read-recovery.json';

// Captured read failure and retry from the reported session. Host metadata,
// provider IDs and the private result excerpt are omitted; range evidence is intact.
// Selected events are reindexed contiguously; sourceSeq retains their original sequence.
const events = capture as readonly AgentSessionEvent[];
function tools(nodes: readonly AiConversationNode[]): AiToolNode[] {
  return nodes.flatMap<AiConversationNode>(node => node.kind === 'turnProcess' ? node.children : [node])
    .filter((node): node is AiToolNode => node.kind === 'tool');
}

describe('stored-result read recovery', () => {
  it('marks recovery only after the successful result is committed, retaining failure evidence', () => {
    const projector = createAgentChatProjector();
    const before = tools(projector(events.slice(0, 3)))[0];
    expect(before.recoveredByToolKey).toBeUndefined();
    const [failure, success] = tools(projector(events));
    expect(failure.recoveredByToolKey).toBe(success.key);
    expect(failure.state).toBe('failed');
    expect(failure.error).toBe('maxBytes must be between 1 and 2048');
    expect(failure.output).toBe(failure.error);
    expect(before.recoveredByToolKey).toBeUndefined();
    expect(tools(projectAgentChatNodes(events))).toEqual([failure, success]);
  });

  it('does not treat unrelated, concurrent, rejected or unverified reads as recovery', () => {
    const [failure, success] = tools(projectAgentChatNodes(events.slice(0, 2)))
      .concat(tools(projectAgentChatNodes(events.slice(2))));
    const variants: AiToolNode[] = [
      { ...success, sessionId: `${success.sessionId}-other` },
      { ...success, turnId: `${success.turnId}-other` },
      { ...success, name: 'read_file' },
      { ...success, state: 'running' },
      { ...success, state: 'failed' },
      { ...success, state: 'rejected' },
      { ...success, output: null },
      { ...success, input: { ...success.input as object, artifactId: 'other-result' } },
      { ...success, input: { ...success.input as object, offset: 2048 } },
      { ...success, firstSeq: failure.firstSeq - 1 },
      { ...success, firstSeq: failure.firstSeq - 2, lastSeq: failure.firstSeq - 1 },
    ];
    for (const candidate of variants) {
      const result = markRecoveredToolReads([failure, candidate])[0] as AiToolNode;
      expect(result.recoveredByToolKey, JSON.stringify(candidate)).toBeUndefined();
    }
    const rejected = { ...failure, state: 'rejected' as const };
    expect((markRecoveredToolReads([rejected, success])[0] as AiToolNode).recoveredByToolKey).toBeUndefined();
  });

  it('marks unexecuted preparation-validation file write rejections as recovered after a same-path retry succeeds', () => {
    const template = tools(projectAgentChatNodes(events.slice(0, 2)))[0];
    const baseWrite: AiToolNode = {
      ...template,
      key: 'tool:write-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      stepId: 'step-1',
      callId: 'call-1',
      firstSeq: 10,
      lastSeq: 11,
      name: 'write_file',
      nativeName: 'write_file',
      title: 'write_file',
      effect: 'stateChange',
      state: 'rejected',
      input: { path: 'index.html', content: '<h1>hi</h1>\n' },
      summary: 'Missing required argument precondition.',
      error: null,
      output: {
        code: 'TOOL_PREPARATION_REJECTED',
        phase: 'preparation',
        execution: 'notStarted',
        executed: false,
      },
      durationMs: null,
      approval: null,
    };
    const retryWrite: AiToolNode = {
      ...baseWrite,
      key: 'tool:write-2',
      stepId: 'step-2',
      callId: 'call-2',
      firstSeq: 20,
      lastSeq: 22,
      state: 'succeeded',
      summary: 'Wrote, re-read, and verified the exact UTF-8 file.',
      output: { path: '/root/index.html', operation: 'create', written: true },
    };

    const [first, second] = markRecoveredToolReads([baseWrite, retryWrite]) as AiToolNode[];
    expect(first.recoveredByToolKey).toBe(second.key);
    expect(first.state).toBe('rejected');
    expect(first.summary).toBe('Missing required argument precondition.');

    const nonRecoverable: AiToolNode[] = [
      { ...baseWrite, output: { ...baseWrite.output as object, policyDenied: true } },
      { ...baseWrite, output: { ...baseWrite.output as object, executed: true } },
      { ...baseWrite, summary: 'Local symlink traversal is denied' },
      {
        ...baseWrite,
        approval: {
          approvalId: 'apr-1',
          requestId: 'req-1',
          status: 'rejected',
          risk: 'stateChange',
          prompt: 'Write file?',
          reason: null,
          expiresAtUnixMs: null,
        },
      },
    ];
    for (const candidate of nonRecoverable) {
      const [result] = markRecoveredToolReads([candidate, retryWrite]) as AiToolNode[];
      expect(result.recoveredByToolKey).toBeUndefined();
    }

    const differentPath: AiToolNode = { ...retryWrite, input: { path: 'other.html', content: 'x' } };
    expect((markRecoveredToolReads([baseWrite, differentPath])[0] as AiToolNode).recoveredByToolKey).toBeUndefined();

    const differentScope: AiToolNode = {
      ...retryWrite,
      input: { fileScope: 'scratch', path: 'index.html', content: '<h1>hi</h1>\n' },
    };
    expect((markRecoveredToolReads([baseWrite, differentScope])[0] as AiToolNode).recoveredByToolKey).toBeUndefined();
  });
});
