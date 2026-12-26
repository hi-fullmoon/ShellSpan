import { describe, expect, it } from 'vitest';
import {
  conversationItemId,
  createConversationTurnExtractor,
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

  it('extracts bounded previews from large single- and multi-block assistant messages', () => {
    const leading = '**Important** ' + 'word '.repeat(300);
    const hugeBody = `${leading}${'x'.repeat(100_000)}`;
    const nodes: AiConversationNode[] = [
      makeUserNode(0, 'Large single block'),
      makeAssistantNode(0, `   \n\n${hugeBody}`),
      makeUserNode(1, 'Large multi block'),
      makeAssistantNode(1, '', {
        blocks: [
          { type: 'text', text: '   ' },
          { type: 'text', text: 'First block summary.' },
          { type: 'text', text: 'Second block ' + 'y'.repeat(100_000) },
          { type: 'text', text: 'Third block should never be concatenated.' },
        ],
      }),
    ];

    const projection = extractConversationTurns(nodes);
    expect(projection.turns[0].replyPreview).toBe(stripMarkdownForPreview(hugeBody.slice(0, 1280)));
    expect(projection.turns[0].replyPreview.length).toBeLessThanOrEqual(321);
    expect(projection.turns[0].replyPreview.endsWith('…')).toBe(true);

    const expectedMulti = stripMarkdownForPreview(`First block summary.\n\nSecond block ${'y'.repeat(1280)}`);
    expect(projection.turns[1].replyPreview).toBe(expectedMulti);
    expect(projection.turns[1].replyPreview.length).toBeLessThanOrEqual(321);
  });
});

