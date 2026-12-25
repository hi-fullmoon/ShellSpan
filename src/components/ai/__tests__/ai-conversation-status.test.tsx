import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AiConversation } from '../workspace/ai-conversation';
import { projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import type { AiConversationNode } from '@/lib/ai/conversation-node';
import type { AgentSessionEvent } from '@/types/agent-session';
import capture from '@/tests/fixtures/agent-skills-runtime.json';
import { conversationFoldRecording } from '@/tests/fixtures/conversation-fold-runtime';

const events = capture as AgentSessionEvent[];
const turnEnd = events.findIndex(event => event.type === 'turn/end');
const nodes = projectAgentChatNodes(events.slice(0, turnEnd)).filter(node => node.kind !== 'systemPrompt');

beforeEach(async () => {
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
});
afterEach(cleanup);

it('continues processing after recorded assistant output and clears the indicator when settled', () => {
  expect(nodes.some(node => node.kind === 'assistantMessage')).toBe(true);
  const { container, rerender } = render(<AiConversation nodes={nodes} status="running" throughSeq={null} />);
  const indicator = container.querySelector('[data-ai-running-indicator]');
  expect(indicator).toHaveTextContent('Processing');
  expect(indicator?.querySelector('[data-slot="spinner"]')).toBeInTheDocument();
  expect(indicator).toHaveAttribute('role', 'status');
  expect(indicator).toHaveAttribute('aria-live', 'polite');
  for (const status of ['idle', 'completed', 'cancelled', 'failed'] as const) {
    rerender(<AiConversation nodes={nodes} status={status} throughSeq={null} />);
    expect(container.querySelector('[data-ai-running-indicator]')).toBeNull();
    expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();
  }
});

it('uses the active process title while it is the last visible output', () => {
  const prefix = events.findIndex((_, index) => projectAgentChatNodes(events.slice(0, index + 1))
    .some(node => node.kind === 'turnProcess' && node.children.some(child => child.kind === 'contextInjection'
      && child.provenance.kind === 'skill-invocation')));
  expect(prefix).toBeGreaterThan(0);
  const processNodes = projectAgentChatNodes(events.slice(0, prefix + 1)).filter(node => node.kind !== 'systemPrompt');
  const { container } = render(<AiConversation nodes={processNodes} status="running" throughSeq={null} />);
  expect(container.querySelector('.ai-turn-process-trigger')).toHaveTextContent('Processing');
  expect(container.querySelector('[data-ai-running-indicator]')).toBeNull();
  expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();
});

it('does not flash a trailing processing indicator while streaming text precedes a tool call', () => {
  const { events: progressEvents } = conversationFoldRecording.progress;
  const toolDelta = progressEvents.map(event => event.type === 'assistant/chunk' && Boolean(event.data.toolCallDelta)).lastIndexOf(true);
  expect(toolDelta).toBeGreaterThan(0);

  const beforeToolDelta = projectAgentChatNodes(progressEvents.slice(0, toolDelta));
  const lastBeforeToolDelta = beforeToolDelta[beforeToolDelta.length - 1];
  expect(lastBeforeToolDelta?.kind).toBe('assistantMessage');
  expect(lastBeforeToolDelta?.kind === 'assistantMessage' ? lastBeforeToolDelta.state : null).toBe('streaming');

  const { container, rerender } = render(
    <AiConversation nodes={beforeToolDelta} status="running" throughSeq={progressEvents[toolDelta - 1]?.seq ?? null} />,
  );
  expect(container.querySelector('.ai-turn-process-trigger')).toHaveTextContent('Processing');
  expect(container.querySelector('[data-ai-running-indicator]')).toBeNull();
  expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();

  rerender(
    <AiConversation nodes={projectAgentChatNodes(progressEvents.slice(0, toolDelta + 1))} status="running" throughSeq={progressEvents[toolDelta]?.seq ?? null} />,
  );
  expect(container.querySelector('.ai-turn-process-trigger')).toHaveTextContent('Processing');
  expect(container.querySelector('[data-ai-running-indicator]')).toBeNull();
  expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();
});

it('does not duplicate processing below trailing turn artifacts, partial outputs, or settled compactions', () => {
  const prefix = events.findIndex((_, index) => projectAgentChatNodes(events.slice(0, index + 1))
    .some(node => node.kind === 'turnProcess' && node.children.some(child => child.kind === 'contextInjection'
      && child.provenance.kind === 'skill-invocation')));
  const processNodes = projectAgentChatNodes(events.slice(0, prefix + 1)).filter(node => node.kind !== 'systemPrompt');
  const process = processNodes.find(node => node.kind === 'turnProcess');
  if (!process || process.kind !== 'turnProcess') throw new Error('Expected active turnProcess');

  const trailingVariants: readonly AiConversationNode[][] = [
    [
      ...processNodes,
      {
        kind: 'artifact',
        key: 'artifact:mid-turn',
        sourceKind: 'agent',
        sessionId: process.sessionId,
        turnId: process.turnId,
        stepId: 'step-1',
        firstSeq: process.lastSeq + 1,
        lastSeq: process.lastSeq + 1,
        timestamp: process.timestamp,
        artifactId: 'mid-turn',
        artifactKind: 'tool-output',
        title: 'Mid-turn output',
        sizeBytes: 128,
        mediaType: 'text/plain',
        sha256: null,
        sensitivity: null,
      },
    ],
    [
      ...processNodes,
      {
        kind: 'assistantMessage',
        key: 'assistant:partial-retry',
        sourceKind: 'agent',
        sessionId: process.sessionId,
        turnId: process.turnId,
        stepId: 'step-1',
        firstSeq: process.lastSeq + 1,
        lastSeq: process.lastSeq + 1,
        timestamp: process.timestamp,
        messageId: 'partial-retry',
        requestId: 'req-1',
        blocks: [{ type: 'text', text: 'Partial output before retry' }],
        state: 'failed',
        partialReason: 'requestFailed',
      },
    ],
    processNodes.map(node => (
      node.kind === 'turnProcess'
        ? {
          ...node,
          children: [
            ...node.children,
            {
              kind: 'compaction',
              key: 'compaction:mid-turn',
              compactionId: 'mid-turn',
              sourceKind: 'agent',
              sessionId: node.sessionId,
              turnId: node.turnId,
              stepId: null,
              firstSeq: node.lastSeq + 1,
              lastSeq: node.lastSeq + 2,
              timestamp: node.timestamp,
              startedAtUnixMs: 0,
              durationMs: 250,
              state: 'completed',
            },
          ],
        }
        : node
    )),
  ];

  for (const variant of trailingVariants) {
    const { container, unmount } = render(<AiConversation nodes={variant} status="running" throughSeq={null} />);
    expect(container.querySelector('.ai-turn-process-trigger')).toHaveTextContent('Processing');
    expect(container.querySelector('[data-ai-running-indicator]')).toBeNull();
    expect(container.querySelector('[data-ai-thinking-indicator]')).toBeNull();
    unmount();
  }
});

it.each([
  ['waitingForNetwork', 'Waiting for network recovery', '等待网络恢复'],
  ['toolApprovalPending', 'Waiting for your approval', '等待你批准操作'],
  ['waitingForUserQuestion', 'Waiting for your answer', '等待你回答问题'],
  ['waitingForUserAction', 'Waiting for you to complete the action', '等待你完成操作'],
  ['waitingForTool', 'Waiting for the tool result', '等待工具执行结果'],
  ['toolSchedulerRecoveryRequired', 'Waiting for tool execution recovery', '等待工具执行恢复'],
  ['terminalExecutionRecoveryRequired', 'Execution paused: terminal recovery required', '执行已暂停，需要恢复终端'],
  ['ephemeralInputRecoveryRequired', 'Waiting for execution input recovery', '等待执行输入恢复'],
  ['authorizedCallRecoveryAvailable', 'Waiting for you to resume the authorized operation', '等待你恢复已授权的操作'],
  [undefined, 'Waiting (reason unavailable)', '等待中（未提供原因）'],
  ['futureReason', 'Waiting (reason unavailable)', '等待中（未提供原因）'],
] as const)('localizes the waiting reason %s and replaces it when execution resumes', async (reason, english, chinese) => {
  for (const [locale, label] of [['en-US', english], ['zh-CN', chinese]] as const) {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const { container, rerender, unmount } = render(
      <AiConversation nodes={nodes} status="waiting" statusReason={reason} throughSeq={null} />,
    );
    expect(container.querySelector('[data-ai-running-indicator]')).toHaveTextContent(label);
    expect(container.querySelector('[data-ai-running-indicator] [data-slot="spinner"]')).toBeNull();
    if (reason === 'terminalExecutionRecoveryRequired') {
      expect(container.querySelector('[data-ai-running-indicator] [data-slot="marker-content"]')).not.toHaveClass('shimmer');
    }
    rerender(<AiConversation nodes={nodes} status="running" statusReason={reason} throughSeq={null} />);
    expect(container.querySelector('[data-ai-running-indicator]')).toHaveTextContent(locale === 'en-US' ? 'Processing' : '处理中');
    rerender(<AiConversation nodes={nodes} status="waiting" statusReason={reason} runningIndicator="none" throughSeq={null} />);
    expect(container.querySelector('[data-ai-running-indicator]')).toBeNull();
    unmount();
  }
});

it('shows network recovery countdown, immediate retry action, and offline state', async () => {
  const originalOnLine = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');
  const setOnLine = (value: boolean) => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value });
  };
  try {
    setOnLine(true);
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    let woken = 0;
    const retryAt = Date.now() + 12_000;
    const activeRetry = {
      requestId: 'req-2',
      attempt: 4,
      maxAttempts: 8,
      delayMs: 12_000,
      retryAt,
      reason: 'network recovery after model transport failure',
      isNetworkRecovery: true,
    };
    const { container, rerender, unmount } = render(
      <AiConversation
        nodes={nodes}
        status="waiting"
        statusReason="waitingForNetwork"
        activeRetry={activeRetry}
        onWakeRetry={() => { woken += 1; }}
        throughSeq={null}
      />,
    );
    expect(container.querySelector('[data-ai-running-indicator]')).toHaveTextContent('等待网络恢复，12 秒后重试（第 4/8 次）');
    const retryNow = container.querySelector('[data-ai-wake-retry]') as HTMLButtonElement;
    expect(retryNow).not.toBeNull();
    expect(retryNow).toHaveTextContent('立即重试');
    retryNow.click();
    expect(woken).toBe(1);

    setOnLine(false);
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    rerender(
      <AiConversation
        nodes={nodes}
        status="waiting"
        statusReason="waitingForNetwork"
        activeRetry={activeRetry}
        onWakeRetry={() => { woken += 1; }}
        throughSeq={null}
      />,
    );
    expect(container.querySelector('[data-ai-running-indicator]')).toHaveTextContent('当前设备已离线，联网后将自动重试');
    // Manual retry stays available even when navigator.onLine reports false (e.g. localhost/LAN).
    const offlineRetryNow = container.querySelector('[data-ai-wake-retry]') as HTMLButtonElement;
    expect(offlineRetryNow).not.toBeNull();
    offlineRetryNow.click();
    expect(woken).toBe(2);
    unmount();
  } finally {
    if (originalOnLine) {
      Object.defineProperty(Navigator.prototype, 'onLine', originalOnLine);
    } else {
      delete (window.navigator as { onLine?: boolean }).onLine;
    }
  }
});

