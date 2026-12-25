import { describe, expect, it } from 'vitest';
import {
  conversationItemId,
  extractConversationTurns,
  stripMarkdownForPreview,
} from '../conversation-turns';
import { encodeDocumentMessage } from '../document-message';
import type { AiConversationNode } from '../conversation-node';

function makeUserNode(
  index: number,
  content: string,
  overrides: Partial<Extract<AiConversationNode, { kind: 'userMessage' }>> = {},
): Extract<AiConversationNode, { kind: 'userMessage' }> {
  return {
    kind: 'userMessage',
    key: `user:turn-${index}`,
    sourceKind: 'agent',
    sessionId: 'sess-1',
    turnId: `turn-${index}`,
    stepId: null,
    firstSeq: index * 10,
    lastSeq: index * 10,
    timestamp: `2026-12-25T11:4${index}:00.000Z`,
    messageId: `u-${index}`,
    content,
    delivery: 'committed',
    ...overrides,
  };
}

function makeAssistantNode(
  index: number,
  text: string,
  overrides: Partial<Extract<AiConversationNode, { kind: 'assistantMessage' }>> = {},
): Extract<AiConversationNode, { kind: 'assistantMessage' }> {
  return {
    kind: 'assistantMessage',
    key: `assistant:turn-${index}`,
    sourceKind: 'agent',
    sessionId: 'sess-1',
    turnId: `turn-${index}`,
    stepId: `step-${index}`,
    firstSeq: index * 10 + 2,
    lastSeq: index * 10 + 2,
    timestamp: `2026-12-25T11:4${index}:30.000Z`,
    messageId: `a-${index}`,
    requestId: `req-${index}`,
    blocks: [{ type: 'text', text }],
    state: 'completed',
    ...overrides,
  };
}

describe('stripMarkdownForPreview', () => {
  it('strips markdown syntax while keeping readable text', () => {
    const raw = [
      '## Summary',
      '- Updated **10 files** and pushed to `origin/main`',
      '- See [release notes](https://example.com/notes)',
      '```ts',
      'const ok = true;',
      '```',
    ].join('\n');
    expect(stripMarkdownForPreview(raw)).toBe(
      'Summary Updated 10 files and pushed to origin/main See release notes const ok = true;',
    );
  });
});

describe('extractConversationTurns', () => {
  it('splits turns on non-steer user messages and maps nested process child keys to the enclosing turn', () => {
    const nodes: AiConversationNode[] = [
      makeUserNode(0, '提交代码', { clientSubmissionId: 'client-0' }),
      {
        kind: 'turnProcess',
        key: 'process:turn-0',
        sourceKind: 'agent',
        sessionId: 'sess-1',
        turnId: 'turn-0',
        stepId: null,
        firstSeq: 1,
        lastSeq: 4,
        timestamp: '2026-12-25T11:40:10.000Z',
        status: 'completed',
        answerGeneration: 'req-0',
        hasStartBoundary: true,
        hasEndBoundary: true,
        childKeys: ['process-msg:0'],
        children: [
          makeAssistantNode(0, '正在检查暂存区…', { key: 'process-msg:0' }),
        ],
      },
      makeUserNode(0, '顺便推送到远端', {
        key: 'user:steer-0',
        messageId: 'steer-0',
        inputKind: 'steer',
        firstSeq: 5,
        lastSeq: 5,
      }),
      makeAssistantNode(0, '本次改动的全部 **10 个文件**已经提交并推送到 `origin/main`。'),
      makeUserNode(1, '检查日志'),
      makeAssistantNode(1, '日志正常。', { state: 'streaming' }),
    ];

    const projection = extractConversationTurns(nodes);
    expect(projection.turns).toHaveLength(2);

    expect(projection.turns[0]).toMatchObject({
      index: 0,
      nodeKey: 'user:turn-0',
      itemId: 'user:client-0',
      nodeIndex: 0,
      promptText: '提交代码',
      replyPreview: '本次改动的全部 10 个文件已经提交并推送到 origin/main。',
      status: 'completed',
      timestamp: '2026-12-25T11:40:30.000Z',
    });
    expect(projection.turns[1]).toMatchObject({
      index: 1,
      nodeKey: 'user:turn-1',
      itemId: conversationItemId(nodes[4]),
      nodeIndex: 4,
      promptText: '检查日志',
      replyPreview: '日志正常。',
      status: 'streaming',
    });

    expect(projection.nodeKeyToTurnIndex.get('user:turn-0')).toBe(0);
    expect(projection.nodeKeyToTurnIndex.get('process:turn-0')).toBe(0);
    expect(projection.nodeKeyToTurnIndex.get('process-msg:0')).toBe(0);
    expect(projection.nodeKeyToTurnIndex.get('user:steer-0')).toBe(0);
    expect(projection.nodeKeyToTurnIndex.get('assistant:turn-0')).toBe(0);
    expect(projection.nodeKeyToTurnIndex.get('user:turn-1')).toBe(1);
    expect(projection.nodeKeyToTurnIndex.get('assistant:turn-1')).toBe(1);
  });

  it('extracts document summaries, image counts, and failure error snippets', () => {
    const encodedDoc = encodeDocumentMessage('', [
      { id: 'doc-1', name: 'architecture.md', size: 120, text: '# Architecture' },
    ]);
    const nodes: AiConversationNode[] = [
      makeUserNode(0, encodedDoc),
      {
        kind: 'error',
        key: 'error:turn-0',
        sourceKind: 'agent',
        sessionId: 'sess-1',
        turnId: 'turn-0',
        stepId: null,
        firstSeq: 2,
        lastSeq: 2,
        timestamp: '2026-12-25T11:40:15.000Z',
        scope: 'request',
        message: 'Upstream request timed out',
        code: 'timeout',
        state: 'failed',
      },
      makeUserNode(1, '', {
        images: [
          {
            version: 1,
            sha256: 'a'.repeat(64),
            mediaType: 'image/png',
            bytes: 1024,
            width: 800,
            height: 600,
            name: 'shot.png',
          },
        ],
      }),
    ];

    const projection = extractConversationTurns(nodes);
    expect(projection.turns[0]).toMatchObject({
      promptText: 'architecture.md',
      replyPreview: '',
      errorText: 'Upstream request timed out',
      status: 'failed',
    });
    expect(projection.turns[1]).toMatchObject({
      promptText: '',
      imageCount: 1,
      status: 'pending',
    });
  });
});
