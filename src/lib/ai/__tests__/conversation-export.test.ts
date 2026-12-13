import { describe, expect, it } from 'vitest';
import type { AiConversationNode } from '../conversation-node';
import {
  exportConversationFileName,
  formatConversationMarkdown,
  hasExportableConversationMessages,
  shiftMarkdownHeadings,
} from '../conversation-export';

describe('conversation-export', () => {
  const base = {
    sourceKind: 'agent' as const,
    sessionId: 'sess-1',
    turnId: 'turn-1',
    stepId: null,
    firstSeq: 1,
    lastSeq: 1,
    timestamp: '2026-11-22T12:00:00.000Z',
  };

  it('exports only committed user messages and visible assistant prose, omitting internal prompts and reasoning', () => {
    const nodes: AiConversationNode[] = [
      {
        ...base,
        kind: 'systemPrompt',
        key: 'sys:1',
        requestId: 'req-1',
        requestIds: ['req-1'],
        providerId: 'openai',
        model: 'gpt-4o',
        reasoningEffort: null,
        seriesId: 'series-1',
        content: 'SECRET SYSTEM PROMPT',
        toolSchemas: [],
      },
      { ...base, kind: 'userMessage', key: 'user:1', messageId: 'm1', content: 'Check nginx status', delivery: 'committed' },
      { ...base, kind: 'userMessage', key: 'user:pending', messageId: 'm2', content: 'unsent draft', delivery: 'pending' },
      { ...base, kind: 'reasoning', key: 'reason:1', requestId: 'r1', summary: 'internal thought', content: 'internal thought', state: 'completed' },
      {
        ...base,
        kind: 'assistantMessage',
        key: 'asst:1',
        messageId: 'a1',
        requestId: 'r1',
        state: 'completed',
        blocks: [
          { type: 'reasoning', text: 'hidden reasoning block' },
          { type: 'text', text: 'Nginx is active.\n\n```bash\nsystemctl status nginx\n```' },
        ],
      },
    ];

    expect(hasExportableConversationMessages(nodes)).toBe(true);
    const md = formatConversationMarkdown({
      title: 'Prod Nginx Check',
      nodes,
      userLabel: 'User',
      assistantLabel: 'Assistant',
    });
    expect(md).toContain('# Prod Nginx Check');
    expect(md).toContain('## User\n\nCheck nginx status');
    expect(md).toContain('## Assistant\n\nNginx is active.');
    expect(md).not.toContain('SECRET SYSTEM PROMPT');
    expect(md).not.toContain('unsent draft');
    expect(md).not.toContain('internal thought');
    expect(md).not.toContain('hidden reasoning block');
  });

  it('sanitizes export file names and falls back for blank titles', () => {
    expect(exportConversationFileName('prod/web:01 *check*')).toBe('prod-web-01 -check-.md');
    expect(exportConversationFileName('   ')).toBe('shellspan-conversation.md');
  });

  it('exports settled user questions and answers while skipping pending questions', () => {
    const nodes: AiConversationNode[] = [
      { ...base, kind: 'userMessage', key: 'user:1', messageId: 'm1', content: 'Draft a todo skill', delivery: 'committed' },
      {
        ...base,
        kind: 'question',
        key: 'q:1',
        question: {
          identity: {
            sessionId: 'sess-1',
            turnId: 'turn-1',
            stepId: 'step-1',
            requestId: 'req-1',
            callId: 'call-q1',
            questionRequestId: 'qreq-1',
          },
          questions: [
            { id: 'form', header: '应用形态', question: '选择应用形态', multi_select: false },
            { id: 'lang', header: '语言', question: '选择语言', multi_select: false },
          ],
          status: 'answered',
          answers: [
            { id: 'form', selected: ['REST API 服务'] },
            { id: 'lang', selected: ['JavaScript'], custom: 'CommonJS' },
          ],
          firstSeq: 2,
          lastSeq: 3,
          timestamp: '2026-11-22T12:00:01.000Z',
        },
      },
      {
        ...base,
        kind: 'question',
        key: 'q:pending',
        question: {
          identity: {
            sessionId: 'sess-1',
            turnId: 'turn-1',
            stepId: 'step-2',
            requestId: 'req-2',
            callId: 'call-q2',
            questionRequestId: 'qreq-2',
          },
          questions: [
            { id: 'unused', header: 'Pending', question: 'Should not appear', multi_select: false },
          ],
          status: 'pending',
          answers: [],
          firstSeq: 4,
          lastSeq: 4,
          timestamp: '2026-11-22T12:00:02.000Z',
        },
      },
    ];

    const md = formatConversationMarkdown({
      title: 'Todo Skill',
      nodes,
      userLabel: '你的消息',
      assistantLabel: 'AI 助手消息',
      questionLabel: '提问',
      answerLabel: '你的回答',
      cancelledLabel: '问题已取消',
    });

    expect(md).toContain('## 提问');
    expect(md).toContain('- **应用形态**: 选择应用形态');
    expect(md).toContain('  - 你的回答: REST API 服务');
    expect(md).toContain('- **语言**: 选择语言');
    expect(md).toContain('  - 你的回答: JavaScript — CommonJS');
    expect(md).not.toContain('Should not appear');
  });

  it('shifts message headings below H2 without modifying comments inside fenced code blocks', () => {
    const body = [
      'Done.',
      '',
      '## 交付物',
      '',
      '### 细节',
      '',
      '```sh',
      '# shell comment stays untouched',
      '## also untouched',
      'echo ok',
      '```',
    ].join('\n');

    const shifted = shiftMarkdownHeadings(body);
    expect(shifted).toContain('### 交付物');
    expect(shifted).toContain('#### 细节');
    expect(shifted).toContain('# shell comment stays untouched');
    expect(shifted).toContain('## also untouched');

    const md = formatConversationMarkdown({
      title: 'Todo Node.js Skill',
      nodes: [
        {
          ...base,
          kind: 'assistantMessage',
          key: 'asst:1',
          messageId: 'a1',
          requestId: 'r1',
          state: 'completed',
          blocks: [{ type: 'text', text: body }],
        },
      ],
      userLabel: '你的消息',
      assistantLabel: 'AI 助手消息',
    });
    expect(md).toContain('## AI 助手消息\n\nDone.\n\n### 交付物');
    expect(md).not.toContain('\n## 交付物');

    // CRLF line endings also shift headings cleanly without breaking fenced code blocks.
    const crlfShifted = shiftMarkdownHeadings('## 交付物\r\n\r\n```sh\r\n# keep\r\n```\r\n');
    expect(crlfShifted).toContain('### 交付物');
    expect(crlfShifted).toContain('# keep');
  });

  it('localizes user action responses instead of exposing raw enum values', () => {
    const md = formatConversationMarkdown({
      title: 'Action Export',
      nodes: [
        {
          ...base,
          kind: 'question',
          key: 'q:action',
          question: {
            identity: {
              sessionId: 'sess-1',
              turnId: 'turn-1',
              stepId: 'step-1',
              requestId: 'req-1',
              callId: 'call-a1',
              questionRequestId: 'qreq-a1',
            },
            questions: [
              { id: 'act', header: '手动操作', question: '请先安装依赖', multi_select: false },
            ],
            status: 'answered',
            answers: [],
            actionResponse: 'change_plan',
            actionNote: '无 sudo 权限',
            firstSeq: 1,
            lastSeq: 2,
            timestamp: '2026-11-22T12:00:01.000Z',
          },
        },
      ],
      userLabel: '你的消息',
      assistantLabel: 'AI 助手消息',
      questionLabel: '提问',
      answerLabel: '你的回答',
      actionStatusLabels: {
        completed: '已完成',
        change_plan: '已调整方案',
        cancelled: '已取消',
      },
    });
    expect(md).toContain('- 你的回答: 已调整方案 (无 sudo 权限)');
    expect(md).not.toContain('change_plan');
  });
});