it('shows a calm slow-response hint after 15s of silence and resets when new output arrives', async () => {
  vi.useFakeTimers();
  try {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    const { container, rerender, unmount } = render(
      <AiConversation nodes={nodes} status="running" throughSeq={1} />,
    );
    expect(container.querySelector('[data-ai-running-indicator]')).toHaveTextContent('处理中');
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(container.querySelector('[data-ai-running-indicator]')).toHaveTextContent('响应较慢，仍在等待模型输出…');
    rerender(<AiConversation nodes={nodes} status="running" throughSeq={2} />);
    expect(container.querySelector('[data-ai-running-indicator]')).toHaveTextContent('处理中');
    unmount();

    // Mid-stream stall renders only one slow-response hint instead of duplicating it in the process trigger.
    const midStreamNodes = projectAgentChatNodes([
      {
        version: 5,
        sessionId: 'session-1',
        seq: 0,
        timeUnixMs: 1_700_000_000_000,
        turnId: 'turn-1',
        type: 'turn/start',
      },
      {
        version: 5,
        sessionId: 'session-1',
        seq: 1,
        timeUnixMs: 1_700_000_000_100,
        turnId: 'turn-1',
        stepId: 'step-1',
        type: 'assistant/chunk',
        data: { requestId: 'req-1', reasoningDelta: 'thinking...' },
      },
      {
        version: 5,
        sessionId: 'session-1',
        seq: 2,
        timeUnixMs: 1_700_000_000_200,
        turnId: 'turn-1',
        stepId: 'step-1',
        type: 'assistant/chunk',
        data: { requestId: 'req-1', textDelta: 'partial answer' },
      },
    ]);
    const midStream = render(
      <AiConversation nodes={midStreamNodes} status="running" throughSeq={2} />,
    );
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    const slowMatches = (midStream.container.textContent ?? '').match(/响应较慢，仍在等待模型输出…/g) ?? [];
    expect(slowMatches).toHaveLength(1);
    midStream.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ['zh-CN', '执行结果未知', '运行中', '无输出'],
  ['en-US', 'Execution outcome unknown', 'Running', 'No output'],
] as const)(
  'stops tool sweep animation and Running footer once a turn stops without tool/result in %s',
  async (locale, unknownLabel, runningLabel, noOutputLabel) => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const command = 'cd D:/Developer/AICommit; npm run eval';
    const explanation = 'Run eval and coverage after diagnosing format:check failure.';
    const runningEvents = [
      {
        version: 5 as const,
        sessionId: 'session-stopped-tool',
        seq: 0,
        timeUnixMs: 1_700_000_000_000,
        turnId: 'turn-1',
        type: 'turn/start' as const,
      },
      {
        version: 5 as const,
        sessionId: 'session-stopped-tool',
        seq: 1,
        timeUnixMs: 1_700_000_000_100,
        turnId: 'turn-1',
        stepId: 'step-1',
        type: 'step/start' as const,
      },
      {
        version: 5 as const,
        sessionId: 'session-stopped-tool',
        seq: 2,
        timeUnixMs: 1_700_000_000_200,
        turnId: 'turn-1',
        stepId: 'step-1',
        type: 'tool/call' as const,
        data: {
          call: {
            callId: 'call-eval',
            name: 'run_command',
            nativeName: 'exec_command',
            arguments: { command, explanation },
            effect: 'externalSideEffect' as const,
          },
        },
      },
      {
        version: 5 as const,
        sessionId: 'session-stopped-tool',
        seq: 3,
        timeUnixMs: 1_700_000_000_300,
        turnId: 'turn-1',
        stepId: 'step-1',
        type: 'tool/execution' as const,
        data: { callId: 'call-eval', status: 'dispatched' as const, idempotency: 'conditional' as const },
      },
    ];
    const stoppedEvents = [
      ...runningEvents,
      {
        version: 5 as const,
        sessionId: 'session-stopped-tool',
        seq: 4,
        timeUnixMs: 1_700_000_005_000,
        turnId: 'turn-1',
        stepId: 'step-1',
        type: 'step/end' as const,
        data: { reason: 'cancelled' },
      },
      {
        version: 5 as const,
        sessionId: 'session-stopped-tool',
        seq: 5,
        timeUnixMs: 1_700_000_005_001,
        turnId: 'turn-1',
        type: 'turn/end' as const,
        data: { reason: 'cancelled' },
      },
      {
        version: 5 as const,
        sessionId: 'session-stopped-tool',
        seq: 6,
        timeUnixMs: 1_700_000_005_002,
        type: 'agent/status' as const,
        data: { status: 'idle' as const, reason: 'stoppedByUser' },
      },
    ];

    // 1. Committed stop events settle the tool node in projection.
    const { container, rerender, unmount } = render(
      <AiConversation nodes={projectAgentChatNodes(stoppedEvents)} status="idle" throughSeq={6} />,
    );
    expect(container.querySelector('[data-tool-state="running"]')).toBeNull();
    const settledRow = container.querySelector('[data-tool-state="uncertain"]');
    expect(settledRow).not.toBeNull();
    const trigger = settledRow!.querySelector<HTMLButtonElement>('[data-ai-node-action]')!;
    expect(trigger).toHaveTextContent(unknownLabel);
    act(() => {
      trigger.click();
    });
    expect(settledRow!.querySelector('.ai-terminal-command')).toHaveTextContent(command);
    expect(settledRow!.querySelector('.ai-terminal-footer')).toHaveTextContent(unknownLabel);
    expect(settledRow!.querySelector('.ai-terminal-footer')).not.toHaveTextContent(runningLabel);
    expect(settledRow).not.toHaveTextContent(noOutputLabel);

    // 2. Even without a committed turn/end (e.g. crash/restore snapshot), an idle
    // or waiting session never leaves a dispatched tool in data-tool-state="running".
    const staleRunningNodes = projectAgentChatNodes(runningEvents);
    rerender(<AiConversation nodes={staleRunningNodes} status="idle" throughSeq={3} />);
    expect(container.querySelector('[data-tool-state="running"]')).toBeNull();
    expect(container.querySelector('[data-tool-state="uncertain"]')).not.toBeNull();

    rerender(<AiConversation nodes={staleRunningNodes} status="waiting" throughSeq={3} />);
    expect(container.querySelector('[data-tool-state="running"]')).toBeNull();
    expect(container.querySelector('[data-tool-state="uncertain"]')).not.toBeNull();

    // 3. While an approved tool is actively executing under toolApprovalPending, or
    // awaiting explicit resume under authorizedCallRecoveryAvailable, waiting status
    // must not downgrade the tool to uncertain or failed.
    rerender(
      <AiConversation
        nodes={staleRunningNodes}
        status="waiting"
        statusReason="toolApprovalPending"
        throughSeq={3}
      />,
    );
    expect(container.querySelector('[data-tool-state="running"]')).not.toBeNull();
    expect(container.querySelector('[data-tool-state="uncertain"]')).toBeNull();
    expect(container.querySelector('[data-tool-state="failed"]')).toBeNull();

    const approvedBeforeDispatchEvents = [
      ...runningEvents.slice(0, 3),
      {
        version: 5 as const,
        sessionId: 'session-stopped-tool',
        seq: 3,
        timeUnixMs: 1_700_000_000_250,
        turnId: 'turn-1',
        stepId: 'step-1',
        type: 'tool/approval' as const,
        data: {
          requestId: 'req-1',
          callId: 'call-eval',
          approvalId: 'appr-1',
          status: 'approved' as const,
          risk: 'externalSideEffect' as const,
        },
      },
    ];
    rerender(
      <AiConversation
        nodes={projectAgentChatNodes(approvedBeforeDispatchEvents)}
        status="waiting"
        statusReason="authorizedCallRecoveryAvailable"
        throughSeq={3}
      />,
    );
    expect(container.querySelector('[data-tool-state="failed"]')).toBeNull();
    expect(container.querySelector('[data-tool-state="running"]')).not.toBeNull();
    unmount();
  },
);
