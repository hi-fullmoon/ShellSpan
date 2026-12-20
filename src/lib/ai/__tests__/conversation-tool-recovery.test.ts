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

  it('recovers unexecuted preparation rejections across read, terminal, and http tools when the same target retries cleanly', () => {
    const template = tools(projectAgentChatNodes(events.slice(0, 2)))[0];
    const prepOutput = {
      code: 'TOOL_PREPARATION_REJECTED',
      phase: 'preparation',
      execution: 'notStarted',
      executed: false,
    };

    const rejectedCmd: AiToolNode = {
      ...template,
      key: 'tool:cmd-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      firstSeq: 1,
      lastSeq: 2,
      name: 'run_terminal_command',
      nativeName: null,
      state: 'rejected',
      input: { command: 'nginx -t', description: 'Check nginx config' },
      summary: 'run_terminal_command schema rejected arguments: unknown field `description`',
      error: null,
      output: prepOutput,
      approval: null,
    };
    const succeededCmd: AiToolNode = {
      ...rejectedCmd,
      key: 'tool:cmd-2',
      firstSeq: 5,
      lastSeq: 7,
      nativeName: 'terminal_execute',
      state: 'succeeded',
      input: { command: 'nginx -t', explanation: 'Check nginx config' },
      summary: 'Visible terminal command reached completed.',
      output: { exitCode: 0 },
    };
    const differentCmd: AiToolNode = {
      ...succeededCmd,
      input: { command: 'systemctl status nginx', explanation: 'Check nginx status' },
    };
    expect((markRecoveredToolReads([rejectedCmd, succeededCmd])[0] as AiToolNode).recoveredByToolKey).toBe(succeededCmd.key);
    expect((markRecoveredToolReads([rejectedCmd, differentCmd])[0] as AiToolNode).recoveredByToolKey).toBeUndefined();

    const rejectedRead: AiToolNode = {
      ...rejectedCmd,
      key: 'tool:read-1',
      name: 'read_file',
      input: { path: '/etc/nginx/nginx.conf' },
      summary: 'missing field `encoding`',
    };
    const succeededRead: AiToolNode = {
      ...rejectedRead,
      key: 'tool:read-2',
      firstSeq: 6,
      lastSeq: 8,
      nativeName: 'read_file',
      state: 'succeeded',
      input: { path: '/etc/nginx/nginx.conf', encoding: 'utf8' },
      output: { content: 'worker_processes auto;' },
    };
    expect((markRecoveredToolReads([rejectedRead, succeededRead])[0] as AiToolNode).recoveredByToolKey).toBe(succeededRead.key);

    const rejectedProbe: AiToolNode = {
      ...rejectedCmd,
      key: 'tool:probe-1',
      name: 'probe_http',
      input: { method: 'GET', port: 8080, path: '/health' },
      summary: 'unknown variant `GET`',
    };
    const succeededProbe: AiToolNode = {
      ...rejectedProbe,
      key: 'tool:probe-2',
      firstSeq: 9,
      lastSeq: 11,
      nativeName: 'probe_http',
      state: 'succeeded',
      input: { method: 'get', port: 8080, path: '/health' },
      output: { statusCode: 200 },
    };
    expect((markRecoveredToolReads([rejectedProbe, succeededProbe])[0] as AiToolNode).recoveredByToolKey).toBe(succeededProbe.key);

    const rejectedTransfer: AiToolNode = {
      ...rejectedCmd,
      key: 'tool:transfer-1',
      name: 'transfer_file',
      input: { direction: 'upload', sourcePath: 'dist/app.tgz', destinationPath: '/srv/app.tgz' },
      summary: 'transfer_file requires an expected source digest',
    };
    const succeededTransfer: AiToolNode = {
      ...rejectedTransfer,
      key: 'tool:transfer-2',
      firstSeq: 12,
      lastSeq: 14,
      nativeName: 'transfer_file',
      state: 'succeeded',
      input: {
        direction: 'upload',
        sourcePath: 'dist/app.tgz',
        destinationPath: '/srv/app.tgz',
        expectedSha256: 'a'.repeat(64),
      },
      output: { verified: true },
    };
    expect((markRecoveredToolReads([rejectedTransfer, succeededTransfer])[0] as AiToolNode).recoveredByToolKey).toBe(succeededTransfer.key);
  });

  it('marks virtual-root read-only probes (/ and /package.json) recovered when the relative retry succeeds', () => {
    const template = tools(projectAgentChatNodes(events.slice(0, 2)))[0];
    const failedList: AiToolNode = {
      ...template,
      key: 'tool:list-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      firstSeq: 1,
      lastSeq: 2,
      name: 'list_directory',
      nativeName: 'list_directory',
      state: 'failed',
      input: { path: '/' },
      summary: "Local path escapes the frozen root: '/' is the OS root, not the workspace root. Pass '.' to reference the workspace root.",
      error: "Local path escapes the frozen root: '/' is the OS root, not the workspace root.",
      output: null,
      approval: null,
    };
    const succeededList: AiToolNode = {
      ...failedList,
      key: 'tool:list-2',
      firstSeq: 5,
      lastSeq: 6,
      state: 'succeeded',
      input: { path: '.' },
      summary: 'Listed .',
      error: null,
      output: { entries: ['package.json'] },
    };

    const failedRead: AiToolNode = {
      ...failedList,
      key: 'tool:read-1',
      firstSeq: 2,
      lastSeq: 3,
      name: 'read_file',
      nativeName: 'read_file',
      state: 'failed',
      input: { path: '/package.json' },
      summary: "Local path escapes the frozen root: '/package.json' is an OS root path. Pass the relative workspace path 'package.json' instead.",
      error: "Local path escapes the frozen root: '/package.json' is an OS root path.",
    };
    const succeededRead: AiToolNode = {
      ...failedRead,
      key: 'tool:read-2',
      firstSeq: 6,
      lastSeq: 7,
      state: 'succeeded',
      input: { path: 'package.json' },
      summary: 'Read package.json',
      error: null,
      output: { content: '{}' },
    };

    const unrelatedEscape: AiToolNode = {
      ...failedRead,
      key: 'tool:read-etc',
      input: { path: '/etc/passwd' },
      summary: 'Local path escapes the frozen root',
      error: 'Local path escapes the frozen root',
    };
    const failedWrite: AiToolNode = {
      ...failedRead,
      key: 'tool:write-1',
      name: 'write_file',
      nativeName: 'write_file',
      input: { path: '/package.json', content: '{}' },
    };
    const succeededWrite: AiToolNode = {
      ...failedWrite,
      key: 'tool:write-2',
      firstSeq: 8,
      lastSeq: 9,
      state: 'succeeded',
      input: { path: 'package.json', content: '{}' },
      error: null,
    };

    const marked = markRecoveredToolReads([
      failedList,
      failedRead,
      unrelatedEscape,
      failedWrite,
      succeededList,
      succeededRead,
      succeededWrite,
    ]) as AiToolNode[];
    expect(marked.find((item) => item.key === 'tool:list-1')?.recoveredByToolKey).toBe('tool:list-2');
    expect(marked.find((item) => item.key === 'tool:read-1')?.recoveredByToolKey).toBe('tool:read-2');
    expect(marked.find((item) => item.key === 'tool:read-etc')?.recoveredByToolKey).toBeUndefined();
    expect(marked.find((item) => item.key === 'tool:write-1')?.recoveredByToolKey).toBeUndefined();
  });
});
