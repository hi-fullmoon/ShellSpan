import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AiConversation } from '../workspace/ai-conversation';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import type { AiConversationNode, AiToolNode, AiTurnProcessNode } from '@/lib/ai/conversation-node';
import '@/styles/base.css';
import '../styles/styles.css';

function buildLongConversation(turnCount: number): AiConversationNode[] {
  const nodes: AiConversationNode[] = [];
  const largeCode = Array.from(
    { length: 140 },
    (_, line) => `export function computeMetric_${line}(input: number): number { return input * ${line + 1}; }`,
  ).join('\n');

  let seq = 0;
  for (let turn = 0; turn < turnCount; turn += 1) {
    const turnId = `turn-${turn}`;
    const userSeq = seq++;
    nodes.push({
      kind: 'userMessage',
      key: `user:${turnId}`,
      sourceKind: 'agent',
      sessionId: 'perf-browser-session',
      turnId,
      stepId: null,
      firstSeq: userSeq,
      lastSeq: userSeq,
      timestamp: '2026-12-25T00:00:00.000Z',
      messageId: `msg-user-${turn}`,
      content: `Turn ${turn}: inspect module ${turn} and summarize changes.`,
      delivery: 'committed',
    });

    const tools: AiToolNode[] = [];
    for (let index = 0; index < 3; index += 1) {
      const toolSeq = seq++;
      tools.push({
        kind: 'tool',
        key: `tool:${turnId}:${index}`,
        callId: `call-${turn}-${index}`,
        name: 'read_file',
        nativeName: 'read_file',
        title: null,
        summary: `src/module-${turn}/file-${index}.ts`,
        sourceKind: 'agent',
        sessionId: 'perf-browser-session',
        turnId,
        stepId: `step-${index}`,
        firstSeq: toolSeq,
        lastSeq: toolSeq,
        timestamp: '2026-12-25T00:00:01.000Z',
        state: 'succeeded',
        effect: 'readOnly',
        detailRef: { kind: 'agentTool', sessionId: 'perf-browser-session', callId: `call-${turn}-${index}` },
        evidenceRefs: [],
        input: { path: `src/module-${turn}/file-${index}.ts` },
        output: { ok: true, content: `export const v = ${turn};\n` },
        error: null,
        durationMs: 42,
        target: null,
        idempotency: 'yes',
        approval: null,
      });
    }

    const process: AiTurnProcessNode = {
      kind: 'turnProcess',
      key: `turn-process:${turnId}`,
      sourceKind: 'agent',
      sessionId: 'perf-browser-session',
      turnId,
      stepId: null,
      firstSeq: tools[0].firstSeq,
      lastSeq: tools[tools.length - 1].lastSeq,
      timestamp: '2026-12-25T00:00:01.000Z',
      status: 'completed',
      answerGeneration: `req-${turn}`,
      hasStartBoundary: true,
      hasEndBoundary: true,
      hasFinalAnswer: true,
      children: tools,
      childKeys: tools.map((tool) => tool.key),
    };
    nodes.push(process);

    const answerSeq = seq++;
    const answerText = turn === turnCount - 1
      ? `Completed analysis for turn ${turn}.\n\n\`\`\`typescript\n${largeCode}\n\`\`\``
      : `Completed analysis for turn ${turn}. Verified all files cleanly without regressions.`;
    nodes.push({
      kind: 'assistantMessage',
      key: `assistant:${turnId}`,
      sourceKind: 'agent',
      sessionId: 'perf-browser-session',
      turnId,
      stepId: 'step-final',
      firstSeq: answerSeq,
      lastSeq: answerSeq,
      timestamp: '2026-12-25T00:00:02.000Z',
      messageId: `msg-assistant-${turn}`,
      requestId: `req-${turn}`,
      blocks: [{ type: 'text', text: answerText }],
      state: 'completed',
    });

    const turnStats = {
      turnCount: 1 as const,
      stepCount: 1,
      requestCount: 1,
      toolCount: 3,
      modelDurationMs: 420,
      toolDurationMs: 126,
      timeToFirstTokenMs: 180,
      timeToFirstTokenCount: 1,
      averageTimeToFirstTokenMs: 180,
      decodeDurationMs: 240,
      decodeTokens: 80,
      uncachedInputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 80,
      reasoningTokens: 0,
      totalTokens: 580,
      tokensPerSecond: 333,
      usageComplete: true,
    };
    const tailSeq = seq++;
    nodes.push({
      kind: 'turnTail',
      key: `tail:${turnId}`,
      sourceKind: 'agent',
      sessionId: 'perf-browser-session',
      turnId,
      stepId: null,
      firstSeq: tailSeq,
      lastSeq: tailSeq,
      timestamp: '2026-12-25T00:00:03.000Z',
      status: 'completed',
      endReason: 'completed',
      stopReason: 'stop',
      usage: { uncachedInputTokens: 500, outputTokens: 80, totalTokens: 580 },
      stats: turnStats,
      sessionStats: {
        ...turnStats,
        turnCount: turn + 1,
        historyComplete: true,
      },
      durationMs: 600,
    });
  }
  return nodes;
}

const longNodes = buildLongConversation(110);

function Harness() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    useAppStore.setState({ locale: 'en-US' });
    void initI18n('en-US').then(() => setReady(true));
  }, []);
  if (!ready) return null;
  return (
    <div className="ai-panel-shell flex h-screen min-h-0 flex-col" data-ai-scope="terminal">
      <AiConversation
        nodes={longNodes}
        status="idle"
        throughSeq={longNodes[longNodes.length - 1]?.lastSeq ?? null}
      />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