describe('createConversationTurnExtractor', () => {
  it('reuses completed turn summaries and key map when only the streaming turn updates', () => {
    const extractor = createConversationTurnExtractor();
    const u0 = makeUserNode(0, 'First prompt');
    const a0 = makeAssistantNode(0, 'First reply');
    const u1 = makeUserNode(1, 'Second prompt');
    const a1 = makeAssistantNode(1, 'Second reply');
    const u2 = makeUserNode(2, 'Third prompt');
    const a2Initial = makeAssistantNode(2, 'Partial', { state: 'streaming' });

    const nodes1: AiConversationNode[] = [u0, a0, u1, a1, u2, a2Initial];
    const p1 = extractor.extract(nodes1);
    expect(p1).toEqual(extractConversationTurns(nodes1));

    const a2Next = makeAssistantNode(2, 'Partial streaming answer', { state: 'streaming', lastSeq: 25 });
    const nodes2: AiConversationNode[] = [u0, a0, u1, a1, u2, a2Next];
    const p2 = extractor.extract(nodes2);

    expect(p2).toEqual(extractConversationTurns(nodes2));
    expect(p2.turns[0]).toBe(p1.turns[0]);
    expect(p2.turns[1]).toBe(p1.turns[1]);
    expect(p2.turns[2]).not.toBe(p1.turns[2]);
    expect(p2.turns[2].replyPreview).toBe('Partial streaming answer');
    expect(p2.nodeKeyToTurnIndex).toBe(p1.nodeKeyToTurnIndex);
  });

  it('reuses the turns array and projection when inputs are identical or streaming past preview window', () => {
    const extractor = createConversationTurnExtractor();
    const u0 = makeUserNode(0, 'First');
    const a0 = makeAssistantNode(0, 'Done');
    const u1 = makeUserNode(1, 'Second');
    const longPrefix = 'token '.repeat(260); // > 1280 chars
    const a1Chunk1 = makeAssistantNode(1, longPrefix, { state: 'streaming', lastSeq: 15 });

    const nodes1: AiConversationNode[] = [u0, a0, u1, a1Chunk1];
    const p1 = extractor.extract(nodes1);

    // Exact same array reference returns the same projection directly
    expect(extractor.extract(nodes1)).toBe(p1);

    // Appending beyond the 1280-char markdown scan window keeps summary and projection identical
    const a1Chunk2 = makeAssistantNode(1, `${longPrefix} extra trailing tokens`, { state: 'streaming', lastSeq: 16 });
    const nodes2: AiConversationNode[] = [u0, a0, u1, a1Chunk2];
    const p2 = extractor.extract(nodes2);

    expect(p2.turns).toBe(p1.turns);
    expect(p2.nodeKeyToTurnIndex).toBe(p1.nodeKeyToTurnIndex);
    expect(p2).toBe(p1);
    expect(p2).toEqual(extractConversationTurns(nodes2));
  });

  it('appends new turns cleanly and updates nodeKeyToTurnIndex for nested process children', () => {
    const extractor = createConversationTurnExtractor();
    const u0 = makeUserNode(0, 'First');
    const a0 = makeAssistantNode(0, 'Reply 0');
    const u1 = makeUserNode(1, 'Second');
    const a1 = makeAssistantNode(1, 'Reply 1');

    const p1 = extractor.extract([u0, a0, u1, a1]);

    const u2 = makeUserNode(2, 'Third');
    const process2: AiConversationNode = {
      kind: 'turnProcess',
      key: 'process:turn-2',
      sourceKind: 'agent',
      sessionId: 'sess-1',
      turnId: 'turn-2',
      stepId: null,
      firstSeq: 21,
      lastSeq: 22,
      timestamp: '2026-12-25T11:42:10.000Z',
      status: 'running',
      answerGeneration: 'req-2',
      hasStartBoundary: true,
      hasEndBoundary: false,
      childKeys: ['process-msg:2'],
      children: [makeAssistantNode(2, 'Inspecting files…', { key: 'process-msg:2', state: 'streaming' })],
    };

    const nodes2: AiConversationNode[] = [u0, a0, u1, a1, u2, process2];
    const p2 = extractor.extract(nodes2);

    expect(p2).toEqual(extractConversationTurns(nodes2));
    expect(p2.turns).toHaveLength(3);
    expect(p2.turns[0]).toBe(p1.turns[0]);
    expect(p2.turns[1]).toBe(p1.turns[1]);
    expect(p2.nodeKeyToTurnIndex.get('user:turn-2')).toBe(2);
    expect(p2.nodeKeyToTurnIndex.get('process:turn-2')).toBe(2);
    expect(p2.nodeKeyToTurnIndex.get('process-msg:2')).toBe(2);
  });

  it('matches extractConversationTurns across incremental multi-turn growth with errors and images', () => {
    const extractor = createConversationTurnExtractor();
    const encodedDoc = encodeDocumentMessage('', [
      { id: 'doc-1', name: 'spec.md', size: 120, text: '# Spec' },
    ]);
    const fullNodes: AiConversationNode[] = [
      makeUserNode(0, 'Step 0', { clientSubmissionId: 'client-0' }),
      makeUserNode(0, 'Steer 0', { key: 'user:steer-0', messageId: 'steer-0', inputKind: 'steer', firstSeq: 1, lastSeq: 1 }),
      makeAssistantNode(0, 'Completed step 0'),
      makeUserNode(1, encodedDoc),
      {
        kind: 'error',
        key: 'error:turn-1',
        sourceKind: 'agent',
        sessionId: 'sess-1',
        turnId: 'turn-1',
        stepId: null,
        firstSeq: 12,
        lastSeq: 12,
        timestamp: '2026-12-25T11:41:15.000Z',
        scope: 'request',
        message: 'Timeout',
        code: 'timeout',
        state: 'failed',
      },
      makeUserNode(2, '', {
        images: [
          {
            version: 1,
            sha256: 'a'.repeat(64),
            mediaType: 'image/png',
            bytes: 512,
            width: 640,
            height: 480,
            name: 'img.png',
          },
        ],
      }),
      makeAssistantNode(2, 'Done with image'),
    ];

    for (let length = 0; length <= fullNodes.length; length += 1) {
      const slice = fullNodes.slice(0, length);
      expect(extractor.extract(slice)).toEqual(extractConversationTurns(slice));
    }
  });
});
